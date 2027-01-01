import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clientFromEnv,
  apiBaseProblem,
  envSettings,
  CollabClient,
  REQUEST_TIMEOUT_MS,
  RETRY_MIN_REMAINING_MS,
  UPLOAD_TIMEOUT_MS,
} from '../src/client.js';
import { DEFAULT_API_BASE } from '../src/config.js';
import { fakeFetch, fakeKey, fakeSleep, fixture, type Call, type Step } from './helpers.js';

const KEY = fakeKey();
const BASE = 'https://api.example.test';

function client(steps: Step[] | ((call: Call) => Step)) {
  const f = fakeFetch(steps);
  const s = fakeSleep();
  const c = new CollabClient({
    apiBase: BASE,
    botKey: KEY,
    fetchImpl: f.fetchImpl,
    sleep: s.sleep,
  });
  return { c, calls: f.calls, delays: s.delays };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CollabClient.request', () => {
  it('sends the bot key, JSON body and the path under apiBase', async () => {
    const { c, calls } = client([{ status: 201, body: { comment: {} } }]);
    const r = await c.request('POST', '/board/tickets/x/comments', { content: 'hi' });
    expect(r).toEqual({ ok: true, status: 201, body: { comment: {} } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: `${BASE}/board/tickets/x/comments`,
      method: 'POST',
      body: JSON.stringify({ content: 'hi' }),
    });
    expect(calls[0]!.headers.authorization).toBe(`Bot ${KEY}`);
    expect(calls[0]!.headers['content-type']).toBe('application/json');
  });

  it('a GET without a body sends no Content-Type and no body', async () => {
    const { c, calls } = client([{ status: 200, body: { projects: [] } }]);
    await c.request('GET', '/board/companies/c/projects');
    expect(calls[0]!.body).toBeUndefined();
    expect(calls[0]!.headers['content-type']).toBeUndefined();
  });

  it('a trailing slash on apiBase is trimmed', async () => {
    const f = fakeFetch([{ status: 200, body: {} }]);
    const c = new CollabClient({ apiBase: `${BASE}//`, botKey: KEY, fetchImpl: f.fetchImpl });
    await c.request('GET', '/identity/bots/me');
    expect(f.calls[0]!.url).toBe(`${BASE}/identity/bots/me`);
  });

  it('a path that does not start with / throws, nothing sent', async () => {
    const { c, calls } = client([]);
    await expect(c.request('GET', 'board/x')).rejects.toThrow('path must start with /');
    expect(calls).toHaveLength(0);
  });

  it('GET 503 then 200 -> one ok result, 2 calls, waited 500 ms', async () => {
    const { c, calls, delays } = client([
      { status: 503, body: { error: { code: 'X', message: 'down' } } },
      { status: 200, body: { tickets: [] } },
    ]);
    const r = await c.request('GET', '/board/x');
    expect(r).toEqual({ ok: true, status: 200, body: { tickets: [] } });
    expect(calls).toHaveLength(2);
    expect(delays).toEqual([500]);
  });

  it('GET failing every time -> 3 calls (500 ms then 1500 ms), the last answer verbatim', async () => {
    const down = { error: { code: 'INTERNAL', message: 'boom' } };
    const { c, calls, delays } = client([
      { throws: new TypeError('fetch failed') },
      { status: 502, body: down },
      { status: 500, body: down },
    ]);
    const r = await c.request('GET', '/board/x');
    expect(r).toEqual({ ok: false, status: 500, body: down });
    expect(calls).toHaveLength(3);
    expect(delays).toEqual([500, 1500]);
  });

  it('GET 404 / 409 / 429 -> no retry, the server body verbatim', async () => {
    for (const status of [404, 409, 429]) {
      const body = { error: { code: `E${status}`, message: 'm' }, ticket: { version: 2 } };
      const { c, calls } = client([{ status, body }]);
      expect(await c.request('GET', '/board/x')).toEqual({ ok: false, status, body });
      expect(calls).toHaveLength(1);
    }
  });

  it('POST without retrySafe and a network error -> 1 call, status 0, NETWORK', async () => {
    const { c, calls, delays } = client([{ throws: new TypeError('fetch failed') }]);
    const r = await c.request('POST', '/board/tickets/x/comments', { content: 'a' });
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
    expect(r.ok).toBe(false);
    expect(r.status).toBe(0);
    expect(r.body).toEqual({ error: { code: 'NETWORK', message: expect.any(String) } });
  });

  it('POST / PATCH without retrySafe and a 503 -> 1 call', async () => {
    for (const method of ['POST', 'PATCH'] as const) {
      const { c, calls } = client([
        { status: 503, body: {} },
        { status: 200, body: {} },
      ]);
      const r = await c.request(method, '/board/tickets/x', { version: 1 });
      expect(r.status).toBe(503);
      expect(calls).toHaveLength(1);
    }
  });

  it('Review Focus 5: a retried POST whose first answer was lost stores one comment', async () => {
    // The fake server stores the comment, then the connection drops before the answer arrives.
    const stored = new Map<string, { comment: { messageId: string } }>();
    const server = (call: Call): Step => {
      const body = JSON.parse(call.body!) as { idempotencyKey: string };
      const seen = stored.get(body.idempotencyKey);
      if (seen) return { status: 200, body: { ...seen, replayed: true } };
      stored.set(body.idempotencyKey, { comment: { messageId: `ms_${stored.size + 1}` } });
      return { throws: new TypeError('socket hang up') };
    };
    const { c, calls, delays } = client(server);
    const r = await c.request(
      'POST',
      '/board/tickets/x/comments',
      { content: 'done', idempotencyKey: 'mcp:1234' },
      { retrySafe: true },
    );
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).toBe(calls[0]!.body);
    expect(JSON.parse(calls[1]!.body!).idempotencyKey).toBe('mcp:1234');
    expect(delays).toEqual([500]);
    expect(r).toEqual({
      ok: true,
      status: 200,
      body: { comment: { messageId: 'ms_1' }, replayed: true },
    });
    expect(stored.size).toBe(1);
  });

  it('retrySafe on a body without a valid idempotencyKey throws, nothing sent', async () => {
    const { c, calls } = client([]);
    const bodies = [
      undefined,
      { content: 'a' },
      { idempotencyKey: 7 },
      { idempotencyKey: '' },
      { idempotencyKey: 'has space' },
      { idempotencyKey: 'a/b' },
      { idempotencyKey: 'k'.repeat(129) },
    ];
    for (const body of bodies) {
      await expect(
        c.request('POST', '/board/tickets/x/comments', body, { retrySafe: true }),
      ).rejects.toThrow('retrySafe needs a body with a valid idempotencyKey');
    }
    expect(calls).toHaveLength(0);
  });

  it('retrySafe accepts every IDEM_KEY_RE character up to 128 long', async () => {
    const key = `mcp:Az09._-${'k'.repeat(117)}`;
    expect(key).toHaveLength(128);
    const { c, calls } = client([{ status: 201, body: {} }]);
    const r = await c.request('POST', '/x', { idempotencyKey: key }, { retrySafe: true });
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('a retrySafe PATCH that got no answer is sent again with the same bytes', async () => {
    const body = { idempotencyKey: 'mcp:1' };
    const { c, calls } = client([{ throws: new Error('x') }, { status: 200, body: {} }]);
    expect((await c.request('PATCH', '/board/x', body, { retrySafe: true })).ok).toBe(true);
    expect(calls.map((x) => x.body)).toEqual([JSON.stringify(body), JSON.stringify(body)]);
  });

  it('every call says which client this is, and an etag asks only for what changed', async () => {
    const seen: Headers[] = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      return new Response(null, { status: 304 });
    }) as typeof fetch;
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl, sleep: async () => {} });
    const r = await c.request('GET', '/x', undefined, { etag: '"7"' });
    expect(r).toMatchObject({ ok: false, status: 304 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.get('x-collab-client')).toBe('collab-mcp/0.6.0');
    expect(seen[0]!.get('if-none-match')).toBe('"7"');
  });

  it('retrySafe is only for POST, PATCH and PUT: GET throws, nothing sent', async () => {
    const { c, calls } = client([]);
    const body = { idempotencyKey: 'mcp:1' };
    await expect(c.request('GET', '/board/x', body, { retrySafe: true })).rejects.toThrow(
      'retrySafe is only for POST, PATCH and PUT',
    );
    expect(calls).toHaveLength(0);
  });

  it('a 5xx answer that is not JSON -> ok false, the status kept, a NOT_JSON error body', async () => {
    const fetchImpl = (async () =>
      new Response('<html>Bad Gateway</html>', { status: 502 })) as typeof fetch;
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl, sleep: async () => {} });
    const r = await c.request('POST', '/board/x', { a: 1 });
    expect(r).toEqual({
      ok: false,
      status: 502,
      body: { error: { code: 'NOT_JSON', message: expect.any(String) } },
    });
  });

  it('an empty 2xx answer -> ok with an empty object', async () => {
    const fetchImpl = (async () => new Response(null, { status: 204 })) as typeof fetch;
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl });
    expect(await c.request('GET', '/board/x')).toEqual({ ok: true, status: 204, body: {} });
  });
});

