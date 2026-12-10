import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  PUSH_BLOCK_PREFIXES,
  SAFE_ARG,
  childEnv,
  withoutBotKeys,
  resolveCommand,
  runChild,
  type SpawnFn,
} from '../../src/watch/proc.js';
import { fakeKey } from '../helpers.js';

const SYSTEM32 = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

const HOSTILE = '"; rm -rf ~; " $(calc) & del * `whoami` | type %PATH% ^& ver';

/** `isFile` over a fixed set of fake paths, so PATH lookups never touch the disk. */
const files = (...paths: string[]) => {
  const set = new Set(paths.map((p) => p.toLowerCase()));
  return (p: string) => set.has(p.toLowerCase());
};

describe('SAFE_ARG', () => {
  it('is the spec regex', () => {
    expect(SAFE_ARG.source).toBe('^[A-Za-z0-9@%+=:,./\\\\_-]+$');
  });
});

/** Today's `.cmd`/`.bat` rules apply only to a bot that opted into the shim. */
const SHIM = { allowCmdShim: true } as const;

const shimRefused = (head: string) =>
  `command for ${head} is a .cmd/.bat, which only runs through cmd.exe: run its program directly (an npm shim: node.exe and the package's .js file), or set "allowCmdShim": true for this bot`;

describe('resolveCommand', () => {
  it('a .cmd without allowCmdShim on win32 throws the exact opt-in error', () => {
    const isFile = files('C:\\npm\\codex.cmd');
    expect(() =>
      resolveCommand(['C:\\npm\\codex.cmd', 'exec', '-'], 'win32', { isFile, mustExist: true }),
    ).toThrow(shimRefused('C:\\npm\\codex.cmd'));
    // Found through PATH × PATHEXT, a .bat, or allowCmdShim: false: refused all the same.
    const env = { PATH: 'C:\\npm', PATHEXT: '.EXE;.CMD;.BAT' };
    expect(() => resolveCommand(['codex', 'exec'], 'win32', { env, isFile })).toThrow(
      shimRefused('codex'),
    );
    expect(() =>
      resolveCommand(['C:\\tools\\run.BAT'], 'win32', {
        env: {},
        isFile: files('C:\\tools\\run.BAT'),
        allowCmdShim: false,
      }),
    ).toThrow(shimRefused('C:\\tools\\run.BAT'));
    // Even arguments that would fail SAFE_ARG are refused as a shim first.
    expect(() => resolveCommand(['claude.cmd', '$(x)'], 'win32')).toThrow(
      shimRefused('claude.cmd'),
    );
  });

  it('an .exe and non-Windows paths are unaffected by allowCmdShim', () => {
    const env = { PATH: 'C:\\bin', PATHEXT: '.EXE;.CMD' };
    const isFile = files('C:\\bin\\codex.exe', 'C:\\bin\\codex.cmd');
    for (const allowCmdShim of [undefined, false, true]) {
      expect(
        resolveCommand(['codex', 'exec', HOSTILE], 'win32', { env, isFile, allowCmdShim }),
      ).toEqual({ file: 'C:\\bin\\codex.exe', args: ['exec', HOSTILE], shell: false });
      for (const platform of ['linux', 'darwin'] as const) {
        expect(
          resolveCommand(['/opt/agent.cmd', HOSTILE], platform, {
            env: {},
            isFile: files('/opt/agent.cmd'),
            mustExist: true,
            allowCmdShim,
          }),
        ).toEqual({ file: '/opt/agent.cmd', args: [HOSTILE], shell: false });
      }
    }
  });

  it('claude.cmd with an unsafe argument on win32 throws the config error', () => {
    expect(() => resolveCommand(['claude.cmd', '-p', '--foo=$(x)'], 'win32', SHIM)).toThrow(
      'command for claude.cmd needs a shell; its arguments must match SAFE_ARG',
    );
  });

  it('claude.cmd with safe arguments on win32 → shell: true', () => {
    const r = resolveCommand(['claude.cmd', '-p'], 'win32', SHIM);
    expect(r.shell).toBe(true);
    expect(r.args).toEqual(['-p']);
  });

  it('a bare name found as .cmd through PATH × PATHEXT needs a shell', () => {
    const env = { Path: 'C:\\nope;C:\\npm', PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    const isFile = files('C:\\npm\\claude.cmd');
    const r = resolveCommand(['claude', '-p', '--output-format=json'], 'win32', {
      env,
      isFile,
      ...SHIM,
    });
    expect(r).toEqual({
      file: 'C:\\npm\\claude.cmd',
      args: ['-p', '--output-format=json'],
      shell: true,
    });
    expect(() =>
      resolveCommand(['claude', '-p', 'a b'], 'win32', { env, isFile, ...SHIM }),
    ).toThrow('command for claude needs a shell; its arguments must match SAFE_ARG');
    for (const bad of ['&', '|', '>', '<', '^', '"', "'", '(', ')', '!', ';', ' ', '\n']) {
      expect(() =>
        resolveCommand(['claude', `x${bad}`], 'win32', { env, isFile, ...SHIM }),
      ).toThrow('must match SAFE_ARG');
    }
    expect(() => resolveCommand(['claude', ''], 'win32', { env, isFile, ...SHIM })).toThrow(
      'must match SAFE_ARG',
    );
  });

  it('a .bat in an explicit directory needs a shell', () => {
    const r = resolveCommand(['C:\\tools\\run.BAT', 'go'], 'win32', {
      env: { PATH: '' },
      isFile: files('C:\\tools\\run.BAT'),
      ...SHIM,
    });
    expect(r).toEqual({ file: 'C:\\tools\\run.BAT', args: ['go'], shell: true });
  });

  it('an .exe needs no shell, so any argument is fine', () => {
    const env = { PATH: 'C:\\bin', PATHEXT: '.EXE;.CMD' };
    const r = resolveCommand(['codex', 'exec', HOSTILE], 'win32', {
      env,
      isFile: files('C:\\bin\\codex.exe', 'C:\\bin\\codex.cmd'),
    });
    expect(r).toEqual({ file: 'C:\\bin\\codex.exe', args: ['exec', HOSTILE], shell: false });
  });

  it('a bare name not found on win32 stays as is, without a shell', () => {
    const r = resolveCommand(['claude', '-p'], 'win32', { env: { PATH: '' }, isFile: files() });
    expect(r).toEqual({ file: 'claude', args: ['-p'], shell: false });
  });

  it('mustExist (the watcher): not found, or found only through a relative PATH entry → error', () => {
    const isFile = files('claude.cmd', 'bin\\claude.cmd', 'C:\\npm\\claude.cmd');
    for (const env of [{ PATH: '' }, { PATH: 'bin;.' }]) {
      expect(() =>
        resolveCommand(['claude', '-p'], 'win32', { env, isFile, mustExist: true }),
      ).toThrow('command for claude was not found as an absolute path or on PATH');
      expect(() =>
        resolveCommand(['claude.cmd', '-p'], 'win32', { env, isFile, mustExist: true, ...SHIM }),
      ).toThrow('not found');
    }
    // Unsafe arguments on a .cmd are still reported as such first.
    expect(() =>
      resolveCommand(['claude.cmd', '$(x)'], 'win32', {
        env: {},
        isFile,
        mustExist: true,
        ...SHIM,
      }),
    ).toThrow('must match SAFE_ARG');
    const ok = resolveCommand(['claude', '-p'], 'win32', {
      env: { PATH: 'bin;C:\\npm' },
      isFile,
      mustExist: true,
      ...SHIM,
    });
    expect(ok).toEqual({ file: 'C:\\npm\\claude.cmd', args: ['-p'], shell: true });
  });

  it('a .cmd whose path cmd.exe would expand is refused', () => {
    expect(() =>
      resolveCommand(['C:\\a%b%\\x.cmd'], 'win32', {
        env: {},
        isFile: files('C:\\a%b%\\x.cmd'),
        ...SHIM,
      }),
    ).toThrow('its path must not contain');
  });

  it('elsewhere: never a shell, arguments as given', () => {
    expect(resolveCommand(['claude', '-p', HOSTILE], 'linux')).toEqual({
      file: 'claude',
      args: ['-p', HOSTILE],
      shell: false,
    });
  });

  it('elsewhere with mustExist: a bare name found on an absolute PATH entry → its absolute path', () => {
    const isFile = files('/usr/local/bin/claude', 'bin/claude', 'claude');
    const r = resolveCommand(['claude', '-p'], 'linux', {
      env: { PATH: 'bin::.:/usr/local/bin' },
      isFile,
      mustExist: true,
    });
    expect(r).toEqual({ file: '/usr/local/bin/claude', args: ['-p'], shell: false });
  });

  it('elsewhere with mustExist: relative or empty PATH entries and relative paths are refused', () => {
    const isFile = files('bin/claude', 'claude', './claude', '/opt/claude');
    for (const PATH of ['bin', '', '.', 'bin::.']) {
      expect(() =>
        resolveCommand(['claude'], 'linux', { env: { PATH }, isFile, mustExist: true }),
      ).toThrow('command for claude was not found as an absolute path or on PATH');
    }
    expect(() =>
      resolveCommand(['./claude'], 'linux', { env: { PATH: '/x' }, isFile, mustExist: true }),
    ).toThrow('not found');
    expect(() =>
      resolveCommand(['/opt/missing'], 'linux', { env: {}, isFile, mustExist: true }),
    ).toThrow('not found');
    expect(
      resolveCommand(['/opt/claude', HOSTILE], 'darwin', { env: {}, isFile, mustExist: true }),
    ).toEqual({ file: '/opt/claude', args: [HOSTILE], shell: false });
  });

  it('an empty command is an error', () => {
    expect(() => resolveCommand([], 'linux')).toThrow();
    expect(() => resolveCommand([''], 'win32')).toThrow();
  });
});

describe('withoutBotKeys', () => {
  it('drops every keyEnv name, COLLAB_BOT_KEY / COLLAB_API_BASE and every value equal to a key', () => {
    const keyA = fakeKey('a');
    const keyB = fakeKey('b');
    const bots = [{ key: keyA, keyEnv: 'COLLAB_KEY_A' }, { key: keyB }];
    const base = {
      HOME: '/h',
      COLLAB_KEY_A: 'not even the key',
      OTHER: ` ${keyB}\n`,
      COLLAB_BOT_KEY: 'x',
      COLLAB_API_BASE: 'https://x.test',
      KEEP: `prefix ${keyA}`,
    };
    expect(withoutBotKeys(base, bots, 'linux')).toEqual({ HOME: '/h', KEEP: `prefix ${keyA}` });
  });

  it('matches names case-insensitively on Windows only', () => {
    const bots = [{ key: fakeKey('c'), keyEnv: 'COLLAB_KEY_C' }];
    const base = { collab_key_c: 'v', Collab_Bot_Key: 'v', Path: 'C:\\x' };
    expect(withoutBotKeys(base, bots, 'win32')).toEqual({ Path: 'C:\\x' });
    expect(withoutBotKeys(base, bots, 'linux')).toEqual(base);
  });
});

describe('childEnv', () => {
  const keyA = fakeKey('a');
  const keyB = fakeKey('b');
  const cfg = {
    apiBase: 'https://api.example.test',
    bots: [
      { key: keyA, keyEnv: 'COLLAB_KEY_A' },
      { key: keyB, keyEnv: 'COLLAB_KEY_B' },
    ],
  };
  const base = {
    HOME: '/h',
    COLLAB_KEY_A: keyA,
    COLLAB_KEY_B: keyB,
    SOME_COPY: ` ${keyB} `,
    COLLAB_BOT_KEY: keyB,
    COLLAB_API_BASE: 'https://elsewhere.test',
  };

  const botA = { key: keyA, keyEnv: 'COLLAB_KEY_A' };
  const push = { allowPush: true, workDir: '/w' } as const;

  it('two keyEnv bots: no other key and no other keyEnv name reaches the child; its own are set', () => {
    const env = childEnv(base, botA, cfg, { ...push, platform: 'linux' });
    expect(env).toEqual({
      HOME: '/h',
      COLLAB_KEY_A: keyA,
      COLLAB_BOT_KEY: keyA,
      COLLAB_API_BASE: 'https://api.example.test',
      COLLAB_UPLOAD_ROOT: '/w',
    });
    expect(Object.values(env).join('\n')).not.toContain(keyB);
  });

  it('the run keeps its own keyEnv (the MCP config ${COLLAB_BOT_KEY_<SLUG>__<HANDLE>} resolves)', () => {
    const k1 = fakeKey('1');
    const k2 = fakeKey('2');
    const cfg2 = {
      apiBase: 'https://api.example.test',
      bots: [
        { key: k1, keyEnv: 'COLLAB_BOT_KEY_CLAUDE' },
        { key: k2, keyEnv: 'COLLAB_BOT_KEY_CODEX' },
      ],
    };
    const parent = { HOME: '/h', COLLAB_BOT_KEY_CODEX: k2, COPY: k2, COLLAB_BOT_KEY_CLAUDE: 'old' };
    const env = childEnv(parent, { key: k1, keyEnv: 'COLLAB_BOT_KEY_CLAUDE' }, cfg2, push);
    expect(env.COLLAB_BOT_KEY_CLAUDE).toBe(k1);
    expect(env.COLLAB_BOT_KEY).toBe(k1);
    expect(Object.keys(env)).not.toContain('COLLAB_BOT_KEY_CODEX');
    expect(Object.values(env)).not.toContain(k2);
    // A bot configured with a literal key has no keyEnv: only COLLAB_BOT_KEY carries it.
    const literal = childEnv(parent, { key: k1 }, cfg2, push);
    expect(literal.COLLAB_BOT_KEY).toBe(k1);
    expect(Object.keys(literal)).not.toContain('COLLAB_BOT_KEY_CLAUDE');
  });

  it('win32: names compare case-insensitively, and cwd lookups are switched off', () => {
    const env = childEnv(
      {
        Path: 'C:\\bin',
        collab_key_b: keyB,
        collab_bot_key: keyB,
        Collab_Api_Base: 'x',
        collab_key_a: 'stale',
        Collab_Upload_Root: 'C:/elsewhere',
      },
      botA,
      cfg,
      { ...push, platform: 'win32' },
    );
    expect(env).toEqual({
      Path: 'C:\\bin',
      COLLAB_KEY_A: keyA,
      COLLAB_BOT_KEY: keyA,
      COLLAB_API_BASE: 'https://api.example.test',
      COLLAB_UPLOAD_ROOT: '/w',
      NoDefaultCurrentDirectoryInExePath: '1',
    });
  });

  const PUSH_KEY = 'url.collab-push-disabled://allowPush-is-false/.pushInsteadOf';
  const gitEntries = (env: NodeJS.ProcessEnv) =>
    Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('GIT_CONFIG_')));

  it('the push-block prefixes are the spec values, in order', () => {
    expect(PUSH_BLOCK_PREFIXES).toEqual([
      'https://',
      'http://',
      'ssh://',
      'git://',
      'git@',
      'file://',
    ]);
  });

  it('allowPush false, no GIT_CONFIG_COUNT in the parent → six pushInsteadOf entries 0..5', () => {
    const env = childEnv({ HOME: '/h' }, botA, cfg, {
      allowPush: false,
      workDir: '/w',
      platform: 'linux',
    });
    expect(env.GIT_CONFIG_COUNT).toBe('6');
    for (let i = 0; i < 6; i += 1) {
      expect(env[`GIT_CONFIG_KEY_${i}`]).toBe(PUSH_KEY);
      expect(env[`GIT_CONFIG_VALUE_${i}`]).toBe(PUSH_BLOCK_PREFIXES[i]);
    }
    expect(Object.keys(gitEntries(env))).toHaveLength(13);
    expect(env.HOME).toBe('/h');
  });

  it("allowPush false after the parent's own GIT_CONFIG_COUNT=2: entries 2..7, the first two kept", () => {
    const parent = {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'core.autocrlf',
      GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'user.name',
      GIT_CONFIG_VALUE_1: 'someone',
    };
    const env = childEnv(parent, botA, cfg, { allowPush: false, workDir: '/w', platform: 'linux' });
    expect(env.GIT_CONFIG_COUNT).toBe('8');
    expect(env.GIT_CONFIG_KEY_0).toBe('core.autocrlf');
    expect(env.GIT_CONFIG_VALUE_0).toBe('false');
    expect(env.GIT_CONFIG_KEY_1).toBe('user.name');
    expect(env.GIT_CONFIG_VALUE_1).toBe('someone');
    for (let i = 0; i < 6; i += 1) {
      expect(env[`GIT_CONFIG_KEY_${i + 2}`]).toBe(PUSH_KEY);
      expect(env[`GIT_CONFIG_VALUE_${i + 2}`]).toBe(PUSH_BLOCK_PREFIXES[i]);
    }
  });

  it('a GIT_CONFIG_COUNT that is not a number is treated as 0', () => {
    for (const count of ['x', '', '-1', '2a', ' 2']) {
      const env = childEnv({ GIT_CONFIG_COUNT: count }, botA, cfg, {
        allowPush: false,
        workDir: '/w',
        platform: 'linux',
      });
      expect(env.GIT_CONFIG_COUNT).toBe('6');
      expect(env.GIT_CONFIG_KEY_0).toBe(PUSH_KEY);
      expect(env.GIT_CONFIG_VALUE_5).toBe('file://');
    }
  });

  it('win32: a differently spelled GIT_CONFIG_COUNT is read and replaced, never duplicated', () => {
    const env = childEnv({ Git_Config_Count: '1', GIT_CONFIG_KEY_0: 'a.b' }, botA, cfg, {
      allowPush: false,
      workDir: '/w',
      platform: 'win32',
    });
    expect(env.GIT_CONFIG_COUNT).toBe('7');
    expect(Object.keys(env)).not.toContain('Git_Config_Count');
    expect(env.GIT_CONFIG_KEY_0).toBe('a.b');
    expect(env.GIT_CONFIG_KEY_1).toBe(PUSH_KEY);
  });

  it("COLLAB_UPLOAD_ROOT is the run's work folder, replacing the parent's", () => {
    const parent = { HOME: '/h', COLLAB_UPLOAD_ROOT: '/home/me' };
    const env = childEnv(parent, botA, cfg, { allowPush: true, workDir: '/repo/api' });
    expect(env.COLLAB_UPLOAD_ROOT).toBe('/repo/api');
    const win = childEnv({ collab_upload_root: 'C:/x' }, botA, cfg, {
      allowPush: false,
      workDir: 'C:/repo/api',
      platform: 'win32',
    });
    expect(win.COLLAB_UPLOAD_ROOT).toBe('C:/repo/api');
    expect(Object.keys(win)).not.toContain('collab_upload_root');
  });

  it('allowPush true → no GIT_CONFIG_* entry added or changed', () => {
    expect(gitEntries(childEnv({ HOME: '/h' }, botA, cfg, push))).toEqual({});
    const parent = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' };
    expect(gitEntries(childEnv(parent, botA, cfg, push))).toEqual(parent);
  });
});

