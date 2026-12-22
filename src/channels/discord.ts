/**
 * Discord transport, over the gateway WebSocket.
 *
 * Same reasoning as Telegram's long polling: the gateway is an outbound
 * connection from behind whatever NAT or firewall the machine is on, so
 * nothing has to be reachable from the internet. Discord has no polling API,
 * but its gateway is a plain WebSocket and `ws` is already here for the
 * daemon.
 */

import WebSocket from 'ws';
import type { ChannelTransport, IncomingMessage } from './types.js';
import { chunkMessage } from './telegram.js';

const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
const API_BASE = 'https://discord.com/api/v10';

/** Discord rejects messages over 2000 characters. */
export const DISCORD_MAX_MESSAGE = 1900;

/** Backoff after a dropped connection, so an outage does not become a hot loop. */
const RECONNECT_DELAY_MS = 3000;

/**
 * What the bot asks to be told about.
 *
 * GUILD_MESSAGES and DIRECT_MESSAGES are the channels a message can arrive on.
 * MESSAGE_CONTENT is **privileged**: without it enabled on the application's
 * page in Discord's developer portal, every message arrives with empty content
 * and the bot appears to ignore everyone.
 */
const INTENTS = (1 << 9) | (1 << 12) | (1 << 15);

interface GatewayFrame {
  op: number;
  d?: unknown;
  s?: number | null;
  t?: string | null;
}

interface DiscordMessage {
  channel_id: string;
  content?: string;
  author?: { id: string; username?: string; bot?: boolean };
}

export interface DiscordOptions {
  token: string;
  /** Injected in tests so the gateway can be driven without a network. */
  connectSocket?: (url: string) => WebSocket;
  fetchImpl?: typeof fetch;
}

export class DiscordTransport implements ChannelTransport {
  readonly id = 'discord';
  readonly name = 'Discord';

