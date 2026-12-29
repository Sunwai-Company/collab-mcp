// The one HTTP client shared by the MCP tools and the watcher. Every call carries
// `Authorization: Bot <key>`; the key never appears in a result or an error (it is redacted from
// anything the server or the network stack hands back). Every attempt has its own timeout.
// Retries are limited to calls that are safe to repeat: a GET, or a POST or PATCH whose body carries an
// `idempotencyKey` (`retrySafe`), which the server replays instead of storing twice.

import { DEFAULT_API_BASE } from './config.js';
import { ME_PATH } from './routes.js';
import { apiErrorCode, botMe, type BotMe } from './shapes.js';
import { packageVersion } from './version.js';

export type { BotMe } from './shapes.js';

/** The server's JSON verbatim. A network failure or a timeout is `status: 0`, code `NETWORK`. */
export type ApiResult =
  { ok: true; status: number; body: unknown } | { ok: false; status: number; body: unknown };

export type Method = 'GET' | 'POST' | 'PATCH' | 'PUT';

/** Per attempt (headers and body): above API Gateway's 29 s, so a slow answer is still seen. */
export const REQUEST_TIMEOUT_MS = 35_000;

/**
 * A presigned PUT's timeout (instead of `timeoutMs`): a 50 MB upload on a slow line takes minutes.
 * With a `deadlineAt` it is cut like any attempt.
 */
export const UPLOAD_TIMEOUT_MS = 300_000;

/** With a `deadlineAt`: a retry is made only while at least this long remains. */
export const RETRY_MIN_REMAINING_MS = 3_000;

/** With a `deadlineAt`: this much is kept back from the last attempt's timeout. */
const DEADLINE_MARGIN_MS = 1_000;

/** Waits before the 2nd and 3rd attempt of a retryable call. */
const RETRY_DELAYS_MS = [500, 1500] as const;

/** Phase ② `IDEM_KEY_RE` (`src/config/guardrails.ts`): checked here before anything is sent. */
const IDEM_KEY_RE = /^[A-Za-z0-9:._-]{1,128}$/;

const REDACTED = '[redacted]';

const errorBody = (code: string, message: string) => ({ error: { code, message } });

const result = (ok: boolean, status: number, body: unknown): ApiResult =>
  ok ? { ok: true, status, body } : { ok: false, status, body };

/** `url` parses and is https. */
function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/** `err.message`, plus the low-level cause code (`ECONNREFUSED`, …) when there is one. */
function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: { code?: unknown } }).cause;
  return typeof cause?.code === 'string' ? `${err.message} (${cause.code})` : err.message;
}

/** What `X-Collab-Client` says for this package at `version`. */
export const clientName = (version: string): string => `collab-mcp/${version}`;

export type ClientOptions = {
  apiBase: string;
  botKey: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Per-attempt timeout; `REQUEST_TIMEOUT_MS` when absent. */
  timeoutMs?: number;
  /** Sent as `X-Collab-Client`, so the server knows what this client can read. */
  client?: string;
  /** The bot's company, when the caller knows it: the tools then skip `GET /identity/bots/me`. */
  companyId?: string;
  /**
   * Epoch ms by which every call must be over (the remote endpoint's 25 s). Each attempt's
   * timeout is then `min(timeoutMs, deadlineAt - now() - 1000)`, no attempt is made when that is
   * not positive, and a retry only while `RETRY_MIN_REMAINING_MS` remain. Absent: no deadline.
   */
  deadlineAt?: number;
  /** The clock `deadlineAt` is read against; `Date.now` when absent. */
  now?: () => number;
};

type Fetched = { res: Response; text: string };

export class CollabClient {
  readonly #apiBase: string;
  readonly #botKey: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #timeoutMs: number;
  readonly #deadlineAt: number | undefined;
  readonly #now: () => number;
  readonly #companyId: string | undefined;
  readonly #client: string;
  #me: Promise<BotMe> | undefined;

  constructor(opts: ClientOptions) {
    this.#apiBase = opts.apiBase.replace(/\/+$/, '');
    this.#botKey = opts.botKey;
    // Resolved at call time, so a fetch replaced after construction (tests) is the one used.
    this.#fetch = opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.#sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.#deadlineAt = opts.deadlineAt;
    this.#now = opts.now ?? Date.now;
    this.#companyId = opts.companyId;
    this.#client = opts.client ?? clientName(packageVersion());
  }

