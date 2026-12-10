// The watcher's heartbeat: at start and on every tick, each LOCAL bot tells the collab API that its
// watcher runs, and which version (spec §4.14, watcher 心跳). The request carries the bot's own key
// and `{ version }`, nothing else. It is a single attempt with a short timeout and never fails the
// tick; an outcome is logged only when it changes, so a steady state stays quiet.

import type { CollabClient } from '../client.js';
import { HEARTBEAT_PATH } from '../routes.js';
import { apiErrorCode } from '../shapes.js';
import type { WatchBot } from './config.js';

/** Per heartbeat request (one attempt, never retried). */
export const HEARTBEAT_TIMEOUT_MS = 10_000;

/** An error code as the server spells them (`NOT_FOUND`); anything else is logged as `UNKNOWN`. */
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

const HINT = ' (the collab API may be older than this watcher, or the key is not a LOCAL bot)';

export type Heartbeat = { beat(): Promise<void> };

export function createHeartbeat(
  bots: WatchBot[],
  clientFor: (bot: WatchBot) => Pick<CollabClient, 'request'>,
  version: string,
  log: (line: string) => void,
): Heartbeat {
  /** Each bot's last outcome: `'ok'`, `'<status> <code>'` or `'NETWORK'`. */
  const last = new Map<WatchBot, string>();

  async function outcomeOf(bot: WatchBot): Promise<string> {
    try {
      const r = await clientFor(bot).request('POST', HEARTBEAT_PATH, { version });
      if (r.ok) return 'ok';
      if (r.status === 0) return 'NETWORK';
      const code = apiErrorCode(r.body);
      return `${r.status} ${code !== null && CODE.test(code) ? code : 'UNKNOWN'}`;
    } catch {
      return 'NETWORK';
    }
  }

  function lineFor(name: string, outcome: string): string {
    if (outcome === 'ok') return `${name}: heartbeat ok (version ${version})`;
    if (outcome === 'NETWORK') return `${name}: heartbeat failed: NETWORK`;
    const status = outcome.slice(0, outcome.indexOf(' '));
    const hint = status === '403' || status === '404' ? HINT : '';
    return `${name}: heartbeat refused: ${outcome}${hint}`;
  }

  return {
    async beat() {
      // All bots at once, so a tick waits at most one timeout; logged in config order.
      const settled = await Promise.allSettled(bots.map(outcomeOf));
      for (const [i, bot] of bots.entries()) {
        const r = settled[i]!;
        const outcome = r.status === 'fulfilled' ? r.value : 'NETWORK';
        if (last.get(bot) === outcome) continue;
        last.set(bot, outcome);
        try {
          log(lineFor(bot.name, outcome));
        } catch {
          // A log that throws must not fail the tick either.
        }
      }
    },
  };
}