describe('per-attempt timeout', () => {
  /** A fetch that never answers: it only settles when its signal aborts. */
  function hangingFetch() {
    const signals: AbortSignal[] = [];
    const fetchImpl = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return; // would hang forever: the test then times out
        signals.push(signal);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })) as unknown as typeof fetch;
    return { fetchImpl, signals };
  }

  it('the default per-attempt timeout is 35 s', () => {
    expect(REQUEST_TIMEOUT_MS).toBe(35_000);
  });

  it('a GET that never answers -> each attempt aborted, 3 attempts, status 0 NETWORK', async () => {
    const h = hangingFetch();
    const s = fakeSleep();
    const c = new CollabClient({
      apiBase: BASE,
      botKey: KEY,
      fetchImpl: h.fetchImpl,
      sleep: s.sleep,
      timeoutMs: 20,
    });
    const r = await c.request('GET', '/board/x');
    expect(h.signals).toHaveLength(3);
    expect(h.signals.every((sig) => sig.aborted)).toBe(true);
    expect(s.delays).toEqual([500, 1500]);
    expect(r).toEqual({
      ok: false,
      status: 0,
      body: {
        error: { code: 'NETWORK', message: expect.stringContaining('timed out after 20 ms') },
      },
    });
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it('a POST without retrySafe that never answers -> 1 attempt, status 0', async () => {
    const h = hangingFetch();
    const c = new CollabClient({
      apiBase: BASE,
      botKey: KEY,
      fetchImpl: h.fetchImpl,
      timeoutMs: 20,
    });
    const r = await c.request('POST', '/board/x', { content: 'a' });
    expect(h.signals).toHaveLength(1);
    expect(r.status).toBe(0);
  });

  it('a retrySafe POST that times out is retried with the same body', async () => {
    const bodies: string[] = [];
    const signals: AbortSignal[] = [];
    const fetchImpl = ((_url: string, init: RequestInit) => {
      bodies.push(init.body as string);
      if (init.signal) signals.push(init.signal);
      if (bodies.length > 1) {
        return Promise.resolve(new Response('{"replayed":true}', { status: 200 }));
      }
      // Never answers; only an abort settles it (without a signal the test times out).
      return new Promise<Response>((_resolve, reject) =>
        init.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
      );
    }) as unknown as typeof fetch;
    const s = fakeSleep();
    const c = new CollabClient({
      apiBase: BASE,
      botKey: KEY,
      fetchImpl,
      sleep: s.sleep,
      timeoutMs: 20,
    });
    const body = { content: 'a', idempotencyKey: 'mcp:t' };
    const r = await c.request('POST', '/board/x', body, { retrySafe: true });
    expect(r).toEqual({ ok: true, status: 200, body: { replayed: true } });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(signals).toHaveLength(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]).not.toBe(signals[0]);
  });

  it('a body that stalls after the headers is aborted too', async () => {
    const signals: AbortSignal[] = [];
    const fetchImpl = ((_url: string, init: RequestInit) => {
      if (init.signal) signals.push(init.signal);
      const stream = new ReadableStream({
        start(controller) {
          init.signal?.addEventListener('abort', () => controller.error(init.signal!.reason));
        },
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    }) as unknown as typeof fetch;
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl, timeoutMs: 20 });
    const r = await c.request('POST', '/board/x', { a: 1 });
    expect(r.status).toBe(0);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
  });

  it('putPresigned that never answers -> status 0, not retried', async () => {
    const h = hangingFetch();
    const spy = vi.spyOn(AbortSignal, 'timeout');
    // The PUT's budget is UPLOAD_TIMEOUT_MS, not timeoutMs: a deadline 1 020 ms out cuts it to 20.
    // The clock is injected and frozen, so a slow runner cannot eat the 20 ms before the call.
    const c = new CollabClient({
      apiBase: BASE,
      botKey: KEY,
      fetchImpl: h.fetchImpl,
      timeoutMs: 20,
      deadlineAt: 1_020,
      now: () => 0,
    });
    try {
      const r = await c.putPresigned('https://s3.example.test/k', {}, new Uint8Array([1]));
      expect(spy.mock.calls.map((a) => a[0])).toEqual([20]);
      expect(h.signals).toHaveLength(1);
      expect(r.status).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('companyId and deadlineAt options', () => {
  const CO = 'co_01M6CRWHZ8TW55Y5H7JWRPX001';

  /** A client whose clock the test sets; `AbortSignal.timeout` is spied to see each attempt's budget. */
  function deadlineClient(steps: Step[], now: { t: number }, timeoutMs = 10_000) {
    const f = fakeFetch(steps);
    const s = fakeSleep();
    const spy = vi.spyOn(AbortSignal, 'timeout');
    const c = new CollabClient({
      apiBase: BASE,
      botKey: KEY,
      fetchImpl: f.fetchImpl,
      sleep: s.sleep,
      timeoutMs,
      deadlineAt: 25_000,
      now: () => now.t,
    });
    return {
      c,
      calls: f.calls,
      delays: s.delays,
      timeouts: () => spy.mock.calls.map((a) => a[0]),
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('companyId is the option, or undefined', () => {
    const f = fakeFetch([]);
    const withId = new CollabClient({
      apiBase: BASE,
      botKey: KEY,
      fetchImpl: f.fetchImpl,
      companyId: CO,
    });
    const without = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl: f.fetchImpl });
    expect(withId.companyId).toBe(CO);
    expect(without.companyId).toBeUndefined();
  });

  it('RETRY_MIN_REMAINING_MS is 3000', () => {
    expect(RETRY_MIN_REMAINING_MS).toBe(3_000);
  });

  it('with plenty of time left the attempt timeout is timeoutMs (10 000)', async () => {
    const d = deadlineClient([{ status: 200, body: {} }], { t: 0 });
    await d.c.request('GET', '/board/x');
    expect(d.timeouts()).toEqual([10_000]);
  });

  it('close to the deadline the attempt timeout is remaining - 1000 (4 000 at now 20 000)', async () => {
    const d = deadlineClient([{ status: 200, body: {} }], { t: 20_000 });
    await d.c.request('GET', '/board/x');
    expect(d.timeouts()).toEqual([4_000]);
  });

  it('a timeout message names the shortened budget', async () => {
    const fetchImpl = ((_u: string, init: RequestInit) =>
      new Promise<Response>((_res, reject) =>
        init.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
      )) as unknown as typeof fetch;
    const c = new CollabClient({
      apiBase: BASE,
      botKey: KEY,
      fetchImpl,
      timeoutMs: 1_000,
      deadlineAt: 1_030,
      now: () => 0,
    });
    const r = await c.request('POST', '/board/x', {});
    expect(r).toMatchObject({
      status: 0,
      body: {
        error: { code: 'NETWORK', message: expect.stringContaining('timed out after 30 ms') },
      },
    });
  });

  it('a 5xx with 2 500 ms left is not retried', async () => {
    const d = deadlineClient([{ status: 503, body: { error: { code: 'X', message: 'down' } } }], {
      t: 22_500,
    });
    const r = await d.c.request('GET', '/board/x');
    expect(r.status).toBe(503);
    expect(d.calls).toHaveLength(1);
    expect(d.delays).toEqual([]);
  });

  it('a 5xx with exactly 3 000 ms left is retried', async () => {
    const d = deadlineClient([{ status: 503 }, { status: 200, body: { ok: 1 } }], { t: 22_000 });
    const r = await d.c.request('GET', '/board/x');
    expect(r).toEqual({ ok: true, status: 200, body: { ok: 1 } });
    expect(d.calls).toHaveLength(2);
    expect(d.delays).toEqual([500]);
  });

  it('at the deadline no fetch is made: status 0 NETWORK "deadline passed"', async () => {
    const d = deadlineClient([], { t: 25_000 });
    const r = await d.c.request('GET', '/board/x');
    expect(r).toEqual({
      ok: false,
      status: 0,
      body: { error: { code: 'NETWORK', message: 'deadline passed' } },
    });
    expect(d.calls).toHaveLength(0);
  });

  it('within 1 000 ms of the deadline no fetch is made either', async () => {
    const d = deadlineClient([], { t: 24_000 });
    const r = await d.c.request('POST', '/board/x', { a: 1 });
    expect(r.status).toBe(0);
    expect(d.calls).toHaveLength(0);
  });

  it('putPresigned obeys the deadline too', async () => {
    const d = deadlineClient([], { t: 25_000 });
    const r = await d.c.putPresigned('https://s3.example.test/k', {}, new Uint8Array([1]));
    expect(r.status).toBe(0);
    expect(d.calls).toHaveLength(0);
  });

  it('putPresigned gets UPLOAD_TIMEOUT_MS (300 s), not timeoutMs, without a deadline', async () => {
    expect(UPLOAD_TIMEOUT_MS).toBe(300_000);
    const spy = vi.spyOn(AbortSignal, 'timeout');
    const f = fakeFetch([{ status: 200 }]);
    const c = new CollabClient({
      apiBase: BASE,
      botKey: KEY,
      fetchImpl: f.fetchImpl,
      timeoutMs: 35_000,
    });
    const r = await c.putPresigned('https://s3.example.test/k', {}, new Uint8Array([1]));
    expect(r.ok).toBe(true);
    expect(spy.mock.calls.map((a) => a[0])).toEqual([300_000]);
  });

  it('putPresigned near the deadline gets remaining - 1000', async () => {
    const d = deadlineClient([{ status: 200 }], { t: 20_000 });
    await d.c.putPresigned('https://s3.example.test/k', {}, new Uint8Array([1]));
    expect(d.timeouts()).toEqual([4_000]);
  });

  it('without deadlineAt the timeout is timeoutMs and the retry waits are unchanged', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    const { c, delays } = client([{ status: 503 }, { status: 503 }, { status: 200, body: {} }]);
    await c.request('GET', '/board/x');
    expect(spy.mock.calls.map((a) => a[0])).toEqual([35_000, 35_000, 35_000]);
    expect(delays).toEqual([500, 1500]);
  });
});

describe('the bot key never leaves in a result or an error', () => {
  it('a network error whose message carries the key', async () => {
    const { c } = client(() => ({ throws: new Error(`connect failed for Bot ${KEY}`) }));
    const r = await c.request('GET', '/board/x');
    expect(r.status).toBe(0);
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it('a server body echoing the key', async () => {
    const { c } = client([{ status: 400, body: { error: { code: 'X', message: `bad ${KEY}` } } }]);
    const r = await c.request('POST', '/board/x', { a: 1 });
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(r.body).toEqual({ error: { code: 'X', message: 'bad [redacted]' } });
  });

  it('me() failing: the thrown message has the status and code, not the key', async () => {
    const { c } = client([
      { status: 401, body: { error: { code: 'INVALID_BOT_KEY', message: KEY } } },
    ]);
    const err = await c.me().then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain('401');
    expect(err?.message).toContain('INVALID_BOT_KEY');
    expect(err?.message).not.toContain(KEY);
  });

  it('putPresigned network error', async () => {
    const { c } = client(() => ({ throws: new Error(`x ${KEY}`) }));
    const r = await c.putPresigned('https://s3.example.test/k', {}, new Uint8Array([1]));
    expect(r.status).toBe(0);
    expect(JSON.stringify(r)).not.toContain(KEY);
  });
});

describe('CollabClient.me', () => {
  it('decodes GET /identity/bots/me once and caches it', async () => {
    const { c, calls } = client([{ status: 200, body: fixture('me') }]);
    const me = await c.me();
    expect(me).toEqual({
      botId: 'bt_codex',
      companyId: 'co_1',
      companySlug: 'co-1',
      handle: 'codex',
      name: 'codex',
      kind: 'LOCAL',
      projectIds: ['pj_api'],
    });
    expect(await c.me()).toBe(me);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: `${BASE}/identity/bots/me`, method: 'GET' });
  });

  it('a failed me() is not cached', async () => {
    const { c, calls } = client([
      { status: 403, body: { error: { code: 'BOT_REVOKED', message: 'm' } } },
      { status: 200, body: fixture('me') },
    ]);
    await expect(c.me()).rejects.toThrow('BOT_REVOKED');
    expect((await c.me()).botId).toBe('bt_codex');
    expect(calls).toHaveLength(2);
  });

  it('an unexpected body throws', async () => {
    const { c } = client([{ status: 200, body: { botId: 'bt_1' } }]);
    await expect(c.me()).rejects.toThrow('unexpected bots/me shape');
  });
});

describe('CollabClient.putPresigned', () => {
  it('PUTs the bytes with exactly the returned headers and no Authorization, once', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl });
    const data = new TextEncoder().encode('# hi');
    const headers = { 'Content-Type': 'text/markdown', 'x-amz-tagging': 'collab-pending=1' };
    const url = 'https://bucket.s3.example.test/k?X-Amz-Signature=1';
    const r = await c.putPresigned(url, headers, data);
    expect(r).toEqual({ ok: true, status: 200, body: {} });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(url);
    expect(seen[0]!.init.method).toBe('PUT');
    expect(seen[0]!.init.headers).toEqual(headers);
    expect(seen[0]!.init.body).toBe(data);
    expect(JSON.stringify(seen[0]!.init)).not.toContain(KEY);
  });

  it('an S3 error -> ok false with UPLOAD_FAILED and the status, no retry', async () => {
    let n = 0;
    const fetchImpl = (async () => {
      n += 1;
      return new Response('<Error><Code>SignatureDoesNotMatch</Code></Error>', { status: 403 });
    }) as unknown as typeof fetch;
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl });
    const r = await c.putPresigned('https://s3.example.test/k', {}, new Uint8Array());
    expect(r).toEqual({
      ok: false,
      status: 403,
      body: { error: { code: 'UPLOAD_FAILED', message: expect.stringContaining('403') } },
    });
    expect(n).toBe(1);
  });

  it('never follows a redirect: redirect error, a redirected PUT is a failure', async () => {
    const seen: RequestInit[] = [];
    // A fetch that follows redirects unless told not to, as the real one does.
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      seen.push(init);
      if (init.redirect === 'error') throw new TypeError('fetch failed: unexpected redirect');
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl });
    const r = await c.putPresigned('https://s3.example.test/k', {}, new Uint8Array([1]));
    expect(seen.map((i) => i.redirect)).toEqual(['error']);
    expect(r).toMatchObject({ ok: false, status: 0, body: { error: { code: 'NETWORK' } } });
  });

  it('a 302 answer is a refused upload, not followed', async () => {
    const fetchImpl = (async () =>
      new Response(null, {
        status: 302,
        headers: { Location: 'http://evil.example.test/k' },
      })) as unknown as typeof fetch;
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl });
    const r = await c.putPresigned('https://s3.example.test/k', {}, new Uint8Array([1]));
    expect(r).toMatchObject({ ok: false, status: 302, body: { error: { code: 'UPLOAD_FAILED' } } });
  });

  it('a URL that is not https throws, nothing sent', async () => {
    const { c, calls } = client([]);
    for (const url of ['http://s3.example.test/k', 'file:///etc/passwd', 'not a url']) {
      await expect(c.putPresigned(url, {}, new Uint8Array())).rejects.toThrow(
        'upload url must be https',
      );
    }
    expect(calls).toHaveLength(0);
  });
});