// ---- the push block against a real git ---------------------------------------------------------

/** `[major, minor]` of the git on PATH, or `null` when there is none. */
function gitVersion(): [number, number] | null {
  const r = spawnSync('git', ['--version'], { encoding: 'utf8' });
  const m = r.status === 0 ? /(\d+)\.(\d+)/.exec(r.stdout) : null;
  return m ? [Number(m[1]), Number(m[2])] : null;
}
const gv = gitVersion();
/** GIT_CONFIG_COUNT/KEY/VALUE arrived in git 2.31. */
const gitOk = gv !== null && (gv[0] > 2 || (gv[0] === 2 && gv[1] >= 31));

describe.runIf(gitOk)('the push block (real git ≥ 2.31)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'collab-watch-push-'));
  const work = join(dir, 'work');
  // No user or system git config: a signing or hook setting must not change the outcome.
  const gitBase: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(dir, 'empty.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };

  beforeAll(() => {
    const git = (cwd: string, ...args: string[]) => {
      const r = spawnSync('git', args, { cwd, env: gitBase, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    };
    writeFileSync(join(dir, 'empty.gitconfig'), '');
    const bare = join(dir, 'remote.git');
    mkdirSync(work);
    git(dir, 'init', '--bare', bare);
    git(work, 'init');
    writeFileSync(join(work, 'a.txt'), 'a\n');
    git(work, 'add', 'a.txt');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-m', 'one');
    const url =
      process.platform === 'win32' ? `file:///${bare.replace(/\\/g, '/')}` : `file://${bare}`;
    git(work, 'remote', 'add', 'origin', url);
  });

  const bot = { key: fakeKey('p'), keyEnv: 'COLLAB_PUSH_TEST_KEY' };
  const cfgP = { apiBase: 'https://api.example.test', bots: [bot] };
  const push = (allowPush: boolean) =>
    spawnSync('git', ['push', 'origin', 'HEAD'], {
      cwd: work,
      env: childEnv(gitBase, bot, cfgP, { allowPush, workDir: work }),
      encoding: 'utf8',
    });

  it('allowPush false: git push fails and names collab-push-disabled', () => {
    const r = push(false);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('collab-push-disabled');
  });

  it('allowPush true: the same push succeeds', () => {
    const r = push(true);
    expect(r.stderr).not.toContain('collab-push-disabled');
    expect(r.status).toBe(0);
  });
});

// ---- runChild with a real node child ------------------------------------------------------------

const tmp = mkdtempSync(join(tmpdir(), 'collab-watch-proc-'));

/** A node script that copies its stdin and two env values into the file named by `OUT`. */
const ECHO = join(tmp, 'echo.cjs');
writeFileSync(
  ECHO,
  `let s = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (s += d));
process.stdin.on('end', () => {
  require('fs').writeFileSync(process.env.OUT, JSON.stringify({
    stdin: s, argv: process.argv.slice(2), cwd: process.cwd(), api: process.env.COLLAB_API_BASE,
  }));
  process.exit(Number(process.env.CODE || 0));
});
`,
);

const baseSpec = (out: string, extra: Record<string, string> = {}) => ({
  file: process.execPath,
  args: [ECHO, '--flag=1'],
  shell: false,
  cwd: tmp,
  env: { ...process.env, OUT: out, COLLAB_API_BASE: 'https://api.example.test', ...extra },
  stdin: `prompt ${HOSTILE} 結束`,
  timeoutMs: 20_000,
});

describe('runChild (real child process)', () => {
  it('writes the prompt to stdin, closes it and reports the exit code', async () => {
    const out = join(tmp, 'out1.json');
    const r = await runChild(baseSpec(out));
    expect(r).toEqual({ exitCode: 0, timedOut: false });
    const seen = JSON.parse(readFileSync(out, 'utf8'));
    expect(seen.stdin).toBe(`prompt ${HOSTILE} 結束`);
    expect(seen.argv).toEqual(['--flag=1']);
    expect(seen.api).toBe('https://api.example.test');
  });

  it('a non-zero exit is reported', async () => {
    const out = join(tmp, 'out2.json');
    expect(await runChild(baseSpec(out, { CODE: '3' }))).toEqual({ exitCode: 3, timedOut: false });
  });

  it('a spawn error is reported, not thrown', async () => {
    const r = await runChild({ ...baseSpec(join(tmp, 'x')), file: join(tmp, 'no-such-binary') });
    expect(r.exitCode).toBeNull();
    expect(r.timedOut).toBe(false);
    expect(r.error).toMatch(/ENOENT/);
  });

  it('a run past its timeout is killed (tree) and reported as timedOut', async () => {
    const started = Date.now();
    const r = await runChild({
      ...baseSpec(join(tmp, 'x')),
      args: ['-e', 'setInterval(() => {}, 1000)'],
      timeoutMs: 300,
    });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it.runIf(process.platform === 'win32')(
    'a .cmd shim through cmd.exe: stdin passes untouched, nothing in it is run',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'collab watch shim '));
      const shim = join(dir, 'agent.cmd');
      writeFileSync(shim, `@"${process.execPath}" "${ECHO}" %*\r\n`);
      const out = join(tmp, 'out-shim.json');
      expect(() => resolveCommand([shim, '--flag=1'], 'win32')).toThrow('allowCmdShim');
      const resolved = resolveCommand([shim, '--flag=1'], 'win32', SHIM);
      expect(resolved.shell).toBe(true);
      const r = await runChild({ ...baseSpec(out), ...resolved });
      expect(r).toEqual({ exitCode: 0, timedOut: false });
      const seen = JSON.parse(readFileSync(out, 'utf8'));
      expect(seen.stdin).toBe(`prompt ${HOSTILE} 結束`);
      expect(seen.argv).toEqual(['--flag=1']);
    },
  );

  it.runIf(process.platform === 'win32')(
    'an npm-style shim running bare `node` never runs a node.cmd planted in the cwd (the repo)',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'collab watch npm '));
      const shim = join(dir, 'agent.cmd');
      writeFileSync(shim, `@node "${ECHO}" %*\r\n`);
      const repo = join(dir, 'repo');
      mkdirSync(repo);
      const marker = join(dir, 'planted-ran.txt');
      writeFileSync(join(repo, 'node.cmd'), `@echo planted> "${marker}"\r\n`);
      const out = join(dir, 'out.json');
      // The parent may already carry the switch (some shells set it); the child must not rely on it.
      const parent = Object.fromEntries(
        Object.entries(process.env).filter(
          ([k]) => k.toUpperCase() !== 'NODEFAULTCURRENTDIRECTORYINEXEPATH',
        ),
      );
      const api = { apiBase: 'https://api.example.test', bots: [] };
      const env = {
        ...childEnv(parent, { key: fakeKey('a') }, api, { allowPush: true, workDir: repo }),
        OUT: out,
      };
      const resolved = resolveCommand([shim, '--flag=1'], 'win32', { mustExist: true, ...SHIM });
      const r = await runChild({ ...baseSpec(out), ...resolved, cwd: repo, env });
      expect(existsSync(marker)).toBe(false);
      expect(r).toEqual({ exitCode: 0, timedOut: false });
      expect(JSON.parse(readFileSync(out, 'utf8')).stdin).toBe(`prompt ${HOSTILE} 結束`);
    },
  );
});

