#!/usr/bin/env node
// `collab-watch-service`: keeps `collab-watch` running without an open terminal or agent session.
// `run` supervises one watcher (any system); `install`, `status` and `uninstall` manage the Windows
// scheduled task that starts `run` at logon. On macOS and Linux, launchd or systemd starts `run`
// (README, "Keep the watcher running"). The bot key stays in its environment variable: it is never
// written to the task, the log or a command line.

import { execFile, spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { watchConfigPath } from './config.js';
import { claudePrograms, createSignInCheck } from './service/signin.js';
import { channelPath, claim, requestStop } from './service/single.js';
import { supervise } from './service/supervise.js';
import { taskName, taskXml } from './service/task.js';
import { loadWatchConfig } from './watch/config.js';
import { redacting } from './watch/host.js';
import { osNotifier } from './watch/notify.js';
import { resolveCommand, withoutBotKeys } from './watch/proc.js';

const LOG_MAX_BYTES = 5 * 1024 * 1024;
const SIGN_IN_CHECK_MS = 6 * 60 * 60 * 1000;
const PARENT_CHECK_MS = 2_000;
/** How long a stopping watcher gets to end its runs before it is killed. */
const STOP_GRACE_MS = 15_000;

const USAGE = `Usage: collab-watch-service <command> [--config <path>] [--name <name>]

  install     Windows: start the watcher now and whenever you sign in to Windows
  status      Windows: is it installed and running
  uninstall   Windows: stop it and remove the scheduled task
  run         supervise one watcher in this process (what the task runs)

--config is the watcher's config (default ~/.collab/watch.json). --name tells several watchers on
one computer apart. The log is in ~/.collab/logs. macOS and Linux: see the README.`;

const system32 = (exe: string): string =>
  join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);

const logPath = (config: string): string =>
  join(
    homedir(),
    '.collab',
    'logs',
    `${
      config === watchConfigPath()
        ? 'collab-watch'
        : `collab-watch-${config
            .split(/[\\/]/)
            .at(-1)!
            .replace(/^watch-|\.json$/gi, '')
            .replace(/[^\w-]/g, '_')}`
    }.log`,
  );

/** Reads the config and finds every bot's program, so a mistake shows now and not after a logon. */
function checkedConfig(config: string) {
  const cfg = loadWatchConfig(config);
  for (const b of cfg.bots) {
    resolveCommand(b.command, process.platform, { mustExist: true, allowCmdShim: b.allowCmdShim });
  }
  return cfg;
}

/** `openSync` for appending; a log over the limit becomes `<log>.1` first. */
function openLog(path: string): number {
  mkdirSync(dirname(path), { recursive: true });
  try {
    if (statSync(path).size > LOG_MAX_BYTES) renameSync(path, `${path}.1`);
  } catch {
    // No log yet, or the old one is in use: append to what is there.
  }
  return openSync(path, 'a');
}