describe('CollabClient.fetchBytes', () => {
  const URL_ = 'https://bucket.s3.example.test/k?X-Amz-Signature=1';
  const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 256);

  /** A fetch answering `make()` and recording each call's url and init. */
  function recording(make: () => Response | Promise<Response>) {
    const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen.push({ url, init });
      return make();
    }) as unknown as typeof fetch;
    return { fetchImpl, seen };
  }

  /** A body without a Content-Length header: one chunk per entry. */
  const streamed = (chunks: Uint8Array[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const ch of chunks) controller.enqueue(ch);
        controller.close();
      },
    });

  it('returns the bytes, a GET with no Authorization (no headers at all)', async () => {
    const data = bytes(1000);
    const r = recording(() => new Response(data, { status: 200 }));
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl: r.fetchImpl });
    const out = await c.fetchBytes(URL_, 2000);
    expect(out).toEqual(data);
    expect(r.seen).toHaveLength(1);
    expect(r.seen[0]!.url).toBe(URL_);
    expect(new Headers(r.seen[0]!.init?.headers).has('authorization')).toBe(false);
    expect(JSON.stringify(r.seen[0]!.init ?? {})).not.toContain(KEY);
    expect(r.seen[0]!.init?.method ?? 'GET').toBe('GET');
  });

  it('never follows a redirect: redirect error, a redirected GET is a failure', async () => {
    const seen: Array<RequestInit | undefined> = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      seen.push(init);
      if (init?.redirect === 'error') throw new TypeError('unexpected redirect');
      return new Response(bytes(4), { status: 200 });
    }) as unknown as typeof fetch;
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl });
    await expect(c.fetchBytes(URL_, 10)).rejects.toThrow('request failed: unexpected redirect');
    expect(seen.map((i) => i?.redirect)).toEqual(['error']);
  });

  it('a 302 answer is a failure, not followed', async () => {
    const r = recording(
      () =>
        new Response(null, { status: 302, headers: { Location: 'http://evil.example.test/k' } }),
    );
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl: r.fetchImpl });
    await expect(c.fetchBytes(URL_, 10)).rejects.toThrow('HTTP 302');
    expect(r.seen).toHaveLength(1);
  });

  it('a null body or 0 bytes is a failure, never an empty result', async () => {
    const none = recording(() => new Response(null, { status: 200 }));
    const c1 = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl: none.fetchImpl });
    await expect(c1.fetchBytes(URL_, 10)).rejects.toThrow('the file is empty');
    const empty = recording(() => new Response(streamed([]), { status: 200 }));
    const c2 = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl: empty.fetchImpl });
    await expect(c2.fetchBytes(URL_, 10)).rejects.toThrow('the file is empty');
  });

  it('a body of exactly maxBytes comes back whole', async () => {
    const r = recording(() => new Response(streamed([bytes(6), bytes(4)]), { status: 200 }));
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl: r.fetchImpl });
    expect((await c.fetchBytes(URL_, 10)).byteLength).toBe(10);
  });

  it('refuses a URL that is not https before any fetch', async () => {
    const r = recording(() => new Response(null));
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl: r.fetchImpl });
    for (const url of ['http://s3.example.test/k', 'file:///etc/passwd', 'not a url']) {
      await expect(c.fetchBytes(url, 10)).rejects.toThrow('view url must be https');
    }
    expect(r.seen).toHaveLength(0);
  });

  it('a Content-Length over maxBytes -> larger than at once, the download aborted', async () => {
    // 5 bytes and never closed: reading the body would hang, so only the header can refuse it.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes(5));
      },
    });
    const r = recording(
      () => new Response(body, { status: 200, headers: { 'Content-Length': '11' } }),
    );
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl: r.fetchImpl });
    await expect(c.fetchBytes(URL_, 10)).rejects.toThrow('the file is larger than 10 bytes');
    expect(r.seen[0]!.init?.signal?.aborted).toBe(true);
  });

  it('a streamed body passing maxBytes without a length header -> larger than', async () => {
    const r = recording(() => new Response(streamed([bytes(6), bytes(5)]), { status: 200 }));
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl: r.fetchImpl });
    await expect(c.fetchBytes(URL_, 10)).rejects.toThrow('the file is larger than 10 bytes');
  });

  it('a 403 -> HTTP 403, not retried', async () => {
    const r = recording(() => new Response('<Error>AccessDenied</Error>', { status: 403 }));
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl: r.fetchImpl });
    await expect(c.fetchBytes(URL_, 10)).rejects.toThrow('HTTP 403');
    expect(r.seen).toHaveLength(1);
  });

  it('a network error -> request failed, not retried', async () => {
    const { c, calls } = client(() => ({ throws: new Error('socket hang up') }));
    await expect(c.fetchBytes(URL_, 10)).rejects.toThrow('request failed: socket hang up');
    expect(calls).toHaveLength(1);
  });

  it('a fetch that never answers is cut at the attempt timeout', async () => {
    const signals: AbortSignal[] = [];
    const fetchImpl = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return; // would hang forever: the test then times out
        signals.push(signal);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })) as unknown as typeof fetch;
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl, timeoutMs: 20 });
    await expect(c.fetchBytes(URL_, 10)).rejects.toThrow('request failed: timed out after 20 ms');
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
  });

  it('a body that stalls after the headers is cut too', async () => {
    const fetchImpl = ((_url: string, init?: RequestInit) => {
      const stream = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason));
        },
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    }) as unknown as typeof fetch;
    const c = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl, timeoutMs: 20 });
    await expect(c.fetchBytes(URL_, 10)).rejects.toThrow('request failed: timed out after 20 ms');
  });

  describe('with a deadline', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('the attempt timeout is cut to remaining - 1000', async () => {
      const spy = vi.spyOn(AbortSignal, 'timeout');
      const r = recording(() => new Response(bytes(3), { status: 200 }));
      const c = new CollabClient({
        apiBase: BASE,
        botKey: KEY,
        fetchImpl: r.fetchImpl,
        timeoutMs: 10_000,
        deadlineAt: 25_000,
        now: () => 20_000,
      });
      await c.fetchBytes(URL_, 10);
      expect(spy.mock.calls.map((a) => a[0])).toEqual([4_000]);
    });

    it('at the deadline no fetch is made', async () => {
      const r = recording(() => new Response(bytes(3), { status: 200 }));
      const c = new CollabClient({
        apiBase: BASE,
        botKey: KEY,
        fetchImpl: r.fetchImpl,
        deadlineAt: 25_000,
        now: () => 24_500,
      });
      await expect(c.fetchBytes(URL_, 10)).rejects.toThrow('request failed: deadline passed');
      expect(r.seen).toHaveLength(0);
    });
  });

  it('a thrown message never carries the bot key', async () => {
    const { c } = client(() => ({ throws: new Error(`connect failed for Bot ${KEY}`) }));
    const err = await c.fetchBytes(URL_, 10).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain('request failed');
    expect(err?.message).not.toContain(KEY);
  });
});

