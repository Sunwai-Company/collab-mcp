import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ApiResult, Method } from '../../src/client.js';
import { HEARTBEAT_PATH } from '../../src/routes.js';
import { packageVersion } from '../../src/version.js';
import { HEARTBEAT_TIMEOUT_MS, createHeartbeat } from '../../src/watch/heartbeat.js';
import type { WatchBot } from '../../src/watch/config.js';
import { fakeKey } from '../helpers.js';

const K = fakeKey('k');
const K2 = fakeKey('m');

const bot = (name: string, key: string): WatchBot =>
  ({ name, key, command: ['/bin/true'], roots: ['/tmp'], allowCmdShim: false }) as WatchBot;

type Sent = { key: string; method: Method; path: string; body: unknown; opts: unknown };

/** A fake `request` per bot: answers from `answer` (a result, or an error to throw), records calls. */
function harness(answer: (key: string, n: number) => ApiResult | Error) {
  const sent: Sent[] = [];
  const logs: string[] = [];
  const clientFor = (b: WatchBot) => ({
    request: async (method: Method, path: string, body?: unknown, opts?: unknown) => {
      sent.push({ key: b.key, method, path, body, opts });
      const a = answer(b.key, sent.filter((s) => s.key === b.key).length);
      if (a instanceof Error) throw a;
      return a;
    },
  });
  return { sent, logs, clientFor, log: (l: string) => void logs.push(l) };
}

const ok: ApiResult = { ok: true, status: 200, body: { recorded: true } };
const refused = (status: number, code: string): ApiResult => ({
  ok: false,
  status,
  body: { error: { code, message: 'no' } },
});

describe('HEARTBEAT_TIMEOUT_MS', () => {
  it('is 10 s', () => {
    expect(HEARTBEAT_TIMEOUT_MS).toBe(10_000);
  });
});

describe('createHeartbeat', () => {
  it('sends POST /identity/bots/me/heartbeat { version } once per bot per beat, never retrySafe', async () => {
    const h = harness(() => ok);
    const hb = createHeartbeat([bot('a', K), bot('b', K2)], h.clientFor, '0.1.0', h.log);
    await hb.beat();
    expect(h.sent).toEqual([
      { key: K, method: 'POST', path: HEARTBEAT_PATH, body: { version: '0.1.0' }, opts: undefined },
      {
        key: K2,
        method: 'POST',
        path: HEARTBEAT_PATH,
        body: { version: '0.1.0' },
        opts: undefined,
      },
    ]);
    expect(HEARTBEAT_PATH).toBe('/identity/bots/me/heartbeat');
  });

  it('logs only when the outcome changes: ok once, then a 404 refusal once with the hint', async () => {
    const h = harness((_key, n) => (n <= 3 ? ok : refused(404, 'NOT_FOUND')));
    const hb = createHeartbeat([bot('codex', K)], h.clientFor, '0.1.0', h.log);
    await hb.beat();
    await hb.beat();
    await hb.beat();
    expect(h.logs).toEqual(['codex: heartbeat ok (version 0.1.0)']);
    await hb.beat();
    await hb.beat();
    expect(h.logs).toEqual([
      'codex: heartbeat ok (version 0.1.0)',
      'codex: heartbeat refused: 404 NOT_FOUND (the collab API may be older than this watcher, or the key is not a LOCAL bot)',
    ]);
  });

  it('a 403 has the hint, another refusal does not, and an odd code is not logged verbatim', async () => {
    const answers = [
      refused(403, 'FORBIDDEN'),
      refused(400, 'VALIDATION'),
      refused(500, 'x\ninjected line'),
    ];
    const h = harness((_key, n) => answers[n - 1]!);
    const hb = createHeartbeat([bot('a', K)], h.clientFor, '0.1.0', h.log);
    await hb.beat();
    await hb.beat();
    await hb.beat();
    expect(h.logs).toEqual([
      'a: heartbeat refused: 403 FORBIDDEN (the collab API may be older than this watcher, or the key is not a LOCAL bot)',
      'a: heartbeat refused: 400 VALIDATION',
      'a: heartbeat refused: 500 UNKNOWN',
    ]);
  });

  it('a thrown request or a status 0 is NETWORK, and beat() still resolves', async () => {
    const answers: Array<ApiResult | Error> = [
      new Error(`boom ${K}`),
      { ok: false, status: 0, body: { error: { code: 'NETWORK', message: 'timed out' } } },
      ok,
    ];
    const h = harness((_key, n) => answers[n - 1]!);
    const hb = createHeartbeat([bot('a', K)], h.clientFor, '0.1.0', h.log);
    await expect(hb.beat()).resolves.toBeUndefined();
    await expect(hb.beat()).resolves.toBeUndefined();
    await hb.beat();
    expect(h.logs).toEqual(['a: heartbeat failed: NETWORK', 'a: heartbeat ok (version 0.1.0)']);
  });

  it('one bot failing does not stop the next bot, and clientFor throwing is NETWORK too', async () => {
    const logs: string[] = [];
    const sent: string[] = [];
    const hb = createHeartbeat(
      [bot('a', K), bot('b', K2)],
      (b) => {
        if (b.key === K) throw new Error('bad base');
        return {
          request: async () => {
            sent.push(b.name);
            return ok;
          },
        };
      },
      '0.1.0',
      (l) => void logs.push(l),
    );
    await expect(hb.beat()).resolves.toBeUndefined();
    expect(sent).toEqual(['b']);
    expect(logs).toEqual(['a: heartbeat failed: NETWORK', 'b: heartbeat ok (version 0.1.0)']);
  });

  it('all bots beat at once (a tick waits at most one timeout), logged in config order', async () => {
    const started: string[] = [];
    const release = new Map<string, (r: ApiResult) => void>();
    const logs: string[] = [];
    const hb = createHeartbeat(
      [bot('a', K), bot('b', K2)],
      (b) => ({
        request: () =>
          new Promise<ApiResult>((resolve) => {
            started.push(b.name);
            release.set(b.name, resolve);
          }),
      }),
      '0.1.0',
      (l) => void logs.push(l),
    );
    const done = hb.beat();
    await Promise.resolve();
    await Promise.resolve();
    // Both requests are in flight before either answers.
    expect(started).toEqual(['a', 'b']);
    release.get('b')!(ok);
    release.get('a')!(refused(404, 'NOT_FOUND'));
    await done;
    expect(logs).toEqual([
      'a: heartbeat refused: 404 NOT_FOUND (the collab API may be older than this watcher, or the key is not a LOCAL bot)',
      'b: heartbeat ok (version 0.1.0)',
    ]);
  });

  it('no log line contains the bot key', async () => {
    const answers: Array<ApiResult | Error> = [
      ok,
      new Error(`request failed for ${K}`),
      refused(401, K),
      refused(404, 'NOT_FOUND'),
    ];
    const h = harness((_key, n) => answers[n - 1]!);
    const hb = createHeartbeat([bot(`bot`, K)], h.clientFor, '0.1.0', h.log);
    for (let i = 0; i < answers.length; i += 1) await hb.beat();
    expect(h.logs).toHaveLength(4);
    for (const l of h.logs) expect(l).not.toContain(K);
  });
});

describe('packageVersion', () => {
  it("is the package's own version", () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    expect(packageVersion()).toBe(pkg.version);
    expect(packageVersion()).toMatch(/^[0-9A-Za-z.+-]{1,32}$/);
  });
});
