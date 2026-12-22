import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { defaultAuthPath } from '../auth-store.js';

/**
 * Directories read_file/write_file refuse to touch. Robin's own credentials
 * and SSH keys were the original two; the rest are the standard places a
 * developer machine keeps long-lived tokens, and are exactly what a
 * prompt-injected model would go looking for.
 */
export function defaultSensitiveDirs(): string[] {
  const home = os.homedir();
  return [
    path.dirname(defaultAuthPath()),
    path.join(home, '.ssh'),
    path.join(home, '.gnupg'),
    path.join(home, '.aws'),
    path.join(home, '.kube'),
    path.join(home, '.docker'),
    path.join(home, '.config', 'gh'),
    path.join(home, '.config', 'gcloud'),
    path.join(home, 'AppData', 'Roaming', 'gcloud'),
  ];
}

/** Basenames that hold credentials wherever they happen to live. */
const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.env.local',
  '.netrc',
  '_netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  'credentials',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

export function isSensitiveBasename(filePath: string): boolean {
  return SENSITIVE_BASENAMES.has(path.basename(filePath).toLowerCase());
}

/**
 * True when `filePath` resolves to something inside `directory` (or is the
 * directory itself). Both sides are resolved first, so `a/../b` cannot escape.
 */
export function isInsideDirectory(filePath: string, directory: string): boolean {
  const resolvedDir = path.resolve(directory);
  const resolvedFile = path.resolve(filePath);
  if (resolvedFile === resolvedDir) return true;
  const relative = path.relative(resolvedDir, resolvedFile);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function isInsideAnyDirectory(filePath: string, directories: string[]): boolean {
  return directories.some((dir) => isInsideDirectory(filePath, dir));
}

/**
 * path.resolve() collapses `..` lexically but does NOT follow symlinks, so a
 * link planted at ./notes -> ~/.ssh/id_rsa would sail through a guard built on
 * resolve() alone. Resolve the real path first, walking up to the nearest
 * existing ancestor when the target itself does not exist yet (the write case).
 */
export async function realPathOrNearest(filePath: string): Promise<string> {
  let current = path.resolve(filePath);
  const trailing: string[] = [];
  while (true) {
    try {
      const real = await fs.realpath(current);
      return trailing.length ? path.join(real, ...trailing.reverse()) : real;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const parent = path.dirname(current);
      // Hit the filesystem root without finding anything that exists.
      if (parent === current) return path.resolve(filePath);
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Splits a shell command into argv-style tokens, honouring single and double
 * quotes so a quoted argument containing whitespace — `cat "my secrets/id_rsa"`
 * — survives as one token instead of being torn apart by a bare whitespace
 * split, which would mangle the path past recognition and let it slip by
 * undetected.
 *
 * Shell words aren't the same as regex captures: `"/path/to"/.ssh/id_rsa`
 * is one argument the shell concatenates from a quoted and an unquoted
 * segment, with no whitespace between them. Any consecutive matches with
 * no whitespace in the original string are merged here so a check that
 * resolves the whole path cannot be evaded by splitting it across quotes.
 */
function splitCommandTokens(command: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  let lastEnd = -1;
  while ((match = pattern.exec(command)) !== null) {
    const piece = match[1] ?? match[2] ?? match[3];
    if (lastEnd === match.index && tokens.length > 0) {
      // No whitespace between the previous match and this one → same word.
      tokens[tokens.length - 1] += piece;
    } else {
      tokens.push(piece);
    }
    lastEnd = match.index + match[0].length;
  }
  return tokens;
}

/**
 * A token from a shell command that could plausibly be a path argument: any
 * non-flag token, including a bare filename a command might read. Deliberately
 * broad rather than narrow: a non-path token like a numeric argument just
 * resolves to nothing sensitive and costs one wasted lookup, whereas narrowing
 * this and missing a real path is the failure mode that matters here.
 */
function looksLikePathToken(token: string): boolean {
  return !token.startsWith('-');
}

/** Removes a single enclosing pair of matching quotes so `"/abs/.ssh/id_rsa"` → `/abs/.ssh/id_rsa`. */
function stripEnclosingQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

/**
 * curl, httpie and others take `@/path/to/file` to mean "read the body from
 * this file". The `@` is syntax, not part of the path, and stripping it lets
 * `--data=@/home/me/.ssh/id_rsa` and `-d@/home/me/.ssh/id_rsa` resolve.
 */
function stripAtPrefix(value: string): string {
  return value.startsWith('@') ? value.slice(1) : value;
}

/** Looks like the start of an absolute POSIX, home-relative, dot-relative or Windows path. */
function looksLikePath(value: string): boolean {
  return /^(?:[\/~.]|[A-Za-z]:[\\/])/.test(value);
}

/**
 * Strips curl-style suffixes that are part of the form syntax rather than
 * part of the path. `file=@/path/to/x;type=text/plain` → `/path/to/x`;
 * `file=</path` → `/path`. Done after '@' stripping.
 */
function stripCurlFormSuffix(value: string): string {
  const semi = value.indexOf(';');
  return semi === -1 ? value : value.slice(0, semi);
}

function stripFileReadPrefix(value: string): string {
  return value.startsWith('<') ? value.slice(1) : value;
}

/**
 * Pushes `value`, plus its '@'-stripped and curl-form-stripped variants, into
 * `out` when they look path-shaped enough to be worth resolving. Kept narrow
 * on purpose: unstripped and stripped forms both get through so no parser
 * disagreement between us and the shell can slip a path past the check.
 *
 * Curl's `-F name=@file1,@file2` splits on comma, so each file is pushed
 * individually. Quotes are stripped again after prefix/suffix removal so a
 * value like `"@/path/.ssh/id_rsa"` resolves cleanly.
 */
function pushCandidate(out: string[], value: string): void {
  if (!value) return;
  const unquoted = stripEnclosingQuotes(value);
  // Comma lists for multi-file curl forms. Each piece is treated the same,
  // but the whole value stays a candidate so a file literally named `a,b`
  // (or a comma-containing directory) still resolves.
  const pieces = unquoted.includes(',') ? [unquoted, ...unquoted.split(',')] : [unquoted];
  for (const piece of pieces) {
    if (!piece) continue;
    const firstUnquoted = stripEnclosingQuotes(piece);
    const noPrefix = stripEnclosingQuotes(stripFileReadPrefix(stripAtPrefix(firstUnquoted)));
    const base = stripEnclosingQuotes(stripCurlFormSuffix(noPrefix));
    out.push(firstUnquoted);
    if (noPrefix !== firstUnquoted) out.push(noPrefix);
    if (base !== noPrefix) out.push(base);
  }
}

/**
 * Extracts path-shaped sub-strings from a single token so every curl, httpie,
 * scp and file-flag form resolves. The approach is deliberately generous:
 * try every suffix after '=' or '@' in any token, including bare `key=@/path`
 * and `file=</path` forms that arrive as separate argv tokens after a
 * `-F`/`--form` flag. A false positive costs one wasted realpath lookup; a
 * false negative lets a protected credential through.
 */
function extractPathCandidates(token: string): string[] {
  const candidates: string[] = [];
  if (looksLikePathToken(token)) pushCandidate(candidates, token);

  // Scan every '=' and '@' in any token — not just flags — so that
  // `file=@/home/me/.ssh/id_rsa` passed as its own argv token (curl's
  // `-F name=@file` form) is caught even though it doesn't start with '-'.
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i];
    if (ch === '=' || ch === '@') {
      pushCandidate(candidates, token.slice(i + 1));
    }
  }

  // Short-flag-with-attached-value forms: `-o/path`, `-F@/path`,
  // `-dC:\users\me\.ssh\id_rsa`. Try every suffix position so multi-letter
  // short flags like `-oFoo=/path` are caught.
  if (token.startsWith('-') && token.length > 2 && token[1] !== '-') {
    for (let i = 2; i < token.length; i += 1) {
      const rest = stripFileReadPrefix(stripAtPrefix(stripEnclosingQuotes(token.slice(i))));
      if (looksLikePath(rest)) {
        candidates.push(rest);
        const stripped = stripCurlFormSuffix(rest);
        if (stripped !== rest) candidates.push(stripped);
      }
    }
  }

  // Inline shell payload: `sh -c "cat ~/.ssh/id_rsa"` arrives as one token
  // after quote-stripping. Re-tokenise the content so its own paths are seen.
  for (const sub of splitCommandTokens(token)) {
    if (sub !== token && looksLikePathToken(sub)) candidates.push(sub);
  }
  return candidates;
}

function expandHome(token: string): string {
  if (token === '~') return os.homedir();
  if (token.startsWith('~/') || token.startsWith('~\\')) {
    return path.join(os.homedir(), token.slice(2));
  }
  return token;
}

/**
 * Whether a shell command references a protected credential location in any
 * of its arguments — `run_command` has no single structured path the way
 * `read_file`/`write_file` do, so this scans tokens heuristically rather than
 * refusing outright. Returns the real path found, or undefined.
 */
export async function commandTouchesSensitivePath(
  command: string,
  cwd: string = process.cwd(),
  sensitiveDirs: string[] = defaultSensitiveDirs()
): Promise<string | undefined> {
  const tokens = splitCommandTokens(command).slice(1);
  const realDirs = await Promise.all(sensitiveDirs.map((dir) => realPathOrNearest(dir)));

  for (const raw of tokens) {
    for (const candidate of extractPathCandidates(raw)) {
      const expanded = expandHome(candidate);
      const realPath = await realPathOrNearest(path.resolve(cwd, expanded));
      if (isInsideAnyDirectory(realPath, realDirs) || isSensitiveBasename(realPath)) {
        return realPath;
      }
    }
  }
  return undefined;
}

export interface PathVerdict {
  blocked: boolean;
  /** Ready-to-print refusal, phrased for the verb that triggered the check. */
  refusal?: string;
  realPath: string;
}

/** Single decision point for "may a file tool touch this path at all?". */
export async function checkPath(
  filePath: string,
  verb: 'read' | 'write',
  sensitiveDirs: string[] = defaultSensitiveDirs()
): Promise<PathVerdict> {
  const realPath = await realPathOrNearest(filePath);
  // Both sides must be canonical or the comparison is meaningless: Windows
  // hands out 8.3 short paths (C:\Users\SAMUKE~1.MAG\...) for the same
  // directory the long form names, and either side may be a symlink.
  const realDirs = await Promise.all(sensitiveDirs.map((dir) => realPathOrNearest(dir)));
  if (isInsideAnyDirectory(realPath, realDirs)) {
    return {
      blocked: true,
      refusal:
        verb === 'read'
          ? 'refused to read from a protected credential directory'
          : 'refused to write inside a protected credential directory',
      realPath,
    };
  }
  if (isSensitiveBasename(realPath)) {
    const name = path.basename(realPath);
    return {
      blocked: true,
      refusal:
        verb === 'read'
          ? `refused to read a protected credential file (${name})`
          : `refused to write to a protected credential file (${name})`,
      realPath,
    };
  }
  return { blocked: false, realPath };
}
