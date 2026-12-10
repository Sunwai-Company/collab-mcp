// `~/.collab/watch.json`: which bots the watcher polls, the command each one runs and the local
// folders (`roots`) a run may work in. A bot's key is never written in the file: `keyEnv` names
// the environment variable that holds it, and a `key` field is refused. Errors name the field
// (`bots[0].keyEnv`) and never carry a key, the API base or the file's content: a JSON syntax error
// is reported without the parser's excerpt.
// On Windows, child agents run with NoDefaultCurrentDirectoryInExePath=1, so repo-local scripts
// must be called as `.\name` (a bare name is never looked up in the repo).

import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { apiBaseProblem } from '../client.js';
import {
  DEFAULT_API_BASE,
  WATCH_INTERVAL_SEC,
  WATCH_MAX_PARALLEL,
  WATCH_RUN_TIMEOUT_MIN,
  watchConfigPath,
} from '../config.js';

export type WatchBot = {
  name: string;
  key: string;
  /** The variable `key` was read from (stripped from every other bot's children). */
  keyEnv: string;
  command: string[];
  roots: string[];
  /**
   * Opt-in (default `false`): on Windows a command resolving to a `.cmd`/`.bat` runs through
   * cmd.exe; without it, such a command is refused.
   */
  allowCmdShim: boolean;
};

export type WatchConfig = {
  apiBase: string;
  intervalSec: number;
  maxParallel: number;
  timeoutMin: number;
  bots: WatchBot[];
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

class WatchConfigError extends Error {
  constructor(field: string, problem: string) {
    super(`watch config: ${field} ${problem}`);
    this.name = 'WatchConfigError';
  }
}

function positiveInt(v: unknown, field: string, dflt: number): number {
  if (v === undefined) return dflt;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
    throw new WatchConfigError(field, 'must be a positive integer');
  }
  return v;
}

function positiveNumber(v: unknown, field: string, dflt: number): number {
  if (v === undefined) return dflt;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
    throw new WatchConfigError(field, 'must be a positive number');
  }
  return v;
}

/**
 * https, or plain http to this machine only (the bot key travels in every request), and no user
 * name or password: `apiBaseProblem`, the rule `COLLAB_API_BASE` follows. The error never repeats
 * the value.
 */
function apiBaseOf(v: unknown): string {
  if (v === undefined) return DEFAULT_API_BASE;
  if (typeof v !== 'string' || !URL.canParse(v))
    throw new WatchConfigError('apiBase', 'must be a URL');
  const problem = apiBaseProblem(v);
  if (problem !== null) throw new WatchConfigError('apiBase', problem);
  return v;
}

function nonEmptyStrings(v: unknown, field: string): string[] {
  if (!Array.isArray(v) || v.length === 0 || !v.every((s) => typeof s === 'string' && s !== '')) {
    throw new WatchConfigError(field, 'must be a non-empty array of non-empty strings');
  }
  return [...(v as string[])];
}

/** The bot's key, from the variable `keyEnv` names, and that name. A `key` field is refused. */
function keyOf(b: Obj, at: string, env: NodeJS.ProcessEnv): { key: string; keyEnv: string } {
  if (b.key !== undefined) {
    // Never the value: it may be a real key.
    throw new WatchConfigError(
      `${at}.key`,
      'is not supported: a key is never written in watch.json; put it in an environment variable and name that variable with keyEnv',
    );
  }
  if (b.keyEnv === undefined) {
    throw new WatchConfigError(
      `${at}.keyEnv`,
      'is required: the name of the environment variable that holds the bot key',
    );
  }
  if (typeof b.keyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(b.keyEnv)) {
    throw new WatchConfigError(`${at}.keyEnv`, 'must be an environment variable name');
  }
  const key = env[b.keyEnv]?.trim();
  if (!key) {
    throw new WatchConfigError(`${at}.keyEnv`, `names ${b.keyEnv}, which is not set`);
  }
  return { key, keyEnv: b.keyEnv };
}

function botOf(v: unknown, i: number, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): WatchBot {
  const at = `bots[${i}]`;
  if (!isObj(v)) throw new WatchConfigError(at, 'must be an object');
  if (typeof v.name !== 'string' || v.name.trim() === '') {
    throw new WatchConfigError(`${at}.name`, 'must be a non-empty string');
  }
  const { key, keyEnv } = keyOf(v, at, env);
  const command = nonEmptyStrings(v.command, `${at}.command`);
  if (platform === 'win32') {
    command.forEach((c, j) => {
      // cmd.exe would expand `%NAME%` in a shim's command line; elsewhere it is plain text
      // (`git log --format=%H%n`).
      if (/%[^%]*%/.test(c)) {
        throw new WatchConfigError(`${at}.command[${j}]`, 'must not contain a %…% pair');
      }
    });
  }
  const roots = nonEmptyStrings(v.roots, `${at}.roots`);
  roots.forEach((r, j) => {
    if (!isAbsolute(r)) throw new WatchConfigError(`${at}.roots[${j}]`, 'must be an absolute path');
  });
  if (v.allowCmdShim !== undefined && typeof v.allowCmdShim !== 'boolean') {
    throw new WatchConfigError(`${at}.allowCmdShim`, 'must be a boolean');
  }
  return {
    name: v.name.trim(),
    key,
    keyEnv,
    command,
    roots,
    allowCmdShim: v.allowCmdShim === true,
  };
}

/**
 * Reads and checks the watcher config; `keyEnv` is resolved from `env`. `platform` decides the
 * Windows-only rules (no `%…%` pair in a command element).
 */
export function loadWatchConfig(
  path: string = watchConfigPath(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): WatchConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`watch config: cannot read ${path}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // Never the parser's message: it quotes the file, and the file may hold a key.
    throw new Error(`watch config: ${path} is not valid JSON`);
  }
  if (!isObj(raw)) throw new WatchConfigError('(root)', 'must be an object');
  if (!Array.isArray(raw.bots) || raw.bots.length === 0) {
    throw new WatchConfigError('bots', 'must be a non-empty array');
  }
  return {
    apiBase: apiBaseOf(raw.apiBase),
    intervalSec: positiveInt(raw.intervalSec, 'intervalSec', WATCH_INTERVAL_SEC),
    maxParallel: positiveInt(raw.maxParallel, 'maxParallel', WATCH_MAX_PARALLEL),
    timeoutMin: positiveNumber(raw.timeoutMin, 'timeoutMin', WATCH_RUN_TIMEOUT_MIN),
    bots: raw.bots.map((b, i) => botOf(b, i, env, platform)),
  };
}