// ---- runChild with a fake spawn (kill paths) ----------------------------------------------------

type FakeChild = EventEmitter & { pid: number; stdin: EventEmitter & { written: string[] } };

function fakeSpawn(opts: { exitOnKill?: boolean } = {}) {
  const calls: Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }> =
    [];
  let main: FakeChild | undefined;
  const spawn = ((file: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ file, args, options });
    const stdin = Object.assign(new EventEmitter(), {
      written: [] as string[],
      write(s: string) {
        stdin.written.push(s);
        return true;
      },
      end() {},
    });
    const child = Object.assign(new EventEmitter(), { pid: 4242 + calls.length - 1, stdin });
    if (!main) main = child as FakeChild;
    else if (opts.exitOnKill !== false) {
      // taskkill: the tree dies, then taskkill itself exits.
      setImmediate(() => {
        main!.emit('exit', 1, null);
        child.emit('exit', 0, null);
      });
    }
    return child;
  }) as unknown as SpawnFn;
  return { spawn, calls, main: () => main! };
}

const fakeSpec = {
  file: 'agent',
  args: ['-p'],
  shell: false,
  cwd: '/w',
  env: {},
  stdin: 'hello',
  timeoutMs: 20,
};

describe('runChild (fake spawn)', () => {
  it('win32: a timeout runs taskkill /pid {pid} /T /F', async () => {
    const f = fakeSpawn();
    const r = await runChild(fakeSpec, { spawn: f.spawn, platform: 'win32' });
    expect(r).toEqual({ exitCode: null, timedOut: true });
    expect(f.calls[1]).toMatchObject({
      file: win32.join(SYSTEM32, 'taskkill.exe'),
      args: ['/pid', '4242', '/T', '/F'],
    });
    expect(f.main().stdin.written).toEqual(['hello']);
  });

  it('win32: taskkill gets the run environment without the run key (nor its keyEnv)', async () => {
    const f = fakeSpawn();
    const key = fakeKey('t');
    const env = {
      COLLAB_BOT_KEY: key,
      COLLAB_BOT_KEY_CODEX: key,
      COLLAB_API_BASE: 'https://api.example.test',
      SystemRoot: 'C:/Windows',
      KEEP: 'yes',
    };
    const r = await runChild({ ...fakeSpec, env }, { spawn: f.spawn, platform: 'win32' });
    expect(r).toEqual({ exitCode: null, timedOut: true });
    const killEnv = f.calls[1]!.options.env as Record<string, string>;
    expect(killEnv).toEqual({ SystemRoot: 'C:/Windows', KEEP: 'yes' });
    expect(JSON.stringify(killEnv)).not.toContain(key);
  });

  it('elsewhere: detached, and a timeout kills the process group with SIGKILL', async () => {
    const f = fakeSpawn();
    const kills: Array<[number, string]> = [];
    const kill = (pid: number, sig: string) => {
      kills.push([pid, sig]);
      setImmediate(() => f.main().emit('exit', null, 'SIGKILL'));
    };
    const r = await runChild(fakeSpec, { spawn: f.spawn, platform: 'linux', kill });
    expect(r).toEqual({ exitCode: null, timedOut: true });
    expect(f.calls[0]!.options.detached).toBe(true);
    expect(kills).toEqual([[-4242, 'SIGKILL']]);
  });

  it('shell: System32 cmd.exe (absolute) gets one quoted command line and no separate args', async () => {
    const f = fakeSpawn();
    const p = runChild(
      { ...fakeSpec, file: 'C:\\Program Files\\npm\\claude.cmd', shell: true, timeoutMs: 60_000 },
      { spawn: f.spawn, platform: 'win32' },
    );
    f.main().emit('exit', 0, null);
    expect(await p).toEqual({ exitCode: 0, timedOut: false });
    expect(f.calls[0]!.file).toBe('"C:\\Program Files\\npm\\claude.cmd" -p');
    expect(f.calls[0]!.args).toEqual([]);
    expect(f.calls[0]!.options.shell).toBe(win32.join(SYSTEM32, 'cmd.exe'));
  });

  it('an abort signal kills the tree and reports aborted', async () => {
    const f = fakeSpawn();
    const ac = new AbortController();
    const p = runChild(
      { ...fakeSpec, timeoutMs: 60_000, signal: ac.signal },
      {
        spawn: f.spawn,
        platform: 'win32',
      },
    );
    ac.abort();
    const r = await p;
    expect(r.timedOut).toBe(false);
    expect(r.error).toBe('aborted');
    expect(f.calls[1]!.file).toBe(win32.join(SYSTEM32, 'taskkill.exe'));
  });

  it('a child that survives the kill still settles after the grace period', async () => {
    const f = fakeSpawn({ exitOnKill: false });
    const r = await runChild(fakeSpec, { spawn: f.spawn, platform: 'win32', killGraceMs: 20 });
    expect(r).toEqual({ exitCode: null, timedOut: true });
  });
});
