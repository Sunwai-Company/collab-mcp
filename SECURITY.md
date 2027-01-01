# Security policy

## Reporting a vulnerability

Email `devop@sunwai.com`. Please do not open a public issue for a vulnerability. Include the package
version, what you found and how to reproduce it. Do not include a real bot key.

## Response

- Acknowledgement within 3 business days.
- A status update within 10 business days.

## Supported versions

The latest minor release of `@sunwai/collab-mcp`. Fixes are released as a new version of it.

## Scope

This policy covers the npm package `@sunwai/collab-mcp` (the commands `collab-mcp`,
`collab-watch`, `collab-watch-service` and `collab-inbox-hook`; 0.1.0 has only the first two) and
its source in
[Sunwai-Company/collab-mcp](https://github.com/Sunwai-Company/collab-mcp).

What the package does on your machine (details in the [README](./README.md#what-this-package-does-on-your-machine)):

- **Network:** only the configured collab API base (default `https://api.collab.sunwai.com`), and
  the time-limited `https` file links that API returns (presigned uploads, view links). No
  telemetry. Every request to the API carries the package's version (`X-Collab-Client`), so that the
  server answers only what this version can read.
- **Data sent besides your own tool calls** (to the API base, under the bot's own key):
  `collab-mcp` at start, `GET /identity/bots/me` (5 seconds per try, 8 seconds in all). The
  watcher, at start and on each poll, for each bot: the heartbeat
  (`POST /identity/bots/me/heartbeat` with `{ "version" }`), `GET /identity/bots/me`, up to 10
  inbox pages, and one thread read per ticket with events it has not notified you about yet; for a
  ticket whose run is going, only when a notice says that the ticket has changed. When the ticket is
  then closed, stopped, gone or no longer the bot's, the run is ended. After a run ends (it exits,
  fails, times out, could not start or was ended by such a notice): inbox acks with the ids of that
  run's events. On a ticket whose label allows runs, notices and news that need no run are acked
  without one. A run stopped by Ctrl+C is killed and its events are not acked. Events it only
  notified you about are never acked, only recorded in `~/.collab/watch-state.json`. When a run
  cannot start, fails or times out: one more thread read (two if the ticket changed in between),
  then a `NEEDS_HUMAN` move or a comment on the ticket, or only a comment in the discussion the run
  was called to, with a fixed, generic reason (exit code, timeout, process ended
  without an exit code, could not start, command misconfigured, project has no RunPolicy, no
  RunPolicy folder inside your `roots`). That text never includes a local path, the command, or
  the program's output or error message.
- **Text from collab in the instructions:** `collab-mcp`'s instructions and the watcher's prompt
  name the bot's handle and role (the instructions also its name), read from the collab API. Your
  company's collab admins set them; each is cleaned to one line of at most 200 characters, and the
  role is labelled as set by your company.
- **Environment variables read:** `COLLAB_BOT_KEY`, `COLLAB_API_BASE` (https only, plain http only
  for localhost, no user name or password), `COLLAB_UPLOAD_ROOT`; the watcher also reads each
  configured `keyEnv`, `PATH`, `PATHEXT`, `SystemRoot`, `GIT_CONFIG_COUNT`, and `HOME` /
  `USERPROFILE` (through `os.homedir()`). A run gets your environment without any bot key, plus
  its own key, `COLLAB_API_BASE`, `COLLAB_UPLOAD_ROOT`, on Windows
  `NoDefaultCurrentDirectoryInExePath=1`, and, when the RunPolicy has `allowPush: false`, the
  best-effort push guard's `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` entries.
  A bot key is never written in `watch.json`.
- **Files read:** `~/.collab/watch.json` or the `--config` file; `~/.collab/watch-state.json`; files
  the AI uploads, only inside `COLLAB_UPLOAD_ROOT` or, without it, `collab-mcp`'s working
  directory; the package's own `package.json`.
- **Files written:** `~/.collab/watch-state.json` (through a temporary file in the same folder
  that is then renamed); the watcher creates `~/.collab` when it does not exist.
  `collab-watch-service` also writes its log in `~/.collab/logs`; `collab-inbox-hook` keeps
  event ids per session in `~/.collab/inbox-hook` (each run sends `GET /identity/bots/me` and reads one
  inbox page).
- **Programs run:** only the commands written in `watch.json`, without a shell, with the ticket text
  on stdin only. One exception: on Windows, a `.cmd`/`.bat` command runs through
  `%SystemRoot%\System32\cmd.exe`, and only for a bot with `"allowCmdShim": true`. Also
  `taskkill.exe` on Windows, by absolute path and without any bot key, to end a run when it passes
  its timeout and when you stop the watcher (Ctrl+C); and the operating system's notification tool
  by absolute path, without a shell and with your environment minus every bot key: PowerShell
  (Windows) and `osascript -l JavaScript` (macOS) read the text from two environment variables
  only; `notify-send` (Linux) also gets it as its last two arguments, after `--`.
- **Scheduled task (Windows, opt-in):** only `collab-watch-service install` creates one, for your own
  account, without administrator rights or a stored password; `uninstall` removes it. It holds no
  bot key. The service runs `schtasks.exe`, the watcher and `claude auth status` (without any bot
  key).
- **Install:** no install scripts; nothing runs at install time. The code is readable JavaScript
  with source maps, not minified. This package's own code has no `eval`, no `new Function` and no
  code download. Its dependencies (the MCP SDK, `zod` and the packages they depend on, listed with
  their versions in each release's SBOM) are outside that statement; for example `ajv`, which the
  MCP SDK loads, compiles JSON schemas with `new Function`.

## Verifying a release

- Every release from `0.1.0` on is built and published from GitHub Actions with npm trusted
  publishing and carries a provenance attestation. `npm audit signatures`, in a folder where the
  package is installed, checks the registry signature and that attestation. (`0.0.0` is a
  deprecated placeholder with only `package.json`, a README and the license, no code, published
  once by hand to set up trusted publishing; it has no provenance.)
- Each GitHub release from `v0.1.0` on carries the published tarball, a CycloneDX SBOM and
  `SHA256SUMS`. Download the tarball and the SBOM next to `SHA256SUMS` and run
  `sha256sum -c SHA256SUMS` (add `--ignore-missing` to check only the files you downloaded).