  /** The company id the client was built with, if any (else the tools ask `me()`). */
  get companyId(): string | undefined {
    return this.#companyId;
  }

  /**
   * One API call. Retried (2 more attempts, 500 ms then 1500 ms) only on a network error, a
   * timeout or a 5xx, and only for a GET or a `retrySafe` POST or PATCH, whose body must carry an
   * `idempotencyKey` matching `IDEM_KEY_RE`. The body is serialized once, so a retry sends
   * exactly the same bytes (the same key). With `etag` (`If-None-Match`) what did not change is
   * `{ ok: false, status: 304 }`.
   */
  async request(
    method: Method,
    path: string,
    body?: unknown,
    opts: { retrySafe?: boolean; etag?: string } = {},
  ): Promise<ApiResult> {
    if (!path.startsWith('/')) throw new Error('path must start with /');
    if (opts.retrySafe) {
      if (method !== 'POST' && method !== 'PATCH') {
        throw new Error('retrySafe is only for POST and PATCH');
      }
      const key = (body as { idempotencyKey?: unknown } | undefined)?.idempotencyKey;
      if (typeof key !== 'string' || !IDEM_KEY_RE.test(key)) {
        throw new Error('retrySafe needs a body with a valid idempotencyKey');
      }
    }
    const headers: Record<string, string> = {
      Authorization: `Bot ${this.#botKey}`,
      Accept: 'application/json',
      'X-Collab-Client': this.#client,
      ...(opts.etag !== undefined && { 'If-None-Match': opts.etag }),
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const url = `${this.#apiBase}${path}`;
    const attempts = method === 'GET' || opts.retrySafe ? RETRY_DELAYS_MS.length + 1 : 1;

    let r = await this.#once(url, init);
    for (let n = 1; n < attempts && (r.status === 0 || r.status >= 500); n += 1) {
      if (this.#msLeft() < RETRY_MIN_REMAINING_MS) break;
      await this.#sleep(RETRY_DELAYS_MS[n - 1]!);
      r = await this.#once(url, init);
    }
    return r;
  }

  /** `GET /identity/bots/me`, decoded and cached for the client's life (a failure is not cached). */
  me(): Promise<BotMe> {
    this.#me ??= this.#loadMe().catch((err: unknown) => {
      this.#me = undefined;
      throw err;
    });
    return this.#me;
  }

