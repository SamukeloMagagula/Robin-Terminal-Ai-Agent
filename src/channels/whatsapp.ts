/**
 * WhatsApp transport, over Meta's Business Cloud API.
 *
 * Unlike every other channel here, WhatsApp has no polling mode at all — Meta
 * pushes messages to a webhook URL over HTTPS, with no fallback. So this
 * transport's receive() doesn't poll; it starts its own small HTTP server and
 * resolves when the abort signal fires. That satisfies ChannelTransport's
 * contract ("deliver messages to handler until signal aborts") exactly as
 * well as a poll loop does.
 *
 * This listener is deliberately separate from the gateway's own HTTP server,
 * which binds loopback-only as a security boundary for the sessions/approvals
 * protocol. Extending that server to also take public traffic would widen
 * what a mistake there could reach; a second, single-purpose listener with
 * nothing else riding on it does not.
 */

import * as http from 'node:http';
import * as crypto from 'node:crypto';
import type { ChannelTransport, IncomingMessage } from './types.js';
import { chunkMessage } from './telegram.js';

const API_BASE = 'https://graph.facebook.com/v21.0';

/** Cloud API's documented text message cap. */
const WHATSAPP_MAX_MESSAGE = 4096;

interface WhatsAppMessage {
  from?: string;
  type?: string;
  text?: { body?: string };
}

interface WhatsAppContact {
  wa_id?: string;
  profile?: { name?: string };
}

interface WhatsAppWebhookBody {
  entry?: {
    changes?: {
      value?: {
        contacts?: WhatsAppContact[];
        messages?: WhatsAppMessage[];
      };
    }[];
  }[];
}

export interface WhatsAppOptions {
  token: string;
  phoneNumberId: string;
  verifyToken: string;
  appSecret: string;
  webhookPort: number;
  /** Interface to bind. Defaults to '0.0.0.0'. Overridable for tests. */
  bindHost?: string;
  /** Injectable for tests. Defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /**
   * Fires once the webhook listener is bound and its real port is known.
   *
   * Not part of `ChannelTransport` — this exists only so a test using
   * `webhookPort: 0` (OS-assigned) can learn the real port before making
   * requests against it; production code names its own fixed port and has no
   * need to be told it back. Set at construction, not exposed as a public
   * method, so it reads as the test seam it is rather than a general-purpose
   * event API on the class.
   */
  onListening?: (port: number) => void;
}

export class WhatsAppTransport implements ChannelTransport {
  readonly id = 'whatsapp';
  readonly name = 'WhatsApp';

  private readonly token: string;
  private readonly phoneNumberId: string;
  private readonly verifyToken: string;
  private readonly appSecret: string;
  private readonly webhookPort: number;
  private readonly bindHost: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onListening?: (port: number) => void;

  constructor(options: WhatsAppOptions) {
    this.token = options.token;
    this.phoneNumberId = options.phoneNumberId;
    this.verifyToken = options.verifyToken;
    this.appSecret = options.appSecret;
    this.webhookPort = options.webhookPort;
    this.bindHost = options.bindHost ?? '0.0.0.0';
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onListening = options.onListening;
  }

  async connect(): Promise<{ identity: string }> {
    const response = await this.fetchImpl(`${API_BASE}/${this.phoneNumberId}`, {
      headers: { authorization: `Bearer ${this.token}` },
    });
    const payload = (await response.json().catch(() => null)) as
      | { display_phone_number?: string; error?: { message?: string } }
      | null;
    if (response.status < 200 || response.status >= 300) {
      const detail = payload?.error?.message ?? `HTTP ${response.status}`;
      throw new Error(`WhatsApp connect failed: ${detail}`);
    }
    return { identity: payload?.display_phone_number ?? 'unknown number' };
  }

