import { describe, expect, it, vi } from 'vitest';
import { STABLE_MS, supervise } from '../../src/service/supervise.js';

/** Runs the loop over `runs` (how long each watcher lived), then aborts. */
async function drive(runs: number[]) {
  let now = 0;
  const waits: number[] = [];
  const stop = new AbortController();
  const alert = vi.fn();
  let i = 0;
  await supervise({
    startChild: async () => {
      now += runs[i]!;
      i += 1;
      if (i === runs.length) stop.abort();
      return 1;
    },
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
    now: () => now,
    log: vi.fn(),
    alert,
    signal: stop.signal,
  });
  return { waits, alert, starts: i };
}

describe('supervise', () => {
  it('restarts a watcher that ends, waiting 5 s and doubling up to 5 minutes', async () => {
    const { waits } = await drive(Array.from({ length: 9 }, () => 100));
    expect(waits).toEqual([5, 10, 20, 40, 80, 160, 300, 300].map((s) => s * 1000));
  });

  it('starts over at 5 s after a watcher that ran 10 minutes', async () => {
    const { waits } = await drive([100, 100, STABLE_MS, 100, 100]);
    expect(waits).toEqual([5, 10, 5, 5].map((s) => s * 1000));
  });

  it('alerts once at the fifth quick failure in a row', async () => {
    expect((await drive(Array.from({ length: 5 }, () => 100))).alert).not.toHaveBeenCalled();
    const { alert } = await drive(Array.from({ length: 9 }, () => 100));
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledWith('collab-watch 一直無法啟動，請看記錄檔');
  });

  it('does not restart or wait once stopped', async () => {
    const { starts, waits } = await drive([100]);
    expect(starts).toBe(1);
    expect(waits).toEqual([]);
  });

  it('treats a watcher that cannot start as a failure', async () => {
    const stop = new AbortController();
    const log = vi.fn();
    await supervise({
      startChild: async () => {
        throw new Error('spawn ENOENT');
      },
      sleep: async () => stop.abort(),
      now: () => 0,
      log,
      alert: vi.fn(),
      signal: stop.signal,
    });
    expect(log).toHaveBeenCalledWith('watcher could not start: spawn ENOENT');
  });
});
