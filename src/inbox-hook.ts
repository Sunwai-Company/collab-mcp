#!/usr/bin/env node
// `collab-inbox-hook`: a Claude Code hook (SessionStart, UserPromptSubmit, Stop) that tells an open
// session about its bot's unread collab items, so nobody has to ask it to look. Reads the inbox
// only; marks nothing as read. A check that fails or takes over 8 seconds is reported and never
// holds the session up.

import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { apiBaseProblem, CollabClient } from './client.js';
import { DEFAULT_API_BASE } from './config.js';
import { inboxPath } from './routes.js';
import { HOOK_EVENTS, hookOutput, type HookEvent, type Unread } from './service/inboxHook.js';
import { apiErrorCode, botMe, inboxItems } from './shapes.js';
import { cleanLine } from './text.js';

const LIMIT_MS = 8_000;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

const USAGE = `Usage: collab-inbox-hook [--key-env <name>] [--api-base <url>]

A Claude Code hook for SessionStart, UserPromptSubmit and Stop: tells the session about its bot's
unread collab items. --key-env names the environment variable that holds the bot key (default
COLLAB_BOT_KEY).`;

const stateDir = (): string => join(homedir(), '.collab', 'inbox-hook');

function readSeen(file: string): Set<string> {
  try {
    const v: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return new Set(Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Saves what the session knows; removes the files of sessions idle for a week. */
function saveSeen(file: string, seen: string[]): void {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(file, JSON.stringify(seen));
  for (const name of readdirSync(stateDir())) {
    const f = join(stateDir(), name);
    if (Date.now() - statSync(f).mtimeMs > KEEP_MS) rmSync(f, { force: true });
  }
}

async function readUnread(client: CollabClient): Promise<Unread> {
  const me = await client.request('GET', '/identity/bots/me');
  if (!me.ok) throw new Error(`${me.status} ${apiErrorCode(me.body) ?? 'no answer'}`);
  const bot = botMe(me.body);
  const r = await client.request('GET', inboxPath(bot.companyId));
  if (!r.ok) throw new Error(`${r.status} ${apiErrorCode(r.body) ?? 'no answer'}`);
  const page = inboxItems(r.body);
  return { handle: cleanLine(bot.handle), items: page.items, more: page.cursor !== undefined };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'key-env': { type: 'string', default: 'COLLAB_BOT_KEY' },
      'api-base': { type: 'string', default: DEFAULT_API_BASE },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const raw = JSON.parse(readFileSync(0, 'utf8')) as Record<string, unknown>;
  const event = raw.hook_event_name as HookEvent;
  if (!HOOK_EVENTS.includes(event)) return;
  const session = typeof raw.session_id === 'string' ? raw.session_id : '';
  if (!/^[\w-]{1,64}$/.test(session)) throw new Error('no session id');

  const problem = apiBaseProblem(values['api-base']);
  if (problem !== null) throw new Error(`--api-base ${problem}`);
  const botKey = process.env[values['key-env']]?.trim();
  if (!botKey) throw new Error(`${values['key-env']} is not set`);

  const file = join(stateDir(), `${session}.json`);
  const unread = await readUnread(
    new CollabClient({ apiBase: values['api-base'], botKey, timeoutMs: 5_000 }),
  );
  const r = hookOutput(
    { event, stopHookActive: raw.stop_hook_active === true },
    unread,
    readSeen(file),
  );
  // Saved first: a stop must not be held again for the same items.
  saveSeen(file, r.seen);
  if (r.output !== null) console.log(JSON.stringify(r.output));
}

function failed(why: string): void {
  console.log(JSON.stringify({ systemMessage: `collab 收件匣沒有查到（${why}），請自己看一次。` }));
}

const limit = setTimeout(() => {
  failed('逾時');
  process.exit(0);
}, LIMIT_MS);
main()
  .catch((err: unknown) => failed(cleanLine(err instanceof Error ? err.message : String(err))))
  .finally(() => clearTimeout(limit));
