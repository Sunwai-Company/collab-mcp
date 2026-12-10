import { describe, expect, it } from 'vitest';
import { redacting, serialTicker } from '../../src/watch/host.js';
import { fakeKey } from '../helpers.js';

describe('serialTicker', () => {
  it('a tick that rejects is logged, never rejected, and the next tick runs', async () => {
    const logs: string[] = [];
    let calls = 0;
    const tick = serialTicker(
      () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error('EPERM: rename')) : Promise.resolve();
      },
      (l) => void logs.push(l),
    );
    await expect(tick()).resolves.toBeUndefined();
    expect(logs).toEqual(['tick failed: EPERM: rename']);
    await tick();
    expect(calls).toBe(2);
  });

  it('ticks never overlap', async () => {
    let release!: () => void;
    let calls = 0;
    const tick = serialTicker(
      () => {
        calls += 1;
        return new Promise<void>((r) => (release = r));
      },
      () => {},
    );
    const first = tick();
    await tick(); // skipped: the first one is still running
    expect(calls).toBe(1);
    release();
    await first;
    void tick();
    expect(calls).toBe(2);
    release();
  });
});

describe('redacting', () => {
  it('replaces every bot key in a line', () => {
    const key = fakeKey('n');
    const lines: string[] = [];
    const log = redacting([key, ''], (l) => void lines.push(l));
    log(`failed with ${key} twice ${key}`);
    expect(lines).toEqual(['failed with [redacted] twice [redacted]']);
  });

  it("replaces an http(s) URL's query string, and keeps the rest of the URL", () => {
    const key = fakeKey('q');
    const lines: string[] = [];
    const log = redacting([key], (l) => void lines.push(l));
    log('GET https://h/p?token=1 with ' + key);
    log('a http://x.test/a/b?X-Amz-Signature=abc&b=2#f, then https://y.test/c?d=e');
    log('no query: https://z.test/p#frag and ftp://f.test/a?b=c');
    expect(lines).toEqual([
      'GET https://h/p?[redacted] with [redacted]',
      'a http://x.test/a/b?[redacted] then https://y.test/c?[redacted]',
      'no query: https://z.test/p#frag and ftp://f.test/a?b=c',
    ]);
  });
});