describe('envSettings', () => {
  it('trims the key and defaults the base', () => {
    expect(envSettings({ COLLAB_BOT_KEY: ' k ' })).toEqual({
      apiBase: DEFAULT_API_BASE,
      botKey: 'k',
    });
    expect(DEFAULT_API_BASE).toBe('https://api.collab.sunwai.com');
  });

  it('no key throws', () => {
    expect(() => envSettings({})).toThrow('COLLAB_BOT_KEY is not set');
  });

  it('COLLAB_API_BASE must be https, or plain http to this machine only', () => {
    const env = (base: string) => ({ COLLAB_BOT_KEY: 'k', COLLAB_API_BASE: base });
    for (const ok of [
      'https://api.example.test',
      'http://localhost:3000',
      'http://127.0.0.1:8080',
      'http://[::1]:8080',
    ]) {
      expect(envSettings(env(ok)).apiBase).toBe(ok);
    }
    const bad = 'COLLAB_API_BASE must be https (http only for localhost)';
    for (const no of [
      'http://api.example.test',
      'ftp://api.example.test',
      'file:///etc/passwd',
      'not a url',
      'http://localhost.example.test',
    ]) {
      expect(() => envSettings(env(no))).toThrow(bad);
    }
  });

  it('the error does not echo the value', () => {
    const value = 'http://user:' + 'p'.repeat(12) + '@api.example.test';
    const err = (() => {
      try {
        envSettings({ COLLAB_BOT_KEY: 'k', COLLAB_API_BASE: value });
      } catch (e) {
        return e as Error;
      }
      return null;
    })();
    expect(err?.message).toBe('COLLAB_API_BASE must be https (http only for localhost)');
  });
});