async function run(config: string): Promise<void> {
  const path = logPath(config);
  const write = (line: string) => {
    const fd = openLog(path);
    try {
      writeFileSync(fd, `[collab-watch-service] ${new Date().toISOString()} ${line}\n`);
    } finally {
      closeSync(fd);
    }
  };

  let log = write;
  let env: NodeJS.ProcessEnv = {};
  let programs: string[] = [];
  try {
    const cfg = checkedConfig(config);
    log = redacting(
      cfg.bots.map((b) => b.key),
      write,
    );
    env = withoutBotKeys(process.env, cfg.bots);
    programs = claudePrograms(cfg.bots);
  } catch (err) {
    write(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }

  const notify = osNotifier(log, { env });
  const alert = (text: string) => {
    try {
      notify('collab', text);
    } catch (err) {
      log(`notification failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const stop = new AbortController();
  process.on('SIGINT', () => stop.abort());
  process.on('SIGTERM', () => stop.abort());

  const windows = process.platform === 'win32';
  const held = windows ? await claim(channelPath(config), () => stop.abort()) : undefined;
  if (held === null) {
    log('another service already runs this config; not starting a second one');
    return;
  }
  // Task Scheduler's "End" stops only the program it started (conhost.exe), not this process.
  const parent = process.ppid;
  const parentTimer = windows
    ? setInterval(() => {
        if (alive(parent)) return;
        log('the task was ended');
        stop.abort();
      }, PARENT_CHECK_MS)
    : undefined;

  const checkSignIn = createSignInCheck(programs, {
    readStatus: (program) =>
      new Promise((done, fail) => {
        execFile(
          program,
          ['auth', 'status'],
          { env, timeout: 30_000, windowsHide: true },
          // A signed-out CLI may exit non-zero and still print its status.
          (err, stdout) => (err && !stdout ? fail(new Error('claude auth status')) : done(stdout)),
        );
      }),
    now: Date.now,
    alert,
    log,
  });
  void checkSignIn();
  const timer = setInterval(() => void checkSignIn(), SIGN_IN_CHECK_MS);

  log('service started');
  const watcher = fileURLToPath(new URL('./watch.js', import.meta.url));
  await supervise({
    startChild: () =>
      new Promise((done, fail) => {
        const fd = openLog(path);
        const child = spawn(process.execPath, [watcher, '--config', config, '--until-stdin-ends'], {
          stdio: ['pipe', fd, fd],
          windowsHide: true,
        });
        closeSync(fd);
        // Closing its stdin lets the watcher end its runs; it also closes if this process dies.
        const end = () => {
          child.stdin?.end();
          setTimeout(() => child.kill(), STOP_GRACE_MS).unref();
        };
        if (stop.signal.aborted) end();
        else stop.signal.addEventListener('abort', end, { once: true });
        child.stdin?.on('error', () => undefined);
        child.on('error', fail);
        child.on('exit', (code) => {
          stop.signal.removeEventListener('abort', end);
          done(code);
        });
      }),
    sleep: (ms) => delay(ms, undefined, { signal: stop.signal }).catch(() => undefined),
    now: Date.now,
    log,
    alert,
    signal: stop.signal,
  });
  clearInterval(timer);
  clearInterval(parentTimer);
  await held?.release();
  log('service stopped');
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Runs schtasks.exe; its output, or an error with it. */
function schtasks(args: string[]): { ok: boolean; text: string } {
  const r = spawnSync(system32('schtasks.exe'), args, { encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, text: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

/** Stops the service of this config, if one runs, and waits until it is gone. */
async function stopRunning(config: string): Promise<void> {
  const path = channelPath(config);
  if (!(await requestStop(path))) return;
  for (let waited = 0; waited < STOP_GRACE_MS + 5_000; waited += 250) {
    await delay(250);
    const free = await claim(path, () => undefined);
    if (free === null) continue;
    await free.release();
    return;
  }
  throw new Error('the running watcher did not stop');
}

async function install(config: string, name: string): Promise<void> {
  const cfg = checkedConfig(config);
  // A reinstall (a new version, another config) replaces the running one.
  await stopRunning(config);
  const dir = mkdtempSync(join(tmpdir(), 'collab-watch-'));
  try {
    const file = join(dir, 'task.xml');
    const xml = taskXml({
      userId: `${process.env.USERDOMAIN}\\${process.env.USERNAME}`,
      conhost: system32('conhost.exe'),
      node: process.execPath,
      script: fileURLToPath(import.meta.url),
      config,
      workingDir: dirname(config),
    });
    writeFileSync(file, `\ufeff${xml}`, 'utf16le');
    const made = schtasks(['/Create', '/TN', name, '/XML', file, '/F']);
    if (!made.ok) throw new Error(`the task was not created: ${made.text}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const started = schtasks(['/Run', '/TN', name]);
  if (!started.ok) throw new Error(`the task was created but did not start: ${started.text}`);
  console.log(
    `Installed the scheduled task "${name}" for ${cfg.bots.map((b) => b.name).join(', ')}.`,
  );
  console.log(`Log: ${logPath(config)}`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      name: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const command = positionals[0];
  if (values.help || command === undefined) {
    console.log(USAGE);
    return;
  }
  const config = resolve(values.config ?? watchConfigPath());
  if (command === 'run') {
    await run(config);
    return;
  }
  if (!['install', 'status', 'uninstall'].includes(command)) {
    throw new Error(`unknown command "${command}"; see --help`);
  }
  if (process.platform !== 'win32') {
    throw new Error(`${command} is for Windows; on macOS and Linux see the README`);
  }
  const name = taskName(values.name);
  if (command === 'install') {
    await install(config, name);
    return;
  }
  if (command === 'status') {
    const r = schtasks(['/Query', '/TN', name, '/FO', 'LIST', '/V']);
    console.log(r.ok ? r.text : `"${name}" is not installed.`);
    if (existsSync(logPath(config))) console.log(`Log: ${logPath(config)}`);
    process.exitCode = r.ok ? 0 : 1;
    return;
  }
  await stopRunning(config);
  const r = schtasks(['/Delete', '/TN', name, '/F']);
  if (!r.ok) throw new Error(`the task was not removed: ${r.text}`);
  console.log(`Removed the scheduled task "${name}".`);
}

main().catch((err: unknown) => {
  console.error(`[collab-watch-service] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
