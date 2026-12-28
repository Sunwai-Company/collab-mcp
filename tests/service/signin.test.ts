import { describe, expect, it, vi } from 'vitest';
import { claudePrograms, createSignInCheck, signInProblem } from '../../src/service/signin.js';

const NOW = Date.parse('2026-12-29T00:00:00.000Z');
const status = (o: object) => JSON.stringify(o);

describe('signInProblem', () => {
  it('is null while signed in with more than 7 days left, or with no expiry given', () => {
    expect(
      signInProblem(status({ loggedIn: true, loginExpiresAt: '2027-01-13T19:39:57.798Z' }), NOW),
    ).toBeNull();
    expect(signInProblem(status({ loggedIn: true }), NOW)).toBeNull();
  });

  it('names the days left inside 7 days, and an expiry already past', () => {
    expect(
      signInProblem(status({ loggedIn: true, loginExpiresAt: '2027-01-01T12:00:00.000Z' }), NOW),
    ).toBe('Claude 的登入 3 天後到期，請重新登入，否則工單不會自動開工');
    expect(
      signInProblem(status({ loggedIn: true, loginExpiresAt: '2026-12-28T00:00:00.000Z' }), NOW),
    ).toBe('Claude 的登入已失效，請重新登入，否則工單不會自動開工');
  });

  it('reports a signed-out CLI', () => {
    expect(signInProblem(status({ loggedIn: false }), NOW)).toBe(
      'Claude 的登入已失效，請重新登入，否則工單不會自動開工',
    );
  });

  it('is undefined (unknown, no alert) for output that is not the expected JSON', () => {
    for (const t of ['', 'Not JSON', '[]', '{}', status({ loggedIn: 'yes' })]) {
      expect(signInProblem(t, NOW)).toBeUndefined();
    }
  });
});

describe('claudePrograms', () => {
  it('lists each Claude program once and leaves other agents out', () => {
    const c = (command: string[]) => ({ command });
    expect(
      claudePrograms([
        c(['C:\\Users\\a\\.local\\bin\\claude.exe', '-p']),
        c(['C:\\Users\\a\\.local\\bin\\claude.exe', '-p', '--x']),
        c(['/usr/local/bin/claude', '-p']),
        c(['C:\\Program Files\\nodejs\\node.exe', 'codex.js']),
        c(['/opt/not-claude', '-p']),
      ]),
    ).toEqual(['C:\\Users\\a\\.local\\bin\\claude.exe', '/usr/local/bin/claude']);
  });
});

describe('createSignInCheck', () => {
  it('alerts at most once a day per problem, and logs an unreadable status without an alert', async () => {
    let now = NOW;
    let out = status({ loggedIn: false });
    const alert = vi.fn();
    const log = vi.fn();
    const check = createSignInCheck(['claude'], {
      readStatus: async () => out,
      now: () => now,
      alert,
      log,
    });
    await check();
    await check();
    expect(alert).toHaveBeenCalledTimes(1);
    now += 24 * 60 * 60 * 1000;
    await check();
    expect(alert).toHaveBeenCalledTimes(2);
    out = 'garbage';
    now += 24 * 60 * 60 * 1000;
    await check();
    expect(alert).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith('sign-in check: status not readable');
  });

  it('alerts again when the sign-in breaks after it was good', async () => {
    let out = status({ loggedIn: false });
    const alert = vi.fn();
    const check = createSignInCheck(['claude'], {
      readStatus: async () => out,
      now: () => NOW,
      alert,
      log: vi.fn(),
    });
    await check();
    out = status({ loggedIn: true });
    await check();
    out = status({ loggedIn: false });
    await check();
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it('never throws when the program cannot run', async () => {
    const log = vi.fn();
    await createSignInCheck(['claude'], {
      readStatus: async () => {
        throw new Error('ENOENT');
      },
      now: () => NOW,
      alert: vi.fn(),
      log,
    })();
    expect(log).toHaveBeenCalledWith('sign-in check failed: ENOENT');
  });
});
