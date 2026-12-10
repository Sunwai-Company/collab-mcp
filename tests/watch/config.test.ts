import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_API_BASE,
  WATCH_INTERVAL_SEC,
  WATCH_MAX_PARALLEL,
  WATCH_RUN_TIMEOUT_MIN,
} from '../../src/config.js';
import { loadWatchConfig } from '../../src/watch/config.js';
import { fakeKey } from '../helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'collab-watch-config-'));
/** An absolute path on every platform. */
const ROOT = dir;
let n = 0;
function file(content: unknown): string {
  n += 1;
  const p = join(dir, `watch-${n}.json`);
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
  return p;
}

const KEY_ENV = 'COLLAB_BOT_KEY_CODEX';

const bot = (extra: Record<string, unknown> = {}) => ({
  name: 'codex',
  keyEnv: KEY_ENV,
  command: ['codex', 'exec'],
  roots: [ROOT],
  ...extra,
});

/** The environment the default `bot()` reads its key from. */
const envWith = (key = fakeKey()): NodeJS.ProcessEnv => ({ [KEY_ENV]: key });

/** Runs `fn`, expects a throw and returns its message. */
function thrown(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected a throw');
}

describe('loadWatchConfig', () => {
  it('applies the config.ts defaults and reads the key from keyEnv', () => {
    const key = fakeKey('a');
    const cfg = loadWatchConfig(file({ bots: [bot()] }), envWith(key));
    expect(cfg).toEqual({
      apiBase: DEFAULT_API_BASE,
      intervalSec: WATCH_INTERVAL_SEC,
      maxParallel: WATCH_MAX_PARALLEL,
      timeoutMin: WATCH_RUN_TIMEOUT_MIN,
      bots: [
        {
          name: 'codex',
          key,
          keyEnv: KEY_ENV,
          command: ['codex', 'exec'],
          roots: [ROOT],
          allowCmdShim: false,
        },
      ],
    });
  });

  it('allowCmdShim: absent → false, true → true, a non-boolean is an error', () => {
    const env = envWith(fakeKey('s'));
    expect(loadWatchConfig(file({ bots: [bot()] }), env).bots[0]!.allowCmdShim).toBe(false);
    const on = loadWatchConfig(file({ bots: [bot({ allowCmdShim: true })] }), env);
    expect(on.bots[0]!.allowCmdShim).toBe(true);
    const off = loadWatchConfig(file({ bots: [bot({ allowCmdShim: false })] }), env);
    expect(off.bots[0]!.allowCmdShim).toBe(false);
    for (const v of ['yes', 1, null, 'true']) {
      expect(thrown(() => loadWatchConfig(file({ bots: [bot({ allowCmdShim: v })] }), env))).toBe(
        'watch config: bots[0].allowCmdShim must be a boolean',
      );
    }
  });

  it('no timeoutMin → 30 minutes', () => {
    expect(loadWatchConfig(file({ bots: [bot()] }), envWith()).timeoutMin).toBe(30);
  });

  it('reads the key from keyEnv and keeps explicit settings', () => {
    const key = fakeKey('b');
    const cfg = loadWatchConfig(
      file({
        apiBase: 'https://api.example.test',
        intervalSec: 10,
        maxParallel: 2,
        timeoutMin: 5,
        bots: [bot({ keyEnv: 'CODEX_KEY' })],
      }),
      { CODEX_KEY: key },
    );
    expect(cfg.apiBase).toBe('https://api.example.test');
    expect([cfg.intervalSec, cfg.maxParallel, cfg.timeoutMin]).toEqual([10, 2, 5]);
    expect(cfg.bots[0]!.key).toBe(key);
    expect(cfg.bots[0]!.keyEnv).toBe('CODEX_KEY');
  });

  it('a key field is refused, with or without keyEnv; the error points to keyEnv, never the value', () => {
    const key = fakeKey('c');
    for (const b of [bot({ key }), { ...bot({ key }), keyEnv: undefined }]) {
      const msg = thrown(() => loadWatchConfig(file({ bots: [b] }), envWith(key)));
      expect(msg).toContain('bots[0].key is not supported');
      expect(msg).toContain('keyEnv');
      expect(msg).not.toContain(key);
    }
  });

  it('a non-string key field is refused the same way', () => {
    const msg = thrown(() => loadWatchConfig(file({ bots: [bot({ key: 42 })] }), envWith()));
    expect(msg).toContain('bots[0].key is not supported');
    expect(msg).not.toContain('42');
  });

  it('no keyEnv is an error naming the field', () => {
    const { keyEnv: _drop, ...noEnv } = bot();
    expect(thrown(() => loadWatchConfig(file({ bots: [noEnv] }), envWith()))).toBe(
      'watch config: bots[0].keyEnv is required: the name of the environment variable that holds the bot key',
    );
  });

  it('keyEnv unset: an error naming the variable', () => {
    const msg = thrown(() => loadWatchConfig(file({ bots: [bot({ keyEnv: 'MY_BOT_KEY' })] }), {}));
    expect(msg).toContain('MY_BOT_KEY');
    expect(msg).toContain('bots[0].keyEnv');
  });

  it('invalid JSON: the error never echoes the file content', () => {
    const key = fakeKey('d');
    const msg = thrown(() => loadWatchConfig(file(`{"bots":[{"keyEnv":"${key}",}]`), {}));
    expect(msg).toContain('not valid JSON');
    expect(msg).not.toContain(key);
  });

  it('a missing file names the path', () => {
    const p = join(dir, 'nope.json');
    expect(thrown(() => loadWatchConfig(p, {}))).toContain(p);
  });

  it.each([
    [{ bots: [] }, 'bots'],
    [{ bots: [bot({ command: [] })] }, 'bots[0].command'],
    [{ bots: [bot({ command: ['x', 1] })] }, 'bots[0].command'],
    [{ bots: [bot({ roots: [] })] }, 'bots[0].roots'],
    [{ bots: [bot({ roots: ['repo'] })] }, 'bots[0].roots[0]'],
    [{ bots: [bot({ roots: [ROOT, './x'] })] }, 'bots[0].roots[1]'],
    [{ bots: [bot({ name: '' })] }, 'bots[0].name'],
    [{ bots: [bot({ keyEnv: '' })] }, 'bots[0].keyEnv'],
    [{ bots: [bot({ keyEnv: 'A-B' })] }, 'bots[0].keyEnv'],
    [{ intervalSec: 0, bots: [bot()] }, 'intervalSec'],
    [{ maxParallel: 1.5, bots: [bot()] }, 'maxParallel'],
    [{ timeoutMin: -1, bots: [bot()] }, 'timeoutMin'],
    [{ apiBase: 'ftp://x', bots: [bot()] }, 'apiBase'],
    [{ apiBase: 'http://api.example.test', bots: [bot()] }, 'apiBase'],
  ])('rejects %j naming %s', (content, field) => {
    const msg = thrown(() => loadWatchConfig(file(content), envWith()));
    expect(msg).toContain(field);
    expect(msg).not.toContain(fakeKey());
  });

  it('allows plain http only for localhost', () => {
    const cfg = loadWatchConfig(
      file({ apiBase: 'http://localhost:3000/', bots: [bot()] }),
      envWith(),
    );
    expect(cfg.apiBase).toBe('http://localhost:3000/');
  });

  it.each([
    [['claude', '-p', '%PATH%'], 'bots[0].command[2]'],
    [['claude', '--a=%x%y'], 'bots[0].command[1]'],
    [['%COMSPEC%'], 'bots[0].command[0]'],
  ])('win32: refuses the %…% pair in %j naming %s (cmd.exe would expand it)', (command, field) => {
    const msg = thrown(() =>
      loadWatchConfig(file({ bots: [bot({ command })] }), envWith(), 'win32'),
    );
    expect(msg).toContain(field);
    expect(msg).toContain('%…% pair');
  });

  it('elsewhere: %…% pairs are plain text and accepted', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const command = ['git', 'log', '--format=%H%n', '%PATH%'];
      const cfg = loadWatchConfig(file({ bots: [bot({ command })] }), envWith(), platform);
      expect(cfg.bots[0]!.command).toEqual(command);
    }
  });

  it('a single % (no pair) in an argument is fine, also on win32', () => {
    const cfg = loadWatchConfig(
      file({ bots: [bot({ command: ['claude', '--p=50%'] })] }),
      envWith(),
      'win32',
    );
    expect(cfg.bots[0]!.command).toEqual(['claude', '--p=50%']);
  });

  it('refuses an apiBase with a user name or password, without echoing it', () => {
    const secret = 'p'.repeat(12);
    for (const apiBase of [
      `https://user:${secret}@api.example.test`,
      `https://${secret}@api.example.test`,
      `https://:${secret}@api.example.test`,
      `http://user:${secret}@localhost:3000`,
    ]) {
      const msg = thrown(() => loadWatchConfig(file({ apiBase, bots: [bot()] }), envWith()));
      expect(msg).toBe('watch config: apiBase must not contain a user name or password');
      expect(msg).not.toContain(secret);
    }
  });
});
