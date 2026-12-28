#!/usr/bin/env node
// `collab-watch [--config <path>]`: polls each configured bot's inbox every `intervalSec` seconds,
// runs `AUTO_RUN` tickets locally and notifies the person for the rest (spec §8.4). A command never
// runs through a shell, except a Windows `.cmd`/`.bat` the user opted into with the bot's
// `allowCmdShim` (and then only with `SAFE_ARG` arguments); every bot's command is checked at
// startup. Unless the project's RunPolicy allows push, a run gets a best-effort push guard
// (ordinary remote URLs only; not a sandbox). Ctrl+C stops: running children are killed and their
// events stay un-acked. `--help` prints the config format. On
// Windows, child agents run with NoDefaultCurrentDirectoryInExePath=1, so repo-local scripts must
// be called as `.\name`.

import { CollabClient } from './client.js';
import { watchConfigPath } from './config.js';
import { packageVersion } from './version.js';
import { loadWatchConfig } from './watch/config.js';
import { HEARTBEAT_TIMEOUT_MS, createHeartbeat } from './watch/heartbeat.js';
import { redacting, serialTicker } from './watch/host.js';
import { createWatcher } from './watch/loop.js';
import { osNotifier } from './watch/notify.js';
import { resolveCommand, runChild, withoutBotKeys } from './watch/proc.js';
import { loadNotifiedState } from './watch/state.js';

function configPathFromArgs(argv: string[]): string {
  const i = argv.indexOf('--config');
  if (i === -1) return watchConfigPath();
  const p = argv[i + 1];
  if (!p) throw new Error('--config needs a path');
  return p;
}

const log = (line: string) => console.error(`[collab-watch] ${new Date().toISOString()} ${line}`);

const USAGE = `Usage: collab-watch [--config <path>]

Polls each bot's collab inbox, runs AUTO_RUN tickets with the configured command and
notifies you about the rest. Config (default ~/.collab/watch.json):

  {
    "apiBase": "https://api.collab.sunwai.com",   (optional)
    "intervalSec": 30, "maxParallel": 1, "timeoutMin": 30,   (optional)
    "bots": [
      { "name": "codex", "keyEnv": "COLLAB_BOT_KEY_ACME__CODEX",   (the variable holding the key)
        "command": ["C:\\\\path\\\\to\\\\codex.exe", "exec"],   (see below)
        "roots": ["C:\\\\repo"],   (absolute folders a run may work in)
        "allowCmdShim": false }   (optional)
    ]
  }

The bot key is never written in this file: "keyEnv" names the environment variable that
holds it (a "key" field is refused).

The command's program is an absolute path, or a bare name found on an absolute PATH entry;
a relative path is refused. A command never runs through a shell. On Windows a .cmd/.bat
(such as an npm shim) runs only with "allowCmdShim": true, through cmd.exe and with plain
arguments only; better, run its program directly (an npm shim: node.exe and the package's
.js file).

The ticket prompt goes to the command's stdin. A run gets your environment without any
other bot's key, plus its own key (COLLAB_BOT_KEY, and its keyEnv variable),
COLLAB_API_BASE and COLLAB_UPLOAD_ROOT (the run's work folder); on Windows also
NoDefaultCurrentDirectoryInExePath=1, so repo-local scripts must be called as .\\name.
Unless the project's RunPolicy allows push, a run gets a best-effort push guard (ordinary
remote URLs only; not a sandbox).`;

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const cfg = loadWatchConfig(configPathFromArgs(argv));
  // Throws on a .cmd/.bat without allowCmdShim (or with unsafe arguments), or a program not found
  // as an absolute path or on PATH.
  for (const bot of cfg.bots) {
    resolveCommand(bot.command, process.platform, {
      mustExist: true,
      allowCmdShim: bot.allowCmdShim,
    });
  }

  const safeLog = redacting(
    cfg.bots.map((b) => b.key),
    log,
  );
  const watcher = createWatcher(cfg, {
    clientFor: (bot) => new CollabClient({ apiBase: cfg.apiBase, botKey: bot.key }),
    run: runChild,
    // The notification tool gets no bot key.
    notify: osNotifier(safeLog, { env: withoutBotKeys(process.env, cfg.bots) }),
    state: loadNotifiedState(),
    now: Date.now,
    log,
  });

  // Only `{ version }` under each bot's own key; it never fails the tick.
  const heartbeat = createHeartbeat(
    cfg.bots,
    (bot) =>
      new CollabClient({ apiBase: cfg.apiBase, botKey: bot.key, timeoutMs: HEARTBEAT_TIMEOUT_MS }),
    packageVersion(),
    safeLog,
  );

  // Ticks never overlap, and one that throws is logged: the next interval ticks again. Each tick
  // (the first one at start) sends the heartbeat first.
  const tick = serialTicker(async () => {
    await heartbeat.beat();
    await watcher.tick();
  }, safeLog);
  const timer = setInterval(() => void tick(), cfg.intervalSec * 1000);
  void tick();
  log(`watching ${cfg.bots.map((b) => b.name).join(', ')} every ${cfg.intervalSec} s`);

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    log('stopping: killing running children, nothing is acked');
    void watcher.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // `collab-watch-service` holds the other end: it closes it to stop this watcher, and the system
  // closes it if the service dies, so no watcher is left behind.
  if (argv.includes('--until-stdin-ends')) {
    process.stdin.on('end', shutdown);
    process.stdin.on('error', shutdown);
    process.stdin.resume();
  }
}

try {
  main();
} catch (err) {
  log(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