  private identity = 'unknown';
  // RESUME state. Discord rate-limits IDENTIFY at 1/5s and 1000/day; a bot
  // that flaps and re-IDENTIFYs on every reconnect gets banned for ~24h.
  // Captured from the READY event and replayed into op 6 on reconnect so we
  // never IDENTIFY unless the server tells us the session is dead.
  private sessionId: string | null = null;
  private resumeSequence: number | null = null;
  // Serialises incoming MESSAGE_CREATE events per-transport so that
  // overlapping handler runs cannot interleave sends — the bridge already
  // serialises per chat, but whoami-discovery sends directly through the
  // transport and needs the same guarantee.
  private handlerChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: DiscordOptions) {}

  /**
   * Verifies the token before any socket is opened.
   *
   * The gateway reports a bad token by closing with an opaque code, which is a
   * poor thing to hand an operator. `/users/@me` says so in words.
   */
  async connect(): Promise<{ identity: string }> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const res = await fetchImpl(`${API_BASE}/users/@me`, {
      headers: { authorization: `Bot ${this.options.token}` },
    });
    if (!res.ok) {
      throw new Error(
        res.status === 401
          ? 'Discord rejected the bot token. Check DISCORD_BOT_TOKEN, or the "token" in channels.json.'
          : `Discord refused the connection: ${res.status}.`
      );
    }
    const me = (await res.json()) as { username?: string; discriminator?: string };
    this.identity = me.username ? `@${me.username}` : 'the bot';
    return { identity: this.identity };
  }

  async receive(
    handler: (message: IncomingMessage) => Promise<void>,
    signal: AbortSignal
  ): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.runSession(handler, signal);
      } catch {
        // A dropped gateway is ordinary — Discord cycles them. Anything that
        // exits here rather than retrying is not something to leave running.
      }
      if (signal.aborted) return;
      await sleep(RECONNECT_DELAY_MS, signal);
    }
  }

  /** One gateway connection, from HELLO until it closes. */
  private runSession(
    handler: (message: IncomingMessage) => Promise<void>,
    signal: AbortSignal
  ): Promise<void> {
    const open = this.options.connectSocket ?? ((url: string) => new WebSocket(url));
    const socket = open(GATEWAY_URL);

    return new Promise<void>((resolve) => {
      let heartbeat: NodeJS.Timeout | undefined;
      let lastSequence: number | null = null;

      const finish = (): void => {
        if (heartbeat) clearInterval(heartbeat);
        socket.close();
        resolve();
      };

      const abort = (): void => finish();
      signal.addEventListener('abort', abort, { once: true });

      socket.on('message', (raw) => {
        let frame: GatewayFrame;
        try {
          frame = JSON.parse(String(raw)) as GatewayFrame;
        } catch {
          return;
        }
        if (typeof frame.s === 'number') lastSequence = frame.s;

        // HELLO: start heartbeating, then say who we are — or RESUME the
        // prior session if we have one. RESUME keeps IDENTIFY off the hot
        // path of reconnects (1000/day limit).
        if (frame.op === 10) {
          const interval = (frame.d as { heartbeat_interval?: number })?.heartbeat_interval ?? 45000;
          heartbeat = setInterval(() => {
            if (socket.readyState === socket.OPEN) {
              socket.send(JSON.stringify({ op: 1, d: lastSequence }));
            }
          }, interval);
          heartbeat.unref?.();
          if (this.sessionId !== null && this.resumeSequence !== null) {
            socket.send(
              JSON.stringify({
                op: 6,
                d: {
                  token: this.options.token,
                  session_id: this.sessionId,
                  seq: this.resumeSequence,
                },
              })
            );
          } else {
            socket.send(
              JSON.stringify({
                op: 2,
                d: {
                  token: this.options.token,
                  intents: INTENTS,
                  properties: { os: process.platform, browser: 'robin', device: 'robin' },
                },
              })
            );
          }
          return;
        }

        // INVALID_SESSION: Discord sends `d: true` when the session is still
        // resumable (keep state and RESUME on reconnect) and `d: false` when
        // it is gone (clear state so the next reconnect IDENTIFYs). Always
        // clearing used to burn through the 1000/day IDENTIFY quota under
        // flaps even when a RESUME would have worked.
        if (frame.op === 9) {
          if (frame.d !== true) {
            this.sessionId = null;
            this.resumeSequence = null;
          }
          finish();
          return;
        }
        // RECONNECT: the loop above reconnects; resume state is still valid.
        if (frame.op === 7) {
          finish();
          return;
        }

        if (frame.op === 0 && frame.t === 'READY') {
          const payload = frame.d as { session_id?: string };
          if (payload?.session_id) this.sessionId = payload.session_id;
          this.resumeSequence = typeof frame.s === 'number' ? frame.s : this.resumeSequence;
          return;
        }

        if (frame.op !== 0 || frame.t !== 'MESSAGE_CREATE') {
          if (frame.op === 0 && typeof frame.s === 'number') this.resumeSequence = frame.s;
          return;
        }
        if (typeof frame.s === 'number') this.resumeSequence = frame.s;
        const message = frame.d as DiscordMessage;

        // Never answer a bot, which includes ourselves. Without this the bot
        // replies to its own reply, forever.
        if (!message?.author || message.author.bot === true) return;
        if (!message.content) return;

        const incoming: IncomingMessage = {
          chatId: message.channel_id,
          senderId: message.author.id,
          senderName: message.author.username,
          text: message.content,
        };
        // Serialised via handlerChain so two overlapping MESSAGE_CREATE
        // frames can't produce interleaved sends from the same transport.
        // The .then-handlers only catch the *previous* promise's rejection,
        // so the newly-wrapped handler(incoming) still needs its own catch
        // — otherwise an idle-after-failure chain fires unhandledRejection.
        this.handlerChain = this.handlerChain
          .then(
            () => handler(incoming),
            () => handler(incoming)
          )
          .catch((err) => {
            console.error(`Discord handler failed — ${err instanceof Error ? err.message : String(err)}`);
          });
      });

      socket.on('close', () => {
        signal.removeEventListener('abort', abort);
        if (heartbeat) clearInterval(heartbeat);
        resolve();
      });
      // An error is always followed by a close, which resolves this.
      socket.on('error', () => {});
    });
  }

  async send(chatId: string, text: string): Promise<string | undefined> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    let firstId: string | undefined;
    for (const chunk of chunkMessage(text, DISCORD_MAX_MESSAGE)) {
      const res = await fetchImpl(`${API_BASE}/channels/${chatId}/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bot ${this.options.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ content: chunk }),
      });
      // Previously only the first chunk's response was checked, so a 4xx/5xx
      // on chunk 2 and onwards silently truncated the reply — the caller
      // thought the whole answer landed. Telegram/WhatsApp/Slack throw on any
      // failed chunk; match them here.
      if (!res.ok) {
        const detail = await res.text().catch(() => `HTTP ${res.status}`);
        throw new Error(`Discord send failed: ${detail}`);
      }
      if (firstId === undefined) {
        const sent = (await res.json().catch(() => ({}))) as { id?: string };
        if (sent.id) firstId = sent.id;
      }
    }
    return firstId;
  }

  async edit(chatId: string, messageId: string, text: string): Promise<void> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const res = await fetchImpl(`${API_BASE}/channels/${chatId}/messages/${messageId}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bot ${this.options.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ content: text }),
    });
    // Without this a missing channel, a message that was deleted or lost
    // permissions returned silently and the streamer's "live edit" surface
    // diverged from what users actually saw in Discord.
    if (!res.ok) {
      const detail = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`Discord edit failed: ${detail}`);
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