  /**
   * PUT `data` to a presigned S3 URL with exactly the headers the server returned (they are part
   * of the signature) and no Authorization. Not retried, and a redirect is never followed (a 3xx
   * is a refused upload); the timeout is `UPLOAD_TIMEOUT_MS`, cut to the deadline like any attempt.
   */
  async putPresigned(
    url: string,
    headers: Record<string, string>,
    data: Uint8Array,
  ): Promise<ApiResult> {
    if (!isHttps(url)) throw new Error('upload url must be https');
    const f = await this.#fetchText(
      url,
      {
        method: 'PUT',
        headers: { ...headers },
        body: data as Uint8Array<ArrayBuffer>,
        redirect: 'error',
      },
      this.#attemptTimeout(UPLOAD_TIMEOUT_MS),
    );
    if ('ok' in f) return f;
    return f.res.ok
      ? result(true, f.res.status, {})
      : result(
          false,
          f.res.status,
          errorBody('UPLOAD_FAILED', `the upload was refused (HTTP ${f.res.status})`),
        );
  }

  /**
   * GET a presigned S3 URL (a view link) and return its bytes: https only, no Authorization, not
   * retried, no redirect followed, under the per-attempt timeout and the deadline. More than
   * `maxBytes` (by `Content-Length`, or counted while streaming) aborts the download. Throws `the
   * file is larger than … bytes`, `the file is empty` (no body or 0 bytes), `HTTP <status>`, or
   * `request failed: …` (redacted) for a network error, a redirect or a timeout.
   */
  async fetchBytes(url: string, maxBytes: number): Promise<Uint8Array> {
    if (!isHttps(url)) throw new Error('view url must be https');
    const timeoutMs = this.#attemptTimeout();
    if (timeoutMs <= 0) throw new Error('request failed: deadline passed');
    const timeout = AbortSignal.timeout(timeoutMs);
    const stop = new AbortController();
    const signal = AbortSignal.any([timeout, stop.signal]);
    const failed = (err: unknown) => {
      const why = timeout.aborted ? `timed out after ${timeoutMs} ms` : errorText(err);
      return new Error(this.#redact(`request failed: ${why}`));
    };
    const tooLarge = () => {
      stop.abort();
      return new Error(`the file is larger than ${maxBytes} bytes`);
    };

    let res: Response;
    try {
      res = await this.#fetch(url, { method: 'GET', signal, redirect: 'error' });
    } catch (err) {
      throw failed(err);
    }
    if (!res.ok) {
      stop.abort();
      throw new Error(`HTTP ${res.status}`);
    }
    const length = res.headers.get('content-length');
    if (length !== null && Number(length) > maxBytes) throw tooLarge();
    const empty = () => new Error('the file is empty');
    if (res.body === null) throw empty();

    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (err) {
        throw failed(err);
      }
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maxBytes) throw tooLarge();
      chunks.push(chunk.value);
    }
    if (total === 0) throw empty();
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.byteLength;
    }
    return out;
  }

  /** Time left before `deadlineAt`; infinite without one. */
  #msLeft(): number {
    return this.#deadlineAt === undefined ? Infinity : this.#deadlineAt - this.#now();
  }

  /** This attempt's timeout: `budget` (`timeoutMs`), cut so the call ends 1 s before the deadline. */
  #attemptTimeout(budget = this.#timeoutMs): number {
    return Math.min(budget, this.#msLeft() - DEADLINE_MARGIN_MS);
  }

  async #loadMe(): Promise<BotMe> {
    const r = await this.request('GET', ME_PATH);
    if (!r.ok) {
      throw new Error(`GET ${ME_PATH} failed: ${r.status} ${apiErrorCode(r.body) ?? 'UNKNOWN'}`);
    }
    return botMe(r.body);
  }

  async #once(url: string, init: RequestInit): Promise<ApiResult> {
    const f = await this.#fetchText(url, init);
    if ('ok' in f) return f;
    const { res, text } = f;
    if (text === '') return result(res.ok, res.status, {});
    try {
      return result(res.ok, res.status, JSON.parse(text) as unknown);
    } catch {
      return result(false, res.status, errorBody('NOT_JSON', `HTTP ${res.status}: not JSON`));
    }
  }

  /**
   * One fetch, headers and body under `timeoutMs` (default: the per-attempt timeout), combined with
   * the caller's signal when `init` has one. The text comes back redacted; a failure or a timeout
   * is a status 0 result.
   */
  async #fetchText(
    url: string,
    init: RequestInit,
    timeoutMs = this.#attemptTimeout(),
  ): Promise<Fetched | ApiResult> {
    if (timeoutMs <= 0) return result(false, 0, errorBody('NETWORK', 'deadline passed'));
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    try {
      const res = await this.#fetch(url, { ...init, signal });
      return { res, text: this.#redact(await res.text()) };
    } catch (err) {
      const why = timeout.aborted ? `timed out after ${timeoutMs} ms` : errorText(err);
      const message = this.#redact(`request failed: ${why}`);
      return result(false, 0, errorBody('NETWORK', message));
    }
  }

  #redact(s: string): string {
    return this.#botKey === '' ? s : s.split(this.#botKey).join(REDACTED);
  }
}

/**
 * Why `url` cannot be the collab API base, or `null` when it can: it must be https, or plain http
 * to this machine only (the bot key travels in every request), and must not carry a user name or
 * password (they would be sent to that host). The same rule as the watcher's `apiBase`. The
 * answer never repeats the value.
 */
export function apiBaseProblem(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'must be https (http only for localhost)';
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    return 'must be https (http only for localhost)';
  }
  if (u.username !== '' || u.password !== '') return 'must not contain a user name or password';
  return null;
}

/**
 * `COLLAB_API_BASE` (default `DEFAULT_API_BASE`; see `apiBaseProblem`) and `COLLAB_BOT_KEY`
 * (required). The error never repeats the value.
 */
export function envSettings(env: NodeJS.ProcessEnv = process.env): {
  apiBase: string;
  botKey: string;
} {
  const botKey = env.COLLAB_BOT_KEY?.trim();
  if (!botKey) throw new Error('COLLAB_BOT_KEY is not set');
  const apiBase = env.COLLAB_API_BASE?.trim() || DEFAULT_API_BASE;
  const problem = apiBaseProblem(apiBase);
  if (problem !== null) throw new Error(`COLLAB_API_BASE ${problem}`);
  return { apiBase, botKey };
}

/** A client from the environment (see `envSettings`). */
export function clientFromEnv(env: NodeJS.ProcessEnv = process.env): CollabClient {
  return new CollabClient(envSettings(env));
}
