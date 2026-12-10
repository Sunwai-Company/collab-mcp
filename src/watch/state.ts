// Inbox events already notified (decision 6): a notify-only item stays un-acked so the manual
// session still sees it, and this file keeps the watcher from notifying it again, also across
// restarts. Entries older than 30 days are dropped when the file is loaded.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { watchStatePath } from '../config.js';

export type NotifiedState = {
  has(eventId: string): boolean;
  /**
   * Records `eventId` as notified at `at` (epoch ms) and saves the file. It is remembered in memory
   * first, so a save that throws (a locked file) still keeps this process from repeating it.
   */
  add(eventId: string, at: number): void;
};

export const NOTIFIED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** Waits before each retry of a refused rename (Windows: an antivirus or indexer holding the file). */
const RENAME_RETRY_MS = [20, 50, 100] as const;
const RENAME_RETRY_CODES: ReadonlySet<unknown> = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** A blocking wait: the save is synchronous and only ever waits a few tens of milliseconds. */
const blockFor = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export type RenameOps = {
  rename(from: string, to: string): void;
  wait(ms: number): void;
};

/**
 * `rename(from, to)`, tried again after a short wait when Windows refuses it for a moment (EPERM,
 * EBUSY, EACCES), `RENAME_RETRY_MS.length` times at most; the last error, or any other one, throws.
 */
export function renameWithRetry(
  from: string,
  to: string,
  ops: RenameOps = { rename: renameSync, wait: blockFor },
): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      ops.rename(from, to);
      return;
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      const delay = RENAME_RETRY_MS[attempt];
      if (delay === undefined || !RENAME_RETRY_CODES.has(code)) throw err;
      ops.wait(delay);
    }
  }
}

function read(path: string): Map<string, number> {
  const out = new Map<string, number>();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return out; // missing or corrupt: start empty
  }
  const events = (raw as { events?: unknown } | null)?.events;
  if (typeof events !== 'object' || events === null) return out;
  for (const [id, at] of Object.entries(events)) {
    if (typeof at === 'number' && Number.isFinite(at)) out.set(id, at);
  }
  return out;
}

/** The state at `path` (default `~/.collab/watch-state.json`), pruned relative to `now`. */
export function loadNotifiedState(
  path: string = watchStatePath(),
  now = Date.now(),
): NotifiedState {
  const events = read(path);
  for (const [id, at] of events) if (now - at > NOTIFIED_KEEP_MS) events.delete(id);

  const save = () => {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ events: Object.fromEntries(events) }));
    renameWithRetry(tmp, path);
  };

  return {
    has: (eventId) => events.has(eventId),
    add: (eventId, at) => {
      events.set(eventId, at);
      save();
    },
  };
}
