// Watches the Claude CLI's own sign-in: a run fails when it has ended, so the person hears about it
// before that. Reads only `claude auth status` (local, no model call); its output holds the
// account's address, so it is never logged or shown.

import { basename, win32 } from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days left at which the notifications start. */
export const SIGN_IN_WARN_DAYS = 7;

const ENDED = 'Claude 的登入已失效，請重新登入，否則工單不會自動開工';

/** What to tell the person; `null` when all is well, `undefined` when the text says nothing usable. */
export function signInProblem(statusText: string, now: number): string | null | undefined {
  let v: unknown;
  try {
    v = JSON.parse(statusText);
  } catch {
    return undefined;
  }
  if (typeof v !== 'object' || v === null) return undefined;
  const { loggedIn, loginExpiresAt } = v as Record<string, unknown>;
  if (typeof loggedIn !== 'boolean') return undefined;
  if (!loggedIn) return ENDED;
  const ends = typeof loginExpiresAt === 'string' ? Date.parse(loginExpiresAt) : Number.NaN;
  if (Number.isNaN(ends)) return null;
  if (ends <= now) return ENDED;
  const days = Math.floor((ends - now) / DAY_MS);
  return days < SIGN_IN_WARN_DAYS
    ? `Claude 的登入 ${days} 天後到期，請重新登入，否則工單不會自動開工`
    : null;
}

/** The programs among `bots`' commands that are the Claude CLI, each once. */
export function claudePrograms(bots: ReadonlyArray<{ command: string[] }>): string[] {
  const programs = bots
    .map((b) => b.command[0] ?? '')
    .filter((p) => /^claude(\.exe)?$/i.test(p.includes('\\') ? win32.basename(p) : basename(p)));
  return [...new Set(programs)];
}

export type SignInDeps = {
  /** The output of `<program> auth status`. */
  readStatus(program: string): Promise<string>;
  now(): number;
  alert(text: string): void;
  log(line: string): void;
};

/** One check of every program: an alert when a problem starts, then once a day while it lasts. */
export function createSignInCheck(programs: string[], deps: SignInDeps): () => Promise<void> {
  const alertedAt = new Map<string, number>();
  return async () => {
    for (const program of programs) {
      try {
        const problem = signInProblem(await deps.readStatus(program), deps.now());
        if (problem === undefined) {
          deps.log('sign-in check: status not readable');
          continue;
        }
        if (problem === null) {
          alertedAt.delete(program);
          continue;
        }
        const last = alertedAt.get(program);
        if (last !== undefined && deps.now() - last < DAY_MS) continue;
        deps.log('sign-in check: Claude needs a new sign-in');
        deps.alert(problem);
        alertedAt.set(program, deps.now());
      } catch (err) {
        deps.log(`sign-in check failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
}