describe('apiBaseProblem', () => {
  it('refuses a user name or password in COLLAB_API_BASE, without echoing it', () => {
    const secret = 'p'.repeat(12);
    for (const base of [
      `https://user:${secret}@api.example.test`,
      `https://${secret}@api.example.test`,
      `https://:${secret}@api.example.test`,
      `http://user:${secret}@localhost:3000`,
    ]) {
      expect(apiBaseProblem(base)).toBe('must not contain a user name or password');
      let message = '';
      try {
        envSettings({ COLLAB_BOT_KEY: 'k', COLLAB_API_BASE: base });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toBe('COLLAB_API_BASE must not contain a user name or password');
      expect(message).not.toContain(secret);
    }
  });

  it('accepts what envSettings accepts', () => {
    expect(apiBaseProblem('https://api.example.test/')).toBeNull();
    expect(apiBaseProblem('http://127.0.0.1:8080')).toBeNull();
    expect(apiBaseProblem('http://api.example.test')).toBe(
      'must be https (http only for localhost)',
    );
  });
});

describe('clientFromEnv', () => {
  it('no COLLAB_BOT_KEY (or a blank one) throws', () => {
    expect(() => clientFromEnv({})).toThrow('COLLAB_BOT_KEY is not set');
    expect(() => clientFromEnv({ COLLAB_BOT_KEY: '  ' })).toThrow('COLLAB_BOT_KEY is not set');
  });

  it('defaults COLLAB_API_BASE and trims a trailing slash; uses the global fetch', async () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{}, DEFAULT_API_BASE],
      [{ COLLAB_API_BASE: 'https://api.example.test/' }, 'https://api.example.test'],
    ];
    for (const [env, base] of cases) {
      const f = fakeFetch([{ status: 200, body: {} }]);
      vi.stubGlobal('fetch', f.fetchImpl);
      const c = clientFromEnv({ ...env, COLLAB_BOT_KEY: KEY });
      await c.request('GET', '/identity/bots/me');
      expect(f.calls[0]!.url).toBe(`${base}/identity/bots/me`);
      expect(f.calls[0]!.headers.authorization).toBe(`Bot ${KEY}`);
    }
  });

  it('defaults to process.env', () => {
    vi.stubEnv('COLLAB_BOT_KEY', '');
    try {
      expect(() => clientFromEnv()).toThrow('COLLAB_BOT_KEY is not set');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
