import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { channelPath, claim, requestStop } from '../../src/service/single.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function path(): string {
  const dir = mkdtempSync(join(tmpdir(), 'single-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return process.platform === 'win32' ? channelPath(join(dir, 'watch.json')) : join(dir, 's');
}

describe('claim', () => {
  it('lets one service per config run, and the next one after it has let go', async () => {
    const p = path();
    const first = await claim(p, vi.fn());
    expect(first).not.toBeNull();
    expect(await claim(p, vi.fn())).toBeNull();
    await first!.release();
    const next = await claim(p, vi.fn());
    expect(next).not.toBeNull();
    await next!.release();
  });

  it('stops on a stop request only', async () => {
    const p = path();
    const stop = vi.fn();
    const held = await claim(p, stop);
    expect(await claim(p, vi.fn())).toBeNull();
    expect(stop).not.toHaveBeenCalled();
    expect(await requestStop(p)).toBe(true);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    await held!.release();
    expect(await requestStop(p)).toBe(false);
  });
});

describe('channelPath', () => {
  it('is the same for one config in any letter case, and differs between configs', () => {
    expect(channelPath('C:\\Users\\A\\w.json')).toBe(channelPath('c:\\users\\a\\W.JSON'));
    expect(channelPath('C:\\a.json')).not.toBe(channelPath('C:\\b.json'));
    expect(channelPath('C:\\a.json')).toMatch(/^\\\\\.\\pipe\\collab-watch-[0-9a-f]{16}$/);
  });
});