  async send(chatId: string, text: string): Promise<string | undefined> {
    let firstId: string | undefined;
    for (const chunk of chunkMessage(text, WHATSAPP_MAX_MESSAGE)) {
      const response = await this.fetchImpl(`${API_BASE}/${this.phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: chatId,
          text: { body: chunk },
        }),
      });
      const payload = (await response.json().catch(() => null)) as
        | { messages?: { id?: string }[]; error?: { message?: string } }
        | null;
      if (response.status < 200 || response.status >= 300) {
        const detail = payload?.error?.message ?? `HTTP ${response.status}`;
        throw new Error(`WhatsApp send failed: ${detail}`);
      }
      if (firstId === undefined && payload?.messages?.[0]?.id) {
        firstId = payload.messages[0].id;
      }
    }
    return firstId;
  }

  async receive(
    handler: (message: IncomingMessage) => Promise<void>,
    signal: AbortSignal
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };

      const server = http.createServer((req, res) => {
        this.handleRequest(req, res, handler).catch((err) => {
          console.error(`WhatsApp webhook handler failed — ${err instanceof Error ? err.message : String(err)}`);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });

      // Listen error → settle and bail. Without this a port-already-in-use
      // leaves the caller waiting forever and the abort listener attached.
      // Logged rather than swallowed: an EADDRINUSE or EACCES silently
      // returning from receive() used to look like a clean shutdown while
      // the bot was in fact never going to receive anything.
      server.on('error', (err) => {
        console.error(
          `WhatsApp webhook listener failed — ${err instanceof Error ? err.message : String(err)}`
        );
        done();
      });

      server.listen(this.webhookPort, this.bindHost, () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : this.webhookPort;
        this.onListening?.(port);
      });

      // once:true also removes the listener after it fires, so repeated
      // start/stop cycles don't accumulate entries on the AbortSignal.
      const onAbort = (): void => {
        server.close(() => done());
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    handler: (message: IncomingMessage) => Promise<void>
  ): Promise<void> {
    if (req.method === 'GET') {
      this.handleVerification(req, res);
      return;
    }

    if (req.method === 'POST') {
      await this.handleInbound(req, res, handler);
      return;
    }

    res.writeHead(405);
    res.end();
  }

  /** Meta's one-time (and re-verifiable-any-time) webhook subscription check. */
  private handleVerification(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');

    if (mode === 'subscribe' && token === this.verifyToken && challenge !== null) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(challenge);
      return;
    }
    res.writeHead(403);
    res.end();
  }

  private async handleInbound(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    handler: (message: IncomingMessage) => Promise<void>
  ): Promise<void> {
    const bodyBuf = await readBody(req);

    // The raw body is checked before it is trusted enough to parse — parsing
    // first would mean acting on the shape of unverified data.
    const signature = req.headers['x-hub-signature-256'];
    if (!isValidSignature(bodyBuf, typeof signature === 'string' ? signature : '', this.appSecret)) {
      res.writeHead(401);
      res.end();
      return;
    }

    // Meta expects a fast ack and retries on timeout, so the response goes
    // out before the handler runs.
    res.writeHead(200);
    res.end();

    let parsed: WhatsAppWebhookBody;
    try {
      parsed = JSON.parse(bodyBuf.toString('utf-8')) as WhatsAppWebhookBody;
    } catch {
      return;
    }

    for (const message of extractMessages(parsed)) {
      try {
        await handler(message);
      } catch (err) {
        console.error(`Handler failed — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

// The webhook port is reachable without authentication — the HMAC check only
// runs after the body is buffered. Without a cap an attacker can send an
// unbounded POST and OOM the daemon. Meta's largest documented webhook
// payload is well under 1 MiB; 1 MiB leaves comfortable headroom.
const MAX_WEBHOOK_BODY_BYTES = 1 << 20;

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_WEBHOOK_BODY_BYTES) {
        req.destroy();
        reject(new Error('WhatsApp webhook body exceeds size limit'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Signature is over the raw bytes, not a decoded string: a multi-byte UTF-8
// codepoint split across two TCP packets used to decode as U+FFFD in each
// half independently, so HMAC over the reconstructed string no longer
// matched Meta's HMAC over the wire bytes.
function isValidSignature(body: Buffer, header: string, secret: string): boolean {
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
  const expectedBuf = Buffer.from(expected);
  const headerBuf = Buffer.from(header);
  if (expectedBuf.length !== headerBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, headerBuf);
}

/** Maps every text message in a webhook body to our shape, dropping the rest. */
function extractMessages(body: WhatsAppWebhookBody): IncomingMessage[] {
  const result: IncomingMessage[] = [];
  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      const contacts = value?.contacts ?? [];
      for (const message of value?.messages ?? []) {
        if (message.type !== 'text' || !message.text?.body || !message.from) continue;
        const contact = contacts.find((c) => c.wa_id === message.from);
        result.push({
          chatId: message.from,
          senderId: message.from,
          senderName: contact?.profile?.name,
          text: message.text.body,
        });
      }
    }
  }
  return result;
}
