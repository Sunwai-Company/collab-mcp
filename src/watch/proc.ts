// Starting and stopping a local agent run. The command line is the static config only; the prompt
// (which carries ticket text) goes to the child's stdin and nowhere else (decision 5). No run goes
// through a shell, with one exception the user opts into per bot: on Windows a `.cmd`/`.bat` (an
// npm shim) can only start through cmd.exe, which would interpret `& | > ^ "` and friends, so it is
// refused unless the bot sets `allowCmdShim`, and even then only when every config argument
// matches `SAFE_ARG`. The child gets the parent's environment without any other bot's key, plus
// its own key, `COLLAB_API_BASE` and `COLLAB_UPLOAD_ROOT` (see `childEnv`), and, unless the
// project's RunPolicy allows push, a best-effort push guard (ordinary remote URLs only; not a
// sandbox). A run past its timeout, or still running at Ctrl+C, is killed with its process tree;
// on Windows by `taskkill.exe`, which gets no bot key.

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { statSync } from 'node:fs';
import { posix, win32 } from 'node:path';

/** Arguments cmd.exe passes through unchanged (spec value, verbatim). */
export const SAFE_ARG = /^[A-Za-z0-9@%+=:,./\\_-]+$/;

export type ResolvedCommand = { file: string; args: string[]; shell: boolean };

export type ResolveOptions = {
  env?: NodeJS.ProcessEnv;
  /** `true` for an existing regular file; the disk when absent. */
  isFile?: (path: string) => boolean;
  /**
   * Refuse a program that is not an absolute path or found on an absolute PATH entry (relative and
   * empty entries are ignored). The watcher sets it: a name left to cmd.exe, CreateProcess or a
   * relative PATH entry is looked up in the child's cwd, which is the ticket's repo, where anyone
   * with commit access could plant a `claude.cmd`.
   */
  mustExist?: boolean;
  /**
   * The bot's `allowCmdShim`: a `.cmd`/`.bat` resolution (Windows) runs through cmd.exe only with
   * it; without it, it is a config error.
   */
  allowCmdShim?: boolean;
};

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

function diskIsFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** `env[name]`, case-insensitively (Windows spells it `Path`). */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** What CreateProcess / cmd.exe would run for `name`: PATH × PATHEXT, or `null` when not found. */
function findOnWindows(
  name: string,
  env: NodeJS.ProcessEnv,
  isFile: (p: string) => boolean,
): string | null {
  const exts = (envValue(env, 'PATHEXT') || DEFAULT_PATHEXT)
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.startsWith('.'));
  const ext = win32.extname(name).toLowerCase();
  const names = exts.includes(ext) ? [name] : exts.map((e) => name + e);
  const dirs = /[\\/]/.test(name)
    ? ['']
    : (envValue(env, 'PATH') ?? '')
        .split(';')
        .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
        .filter((d) => win32.isAbsolute(d)); // a relative entry would follow the cwd
  for (const dir of dirs) {
    for (const n of names) {
      const candidate = dir === '' ? n : win32.join(dir, n);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/** An absolute `name`, or a bare one found on an absolute PATH entry; `null` otherwise. */
export function findOnPosix(
  name: string,
  env: NodeJS.ProcessEnv,
  isFile: (p: string) => boolean = diskIsFile,
): string | null {
  if (name.includes('/')) return posix.isAbsolute(name) && isFile(name) ? name : null;
  const dirs = (env.PATH ?? '').split(':').filter((d) => posix.isAbsolute(d));
  for (const dir of dirs) {
    const candidate = posix.join(dir, name);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/**
 * The program to spawn for a config `command`. Elsewhere than Windows: as given, never a shell.
 * On Windows a `.cmd`/`.bat` resolution needs `shell: true`, which is allowed only with
 * `allowCmdShim`, and then only when every argument matches `SAFE_ARG` (and the path has nothing
 * cmd.exe would expand). Anything else is a config error, meant to be raised at startup.
 */
export function resolveCommand(
  command: string[],
  platform: NodeJS.Platform = process.platform,
  opts: ResolveOptions = {},
): ResolvedCommand {
  const [head, ...args] = command;
  if (!head) throw new Error('command must name a program');
  const env = opts.env ?? process.env;
  const isFile = opts.isFile ?? diskIsFile;
  if (platform !== 'win32') {
    if (!opts.mustExist) return { file: head, args, shell: false };
    const file = findOnPosix(head, env, isFile);
    if (file === null) {
      throw new Error(`command for ${head} was not found as an absolute path or on PATH`);
    }
    return { file, args, shell: false };
  }
  const found = findOnWindows(head, env, isFile);
  const file = found ?? head;
  const ext = win32.extname(file).toLowerCase();
  const shell = ext === '.cmd' || ext === '.bat';
  if (shell && opts.allowCmdShim !== true) {
    throw new Error(
      `command for ${head} is a .cmd/.bat, which only runs through cmd.exe: run its program directly (an npm shim: node.exe and the package's .js file), or set "allowCmdShim": true for this bot`,
    );
  }
  if (shell && !args.every((a) => SAFE_ARG.test(a))) {
    throw new Error(`command for ${head} needs a shell; its arguments must match SAFE_ARG`);
  }
  if (opts.mustExist && (found === null || !win32.isAbsolute(found))) {
    throw new Error(`command for ${head} was not found as an absolute path or on PATH`);
  }
  if (!shell) return { file, args, shell: false };
  if (/["%\r\n]/.test(file)) {
    throw new Error(`command for ${head} needs a shell; its path must not contain " or %`);
  }
  return { file, args, shell: true };
}

/** `{SystemRoot}\System32\{exe}`: Windows tools by absolute path, never looked up in a cwd. */
export const system32 = (exe: string, env: NodeJS.ProcessEnv = process.env): string =>
  win32.join(envValue(env, 'SYSTEMROOT') || 'C:\\Windows', 'System32', exe);

const CHILD_VARS = ['COLLAB_BOT_KEY', 'COLLAB_API_BASE', 'NoDefaultCurrentDirectoryInExePath'];
/** Set by `childEnv` to the run's work folder: the child's MCP server uploads only from there. */
const UPLOAD_ROOT = 'COLLAB_UPLOAD_ROOT';

/** The URL prefixes the push guard rewrites when the RunPolicy has `allowPush: false` (spec values). */
export const PUSH_BLOCK_PREFIXES = [
  'https://',
  'http://',
  'ssh://',
  'git://',
  'git@',
  'file://',
] as const;

/** Every push URL with a blocked prefix is rewritten to this scheme, which git has no transport for. */
const PUSH_BLOCK_KEY = 'url.collab-push-disabled://allowPush-is-false/.pushInsteadOf';

type KeyedBot = { key: string; keyEnv?: string };

/** `base` without `bots`' keys, and without the variables named in `extra` (case-insensitive on Windows). */
function dropBotKeys(
  base: NodeJS.ProcessEnv,
  bots: ReadonlyArray<KeyedBot>,
  win: boolean,
  extra: string[],
): NodeJS.ProcessEnv {
  const norm = (k: string) => (win ? k.toUpperCase() : k);
  const dropNames = new Set(
    [...bots.flatMap((b) => (b.keyEnv ? [b.keyEnv] : [])), ...CHILD_VARS, ...extra].map(norm),
  );
  const keys = new Set(bots.map((b) => b.key).filter((k) => k !== ''));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (dropNames.has(norm(k))) continue;
    if (v !== undefined && keys.has(v.trim())) continue;
    env[k] = v;
  }
  return env;
}

/**
 * `base` without any configured bot's key: no `keyEnv` variable, no `COLLAB_BOT_KEY` /
 * `COLLAB_API_BASE` / `NoDefaultCurrentDirectoryInExePath`, and no entry whose value is a
 * configured key. For a child that must hold no key at all (the notification tool).
 */
export function withoutBotKeys(
  base: NodeJS.ProcessEnv,
  bots: ReadonlyArray<KeyedBot>,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return dropBotKeys(base, bots, platform === 'win32', []);
}

/**
 * The child's environment: the parent's without any configured bot's key (every `keyEnv` name and
 * every entry whose value is a configured key: another bot may belong to another company), plus
 * this bot's `COLLAB_BOT_KEY` / `COLLAB_API_BASE` for the child's MCP server, and this bot's own
 * `keyEnv` set to its key (an MCP config reading `${COLLAB_BOT_KEY_<SLUG>__<HANDLE>}` resolves in
 * a run too). On Windows also `NoDefaultCurrentDirectoryInExePath=1`, so cmd.exe (an npm shim running
 * bare `node`) never runs a program from the cwd, which is the ticket's repo.
 *
 * `COLLAB_UPLOAD_ROOT` is the run's work folder (any parent value, in any spelling on Windows, is
 * replaced), so the child's MCP server uploads only files inside it, as the prompt says.
 *
 * Without `allowPush`, a best-effort push guard (ordinary remote URLs only; not a sandbox): six
 * `GIT_CONFIG_KEY_n/VALUE_n` entries (git ≥ 2.31) after the parent's own `GIT_CONFIG_COUNT` rewrite
 * every push URL with a `PUSH_BLOCK_PREFIXES` prefix to `collab-push-disabled://`, so such a push
 * fails and its error names the reason. A plain local path, an explicit `pushurl`, an scp-style URL
 * whose user is not `git`, or a program that pushes without git is not caught.
 */
export function childEnv(
  base: NodeJS.ProcessEnv,
  bot: KeyedBot,
  cfg: { apiBase: string; bots: ReadonlyArray<KeyedBot> },
  opts: { allowPush: boolean; workDir: string; platform?: NodeJS.Platform },
): NodeJS.ProcessEnv {
  const win = (opts.platform ?? process.platform) === 'win32';

  const git: Record<string, string> = {};
  if (!opts.allowPush) {
    const count = win ? envValue(base, 'GIT_CONFIG_COUNT') : base.GIT_CONFIG_COUNT;
    const n = count !== undefined && /^\d+$/.test(count) ? Number(count) : 0;
    PUSH_BLOCK_PREFIXES.forEach((prefix, i) => {
      git[`GIT_CONFIG_KEY_${n + i}`] = PUSH_BLOCK_KEY;
      git[`GIT_CONFIG_VALUE_${n + i}`] = prefix;
    });
    git.GIT_CONFIG_COUNT = String(n + PUSH_BLOCK_PREFIXES.length);
  }

  const env = dropBotKeys(base, [bot, ...cfg.bots], win, [...Object.keys(git), UPLOAD_ROOT]);
  if (bot.keyEnv) env[bot.keyEnv] = bot.key;
  env.COLLAB_BOT_KEY = bot.key;
  env.COLLAB_API_BASE = cfg.apiBase;
  env[UPLOAD_ROOT] = opts.workDir;
  if (win) env.NoDefaultCurrentDirectoryInExePath = '1';
  Object.assign(env, git);
  return env;
}

export type RunSpec = {
  file: string;
  args: string[];
  shell: boolean;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** The prompt: written to stdin, which is then closed. */
  stdin: string;
  timeoutMs: number;
  /** Aborting kills the tree; the result is `error: 'aborted'`. */
  signal?: AbortSignal;
};

export type RunResult = { exitCode: number | null; timedOut: boolean; error?: string };

export type SpawnFn = (
  file: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export type RunDeps = {
  spawn?: SpawnFn;
  platform?: NodeJS.Platform;
  /** `process.kill`; used with a negative pid (the process group) outside Windows. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** How long to wait for the exit after a kill before settling anyway. */
  killGraceMs?: number;
};

const KILL_GRACE_MS = 10_000;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * `env` without the run's own key (`COLLAB_BOT_KEY` and every entry equal to it, such as its
 * `keyEnv`), for `taskkill.exe`. The run's environment already holds no other bot's key.
 */
const killEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  withoutBotKeys(env, [{ key: env.COLLAB_BOT_KEY?.trim() ?? '' }], 'win32');

/** Runs one child to its end, its timeout or an abort. Never throws. */
export function runChild(spec: RunSpec, deps: RunDeps = {}): Promise<RunResult> {
  const spawn: SpawnFn = deps.spawn ?? nodeSpawn;
  const win = (deps.platform ?? process.platform) === 'win32';
  const kill = deps.kill ?? ((pid: number, sig: NodeJS.Signals) => void process.kill(pid, sig));
  const grace = deps.killGraceMs ?? KILL_GRACE_MS;

  return new Promise<RunResult>((resolve) => {
    let settled = false;
    let reason: 'timeout' | 'abort' | undefined;
    const timers: { run?: NodeJS.Timeout; grace?: NodeJS.Timeout } = {};

    const stopped = (): RunResult =>
      reason === 'timeout'
        ? { exitCode: null, timedOut: true }
        : { exitCode: null, timedOut: false, error: 'aborted' };

    const finish = (r: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timers.run);
      clearTimeout(timers.grace);
      spec.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };

    const options: SpawnOptions = {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ['pipe', 'inherit', 'inherit'],
      windowsHide: true,
      // Its own process group, so the whole tree can be killed with one signal.
      ...(win ? {} : { detached: true }),
    };

    let child: ChildProcess;
    try {
      child = spec.shell
        ? // System32 cmd.exe (by absolute path, never a cwd lookup) gets one command line built
          // from the static config only (SAFE_ARG-checked); Node adds `/d /s /c "…"`.
          spawn([`"${spec.file}"`, ...spec.args].join(' '), [], {
            ...options,
            shell: system32('cmd.exe'),
          })
        : spawn(spec.file, spec.args, options);
    } catch (err) {
      finish({ exitCode: null, timedOut: false, error: messageOf(err) });
      return;
    }

    const killTree = () => {
      const pid = child.pid;
      if (pid !== undefined) {
        try {
          if (win) {
            const k = spawn(system32('taskkill.exe'), ['/pid', String(pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
              env: killEnv(spec.env),
            });
            k.on('error', () => {});
          } else {
            kill(-pid, 'SIGKILL');
          }
        } catch {
          // Already gone.
        }
      }
      timers.grace = setTimeout(() => finish(stopped()), grace);
    };

    function onAbort() {
      if (settled || reason) return;
      reason = 'abort';
      killTree();
    }

    child.on('error', (err) => {
      finish(reason ? stopped() : { exitCode: null, timedOut: false, error: messageOf(err) });
    });
    child.on('exit', (code) => {
      finish(reason ? stopped() : { exitCode: code, timedOut: false });
    });

    if (child.stdin) {
      child.stdin.on('error', () => {}); // EPIPE when the child exits without reading
      child.stdin.write(spec.stdin);
      child.stdin.end();
    }

    timers.run = setTimeout(() => {
      if (settled || reason) return;
      reason = 'timeout';
      killTree();
    }, spec.timeoutMs);

    if (spec.signal?.aborted) onAbort();
    else spec.signal?.addEventListener('abort', onAbort, { once: true });
  });
}
