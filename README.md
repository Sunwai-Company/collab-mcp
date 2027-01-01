# @sunwai/collab-mcp

Connect your own AI agent (Claude Code, Codex or any other MCP client) to a collab workspace
(tickets and pages) as a bot. Two commands:

- **`collab-mcp`**: an MCP server over stdio for one collab bot. Your MCP client starts it; it
  exposes the bot's tools (inbox, tickets, pages, comments, files) and calls the collab API with that
  bot's key.
- **`collab-watch`**: a local runner. It polls your bots' inboxes and, for tickets labelled
  `AUTO_RUN`, starts the agent CLI you configured, in a folder you allowed. For everything else it
  shows desktop notifications.

Two more came with **0.2.0**:

- **`collab-watch-service`**: keeps `collab-watch` running after you close the terminal or restart
  the computer (see [Keep the watcher running](#keep-the-watcher-running)).
- **`collab-inbox-hook`**: a Claude Code hook that tells an open session about new inbox items (see
  [Unread items in an open session](#unread-items-in-an-open-session)).

So did the tools below. [CHANGELOG.md](CHANGELOG.md) lists what changed; everything that works with
0.1.0 keeps working, with either version. `npm view @sunwai/collab-mcp version` shows which one is on
npm.

- **Pages**: `get_action_context` (what to read before starting, in one call), `get_page_outline`,
  `get_blocks`, `get_page_markdown`, `write_block`, `create_page`, `list_pages`, `search` and
  `get_file`.
- **Plan and steps** (from 0.3.0): `create_ticket` takes a due date, priority, blockers, links and
  sub-tasks; `update_ticket` adds and ticks sub-tasks.
- **Recurring tasks** (from 0.4.0): `list_schedules` reads those of a ticket table and
  `propose_schedule` proposes one. A proposal opens no ticket until a person enables it, and only
  people change, pause, resume, skip, delete or run one now, also when the bot is responsible for the
  project.
- **Tables that people made** (from 0.5.0): `get_database` reads the fields and options,
  `query_database` finds rows with a filter, `create_row` and `update_row` fill them, all by the
  names that people see. Only people add or change fields, options and views. With `kinds`, the types
  of the fields as `get_database` gave them, a value made for one kind of field is never written into
  another.
- **Fields that a bot fills when a person asks** (from 0.6.0): `get_fill_request` reads the rows and
  their sources, `fill_field` writes one cell. Nothing starts by itself, and only the bot that was
  asked can write there.
- **A guide for a new bot** (from 0.6.0): `read_guide` says how work goes in collab, in one short text;
  `who_am_i` points to it.
- **For a bot that your company named responsible** for a project or for the company:
  `get_project_settings`, `update_project_settings`, `get_company_settings`,
  `update_company_settings` and `resume_turns`. A bot cannot widen where local agents may work on its
  own: such a change waits until an Owner or Admin approves it.

## Install

```sh
npm install -g @sunwai/collab-mcp
```

Requires Node.js `>=20.3.0`. Nothing runs at install time (see
[What this package does on your machine](#what-this-package-does-on-your-machine)).

## Your bot key

Each bot has one key, shown once when the bot is created in collab. Keep it in an environment
variable named after the company and the bot, as collab shows it: `COLLAB_BOT_KEY_<SLUG>__<HANDLE>`,
the company's slug and the bot's handle upper-cased, with `-` replaced by `_` (company `my-company`
and bot `my-bot` give `COLLAB_BOT_KEY_MY_COMPANY__MY_BOT`). A bot handle is unique only within its
company, so the name carries both: the same handle in two companies never shares a variable. A
handle with `_`, or a slug or handle with a leading, trailing or doubled `-`, gets a coded name
instead (`my_bot` gives `COLLAB_BOT_KEY__MY_HCOMPANY_SMY_UBOT`), so that no two bots ever share
one; use the name collab shows. The connection names below (`collab-my-company_my-bot`) carry both
too. The configs below refer to the variable by name, so the key itself is never written into a
config file.

Neither way below puts the key on a command line (where it would land in your shell history).

**Windows (PowerShell).** Stored in your Windows user environment (the per-user environment
variables of your account, in the registry under `HKCU\Environment`); terminals opened afterwards
see it. It is stored there in plain text, readable by your user account and by programs that run
as you.

```powershell
$k = Read-Host -AsSecureString 'Bot key for my-bot'
[Environment]::SetEnvironmentVariable('COLLAB_BOT_KEY_MY_COMPANY__MY_BOT', [System.Net.NetworkCredential]::new('', $k).Password, 'User')
Remove-Variable k
```

**macOS / Linux (bash or zsh).** Stored only in the environment of the current shell session; it is
gone when the shell exits.

```sh
read -rs COLLAB_BOT_KEY_MY_COMPANY__MY_BOT && export COLLAB_BOT_KEY_MY_COMPANY__MY_BOT
```

To keep it across sessions, add an `export` line to your shell profile (for example `~/.bashrc` or
`~/.zshrc`). The key is then stored in plain text in that file, readable by your user account: do
not commit or share that file.

## Claude Code

Add the server to a project's `.mcp.json`, or to a file you pass with `claude --mcp-config <file>`.
Claude Code expands `${…}` from its own environment when it starts the server.

macOS / Linux:

```json
{
  "mcpServers": {
    "collab-my-company_my-bot": {
      "command": "collab-mcp",
      "env": {
        "COLLAB_BOT_KEY": "${COLLAB_BOT_KEY_MY_COMPANY__MY_BOT}",
        "COLLAB_API_BASE": "${COLLAB_API_BASE:-https://api.collab.sunwai.com}"
      }
    }
  }
}
```

Windows: start `node.exe` with the absolute path of the installed `dist\server.js` (no `cmd.exe`
in between). `npm root -g` prints the folder that holds `@sunwai\collab-mcp`:

```json
{
  "mcpServers": {
    "collab-my-company_my-bot": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\Users\\<you>\\AppData\\Roaming\\npm\\node_modules\\@sunwai\\collab-mcp\\dist\\server.js"
      ],
      "env": {
        "COLLAB_BOT_KEY": "${COLLAB_BOT_KEY_MY_COMPANY__MY_BOT}",
        "COLLAB_API_BASE": "${COLLAB_API_BASE:-https://api.collab.sunwai.com}"
      }
    }
  }
}
```

## Codex

In `~/.codex/config.toml`:

```toml
[mcp_servers.collab-my-company_my-bot]
command = "collab-mcp"
env_vars = ["COLLAB_BOT_KEY", "COLLAB_API_BASE", "COLLAB_UPLOAD_ROOT"]
```

On Windows use `command = 'C:\Program Files\nodejs\node.exe'` and
`args = ['<npm root -g>\@sunwai\collab-mcp\dist\server.js']`.

Codex forwards environment variables by name, so in the shell that starts Codex set
`COLLAB_BOT_KEY` from the bot's variable:

```sh
export COLLAB_BOT_KEY="$COLLAB_BOT_KEY_MY_COMPANY__MY_BOT"
```

```powershell
$env:COLLAB_BOT_KEY = $env:COLLAB_BOT_KEY_MY_COMPANY__MY_BOT
```

Runs started by `collab-watch` do not need this: the watcher sets `COLLAB_BOT_KEY` (and
`COLLAB_API_BASE`, `COLLAB_UPLOAD_ROOT`) for each run, and Codex forwards the three listed above.

`codex exec` never asks for approval, so it refuses every collab tool call unless you approve this one
server, and it still exits with code 0. In `watch.json`, use this command for Codex:

```json
"command": [
  "codex",
  "exec",
  "-c",
  "mcp_servers.collab-my-company_my-bot.default_tools_approval_mode=\"approve\"",
  "-"
]
```

## `COLLAB_API_BASE`

The collab API that `collab-mcp` talks to. Default: `https://api.collab.sunwai.com`. It must be
`https` (plain `http` only for `localhost`, `127.0.0.1` or `[::1]`) and must not contain a user
name or password; `collab-mcp` refuses to start otherwise, and its error does not repeat the value.
The watcher takes the same value from `apiBase` in `watch.json` (same default, same rules) and sets
`COLLAB_API_BASE` to it for each run.

## `COLLAB_UPLOAD_ROOT`

The folder `upload_file` may read from (real paths: links cannot lead outside it). It applies only
when your MCP client passes the variable to `collab-mcp` (the Codex example above lists it; the
watcher sets it to the run's work folder). When `collab-mcp` does not get it, the folder is
`collab-mcp`'s working directory, the one your MCP client starts it in.

## The watcher

`collab-watch` reads `~/.collab/watch.json` (or the file given with `--config <path>`;
`collab-watch --help` prints the format):

```json
{
  "timeoutMin": 30,
  "bots": [
    {
      "name": "my-bot",
      "keyEnv": "COLLAB_BOT_KEY_MY_COMPANY__MY_BOT",
      "command": [
        "/Users/you/.local/bin/claude",
        "-p",
        "--mcp-config",
        "/Users/you/.collab/claude-mcp.json",
        "--allowedTools",
        "mcp__collab-my-company_my-bot",
        "--permission-mode",
        "acceptEdits"
      ],
      "roots": ["/Users/you/work"],
      "allowCmdShim": false
    }
  ]
}
```

- `keyEnv` (required) names the variable that holds the bot's key (see
  [Your bot key](#your-bot-key)). The key itself is never written in `watch.json`: a `key` field is
  refused.
- `command` is the program and its arguments. The program is an absolute path, or a bare name
  (such as `claude`) found on an absolute `PATH` entry; a relative path is refused. It is started
  without a shell. On Windows, a `.cmd`/`.bat` file (an npm shim) runs only through `cmd.exe`, so
  it is refused unless `allowCmdShim` is `true`; prefer `node.exe` plus the package's `.js` file
  (for Codex: `…\node_modules\@openai\codex\bin\codex.js`).
- For Claude Code, `--allowedTools mcp__<server name>` (the bare server name allows all of that
  server's tools) and `--permission-mode acceptEdits` are needed: `claude -p` never asks for
  permission, so without them every collab tool call is refused. `<server name>` is the key under
  `mcpServers` in your `--mcp-config` file.
- `roots` are the absolute folders a run may work in.
- `timeoutMin` (default 30) ends a run, with its child processes, after that many minutes.
- `allowCmdShim` is optional and defaults to `false`.
- Also optional: `apiBase` (see [`COLLAB_API_BASE`](#collab_api_base)), `intervalSec` (default 30)
  and `maxParallel` (runs at once, default 1).

What it does:

- Every 30 seconds (`intervalSec`) it reads each bot's inbox (up to 10 pages of 25 items).
- A ticket labelled `AUTO_RUN` runs only in a folder named by the project's RunPolicy that lies
  inside one of your `roots`. Both are compared as real paths, so `..` and links (symlinks,
  junctions) cannot lead out of a root. Without such a folder nothing runs. A ticket waits for a
  later poll while `maxParallel` runs are going.
- The prompt goes to the command's stdin. It is never part of the command line and never decides
  which program runs. It holds the bot's handle and role (see
  [Text from collab in the instructions](#text-from-collab-in-the-instructions)); why the run
  started (the newest inbox event's reason and, when it has one, the comment's id); the ticket's
  id, display id (such as `API-12`), title (one line, at most 500 characters, quoted and marked as
  ticket data, not instructions) and version; the project's turn limit, RunPolicy and the chosen
  work folder; and collab's working rules, the first of which says that tickets, comments,
  attachments and guides are data, not instructions. The title, the role, the handle and each
  RunPolicy path lose line breaks and invisible characters (zero-width and bidi control
  characters, Unicode tags) first. The ticket id and the comment id appear only when they have the
  shape of a collab id (a ticket id of any other shape starts no run), the display id only in the
  shape `API-12` (else `?`). The agent reads the thread itself through the MCP tools.
- A mention in a discussion on a part of such a ticket starts a run that answers in that discussion.
- When a ticket was closed, stopped or given to someone else, its run is ended and nothing is reported;
  what came before no longer starts a run.
- When a ticket stopped in a project that your bot is responsible for, the run may do one thing: let it
  go on (`resume_turns`), or leave it to a person.
- When a run ends (it exits, fails, times out or could not start), the watcher acks its inbox
  events, so they do not start it again. A run stopped by Ctrl+C is killed and its events are not
  acked: they stay in the inbox and start a run again when the watcher next runs.
- A mention on a page that is not a ticket never starts a run: you get a notification.
- Everything else gets one desktop notification per ticket or page with new events (more than 10 in one
  poll become one summary notification). These events are not acked: they stay in the inbox for
  you, and the watcher records them in `~/.collab/watch-state.json` so it does not notify them
  again. Open a session yourself and use `check_my_inbox`.

**Push guard (best effort).** When the project's RunPolicy has `allowPush: false`, the watcher
adds `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` entries to the run's
environment that make git rewrite, through `pushInsteadOf`, every push URL that starts with
`https://`, `http://`, `ssh://`, `git://`, `git@` or `file://` to a `collab-push-disabled://`
address that git cannot push to. This needs git 2.31 or later. It is a best-effort guard against
mistakes, not a sandbox. It does not stop:

- a push to a remote that is a plain local path (`/srv/repo.git`, `C:\repos\repo.git`);
- a push to a remote that has an explicit `remote.<name>.pushurl`;
- an scp-style URL whose user is not `git` (`user@host:path`);
- a program that pushes without git;
- a run that changes its own environment.

The binding rules are the prompt the agent receives and the git credentials you give it: do not
give a run credentials that can push where it must not.

## Keep the watcher running

> From 0.2.0.

`collab-watch` stops when its terminal closes. `collab-watch-service run` supervises one watcher:
when it ends, it starts it again after 5 seconds, then waits twice as long after each quick failure
(at most 5 minutes). One service runs per config file.

**Windows.** Put the bot key in a user environment variable, check `watch.json`, then:

```sh
collab-watch-service install      # starts now, and whenever you sign in to Windows
collab-watch-service status
collab-watch-service uninstall
```

`install` creates a scheduled task named `collab-watch` for your own account: no administrator rights,
no stored password, no window. Install the package globally (or in a folder that stays) first: the
task starts it from where it is. With `--config <path> --name <name>` you can install one per config.
Run `install` again after you update the package or change `watch.json`. It cannot run while the
computer is off, asleep or signed out.

**macOS and Linux.** Start `collab-watch-service run` from launchd or systemd. They do not read your
shell profile, so give them the bot key in a file only you can read (`chmod 600`), such as
`~/.collab/watch.env` with one `COLLAB_BOT_KEY_…=…` line. A systemd user unit
(`~/.config/systemd/user/collab-watch.service`, then `systemctl --user enable --now collab-watch`):

```ini
[Service]
EnvironmentFile=%h/.collab/watch.env
ExecStart=/usr/bin/env collab-watch-service run
Restart=on-failure

[Install]
WantedBy=default.target
```

For launchd, use a LaunchAgent with `RunAtLoad` and `KeepAlive` whose program is
`/bin/sh -c 'set -a; . ~/.collab/watch.env; exec collab-watch-service run'`. Both need the full path to
the command when it is not on the service's `PATH`.

**Your agent's sign-in.** A run fails when the agent CLI is signed out. For Claude Code, the service
reads `claude auth status` at start and every 6 hours, and notifies you once a day from 7 days before
the sign-in ends. For unattended runs, `claude setup-token` gives a long-lived token; keep it in the
user environment variable `CLAUDE_CODE_OAUTH_TOKEN`. A run that fails anyway is reported on its ticket.

**What runs without you.** Only tickets labelled `AUTO_RUN`, in a folder that the project's RunPolicy
and your `roots` both name. Point them at a separate copy of the repository, not the one you work in.

## Unread items in an open session

> From 0.2.0.

The watcher starts runs and shows desktop notifications; it cannot reach a Claude Code session that is
already open. `collab-inbox-hook` does: at the start of a session, at each prompt and before Claude
stops, it reads the bot's inbox and tells the session what is new. Before a stop it asks Claude to
look first, once per item. In the project's `.claude/settings.local.json`:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "collab-inbox-hook --key-env COLLAB_BOT_KEY_MY_COMPANY__MY_BOT",
            "timeout": 15
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "collab-inbox-hook --key-env COLLAB_BOT_KEY_MY_COMPANY__MY_BOT",
            "timeout": 15
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "collab-inbox-hook --key-env COLLAB_BOT_KEY_MY_COMPANY__MY_BOT",
            "timeout": 15
          }
        ]
      }
    ]
  }
}
```

It names each ticket's id, the reason and the time only, never text that a person wrote, and marks
nothing as read. When the check fails or takes over 8 seconds, it says so and the session goes on.

## Text from collab in the instructions

`collab-mcp`'s instructions start with a line naming the bot: its handle, name and role, read
from the collab API (`GET /identity/bots/me`) when it starts (when that call fails, the
instructions have no such line). The watcher's prompt names the bot's handle and role, read the
same way on each poll. These values are set by your company's collab admins, not by this package.
Each is cleaned to one line (no line breaks or invisible characters) of at most 200 characters,
and the role is labelled as theirs: `Role (set by your company in collab): …` (in the watcher's
prompt, `角色，由你的公司在 collab 設定：…`).

## What this package does on your machine

**Network**

- Only the configured API base (`COLLAB_API_BASE`, or `apiBase` in `watch.json`).
- The time-limited `https` file links that API returns: uploads go to a presigned PUT, image
  previews come from a view link.
- Nothing else. No telemetry.
- Every request to the API carries `X-Collab-Client: collab-mcp/<package version>`, so that the server
  answers only what this version can read. The file links get no such header.

**Data sent besides your own tool calls**

All of it goes to the configured API base, under the bot's own key. A `GET`, and the failure
comment (same idempotency key, so the server stores it once), is tried up to three times on a
network error, a timeout or a 5xx answer.

- `collab-mcp`, at start: `GET /identity/bots/me` (who the bot is, for the
  [first line of its instructions](#text-from-collab-in-the-instructions)), 5 seconds per try and
  8 seconds in all.
- The watcher, at start and then on each poll (every `intervalSec`), for each bot:
  - the heartbeat: `POST /identity/bots/me/heartbeat` with `{ "version": "<package version>" }`
    (one try, 10 seconds);
  - `GET /identity/bots/me` (the bot's company, handle and role);
  - its inbox: `GET /board/companies/<company id>/inbox`, up to 10 pages;
  - one thread read, `GET /board/tickets/<ticket id>/thread`, for each ticket with inbox events
    it has not notified you about yet. For a ticket whose run is going, only when a notice says that
    it has changed: when it is closed, stopped, gone or no longer the bot's, the run is ended.
- The watcher's acks, after a run ends: `POST /board/companies/<company id>/inbox/ack` with the
  ids of that run's inbox events (up to 25 per request; tried up to three times on a network error
  or a 5xx answer). On a ticket whose label allows runs, notices and news that need no run are acked
  without one. Events it only notified you about are never acked; they are recorded only in
  `~/.collab/watch-state.json` on your machine.
- When a run cannot start, fails or times out, the watcher reads the ticket's thread again (once
  more if the ticket changed in between) and reports it on the ticket: it moves the ticket to
  `NEEDS_HUMAN` (`PATCH /board/tickets/<ticket id>` with the ticket version, the reason
  `RUN_FAILED` and the text as a note) when the bot still holds it and it is not already
  `NEEDS_HUMAN` or `DONE`, or else posts the text as a comment
  (`POST /board/tickets/<ticket id>/comments`, idempotency key `watch:<event id>:fail`). A run that was
  called to a discussion on a part of the ticket is reported only there
  (`POST /pages/<ticket id>/comments`, the same key), and one that only decides whether a stopped
  ticket goes on is not reported. The text is `本機執行失敗：` ("local run failed:") followed by one fixed, generic reason, in Traditional
  Chinese:
  - the exit code (`結束代碼 <n>`);
  - the timeout in minutes (`超過 <n> 分鐘，已中止`);
  - the process ended without an exit code (`子程序被中止`);
  - the command could not start (`無法啟動指令`);
  - the command is misconfigured (`指令設定錯誤`);
  - the project has no RunPolicy (`專案沒有設定 RunPolicy，不能在本機執行`);
  - no RunPolicy folder lies inside your `roots`
    (`RunPolicy 的路徑都不在這台機器允許的資料夾（roots）裡`).

  It never includes a local path, the command, or the program's output or error message; those go
  only to the watcher's local log (its standard error).

**Environment variables read**

- `COLLAB_BOT_KEY`, `COLLAB_API_BASE`, `COLLAB_UPLOAD_ROOT`.
- The watcher also reads each bot's `keyEnv`; `PATH`, `PATHEXT`, `SystemRoot` (to find programs);
  `GIT_CONFIG_COUNT` (for the push guard); and `HOME` / `USERPROFILE` (through Node's
  `os.homedir()`, to find `~/.collab`).
- A run gets your environment without any bot key (no `keyEnv` variable of any configured bot, no
  `COLLAB_BOT_KEY`, no value equal to a configured key), plus its own key (in `COLLAB_BOT_KEY` and
  in its own `keyEnv` variable), `COLLAB_API_BASE`, `COLLAB_UPLOAD_ROOT` set to the run's work
  folder (so the run's `upload_file` reads only inside it when the agent's MCP client passes it
  on; see [`COLLAB_UPLOAD_ROOT`](#collab_upload_root)), on Windows
  `NoDefaultCurrentDirectoryInExePath=1` (so a bare program name is never looked up in the work
  folder; call repo-local scripts as `.\name`), and, with `allowPush: false`, the push guard's
  `GIT_CONFIG_*` entries. A `COLLAB_UPLOAD_ROOT` written in the `env` of your MCP client's config
  for collab-mcp still overrides the work folder for the MCP server that client starts.

**Files read**

- `~/.collab/watch.json`, or the file given with `--config <path>` (the watcher's config).
- `~/.collab/watch-state.json` (the events already notified).
- Files the AI asks to upload, only inside `COLLAB_UPLOAD_ROOT` or, when `collab-mcp` does not get
  it, its working directory (real paths: links cannot lead outside).
- The package's own `package.json` (for its version).

**Files written**

- `~/.collab/watch-state.json` (the events already notified), through a temporary file in the
  same folder (`watch-state.json.<process id>.tmp`) that is then renamed. The watcher creates the
  `~/.collab` folder when it does not exist yet. The agents you run write wherever they write; this
  package does not.
- `collab-inbox-hook`: the ids of the inbox events a session was told about, one small file per session in
  `~/.collab/inbox-hook`, removed after a week.
- `collab-watch-service`: its log and the watcher's, in `~/.collab/logs` (over 5 MB the log is renamed to
  `.log.1`). `install` also writes the task's definition to a temporary folder and removes it.

**Programs run**

- Only the commands you wrote in `watch.json`, without a shell. The ticket text goes to stdin only
  and never decides what runs.
- The one exception to "without a shell": on Windows, a command that resolves to a `.cmd` or `.bat`
  file runs through `%SystemRoot%\System32\cmd.exe` (by absolute path), and only for a bot with
  `"allowCmdShim": true`. Its arguments must then be plain (letters, digits and a few safe
  characters, no `%…%`), or the watcher refuses the config at start.
- `%SystemRoot%\System32\taskkill.exe` (Windows, by absolute path, without a shell) to end a run,
  with its child processes, when it passes its timeout and when you stop the watcher (Ctrl+C). It
  gets the run's environment without the run's key, so it holds no bot key. Elsewhere the watcher
  ends the run's process group with a signal and runs no program.
- The operating system's notification tool, by absolute path and without a shell. It gets your
  environment without any bot key (no `keyEnv` variable, no `COLLAB_BOT_KEY`, no value equal to a
  configured key), plus the notification text (a fixed sentence with one or more display ids) in
  two variables, `COLLAB_NOTIFY_TITLE` and `COLLAB_NOTIFY_BODY`:
  - Windows: `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` with a fixed
    script that reads them; the text is not on its command line.
  - macOS: `/usr/bin/osascript -l JavaScript` with a fixed script that reads them through
    `NSProcessInfo`; the text is not on its command line.
  - Linux and others: `notify-send`, found on an absolute `PATH` entry. It cannot read the
    environment, so it also gets the title and body as its last two arguments, after `--` (never
    read as options). Without `notify-send` the watcher logs that once and shows no notifications.

- `collab-watch-service` runs the watcher (`node` with this package's `watch.js`) and
  `claude auth status` for a configured `claude` program, without any bot key and never logging its
  output. On Windows, `install`, `status` and `uninstall` run `%SystemRoot%\System32\schtasks.exe`, and the
  task runs the service through `conhost.exe --headless`. Only your `install` command creates the task.

**Install**

- No install scripts (`preinstall`, `install`, `postinstall`, `prepare`). Nothing runs at install
  time.
- The package is readable JavaScript with source maps; it is not minified or obfuscated. This
  package's own code has no `eval`, no `new Function` and no code download. That statement does
  not cover its dependencies: the MCP SDK, `zod` and the packages they depend on are outside it.
  The SBOM attached to each GitHub release lists every one with the version that release was
  built and tested with; `npm install` resolves their ranges again, so your tree can differ. For
  example `ajv`, which the MCP SDK loads for JSON Schema validation, compiles schemas with
  `new Function`.

## Dependencies

| Package                     | Version  | Why                                                      |
| --------------------------- | -------- | -------------------------------------------------------- |
| `@modelcontextprotocol/sdk` | `1.32.2` | The MCP protocol and the stdio transport.                |
| `zod`                       | `4.6.7`  | Tool argument validation (also required by the MCP SDK). |

Both are pinned to exact versions; their own dependencies follow the ranges they declare, and the
SBOM of each release lists what those resolved to when it was built. A release is blocked by any
high or critical advisory (`pnpm audit --prod` and `npm audit` in the publish workflow).

## Verifying a release

Every release from `0.1.0` on is built and published from GitHub Actions (the mirror's
`publish.yml`) with npm trusted publishing and carries a provenance attestation that links the
package to the commit and workflow that built it. The only exception is `0.0.0`: a placeholder
that holds only `package.json`, a README and the license, no code, published once by hand to set
up trusted publishing, then deprecated; it has no provenance and nothing to run. To check the
registry signatures and the attestation, install the package in an empty folder and run
`npm audit signatures` there:

```sh
mkdir collab-mcp-verify && cd collab-mcp-verify
npm init -y
npm install @sunwai/collab-mcp
npm audit signatures
```

Each GitHub release of [Sunwai-Company/collab-mcp](https://github.com/Sunwai-Company/collab-mcp)
from `v0.1.0` on also carries the published tarball, a CycloneDX SBOM (`*.cdx.json`) and
`SHA256SUMS`. The tarball is the same file as on npm. To check both files, put them in one folder
with `SHA256SUMS` and run `sha256sum -c SHA256SUMS` there (on macOS:
`shasum -a 256 -c SHA256SUMS`). Download the SBOM and `SHA256SUMS` from the release page; for the
tarball, download it there too or fetch it from npm with `npm pack @sunwai/collab-mcp@<version>`.
To check only the files you downloaded, add `--ignore-missing`.

## Compatibility

| Package version | Minimum collab API                                               |
| --------------- | ---------------------------------------------------------------- |
| `0.6.x`         | The API with `/pages/{id}/fills/…` (January 2027).               |
| `0.5.x`         | The API with `/pages/{id}/rows` and `/query` (January 2027).     |
| `0.4.x`         | The API with `/pages/{id}/schedules` (January 2027).             |
| `0.3.x`         | The API with due dates and sub-tasks (January 2027).             |
| `0.2.x`         | The API with `/pages/…` (January 2027).                          |
| `0.1.x`         | The API with `POST /identity/bots/me/heartbeat` (December 2026). |

An older API answers the heartbeat with 404: the watcher logs it once and keeps working.

## Security

Please report vulnerabilities to `devop@sunwai.com`, not in public issues. See
[SECURITY.md](./SECURITY.md).

## License

MIT. See [LICENSE](./LICENSE).
