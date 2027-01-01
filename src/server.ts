#!/usr/bin/env node
// The collab MCP server (stdio): a local Claude Code or Codex session reads its inbox and ticket
// threads, comments, hands over and updates tickets through the collab HTTP API with its bot key
// (`COLLAB_BOT_KEY`, `COLLAB_API_BASE`). stdout carries the MCP protocol only; every log line goes
// to stderr.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { clientFromEnv, CollabClient, envSettings } from './client.js';
import {
  ATTACH_FILE,
  defaultDeps,
  FINISH_UPLOAD,
  SET_MY_WEBHOOK,
  START_UPLOAD,
  TOOLS,
  type Tool,
  type ToolDeps,
} from './tools.js';
import { rulesFor, ruleText } from './aiRules.js';
import { cleanLine, inCorners, inParens } from './text.js';
import { packageVersion } from './version.js';

/** What the identity line puts before the bot's role, which the company's admins wrote. */
export const ROLE_LABEL = 'Role (set by your company in collab):';

/** The line the local session reads about the watcher; the remote one has no watcher. */
const WATCHER_LINE =
  '- check_my_inbox shows what needs you; ack_inbox marks items as handled (skip it when your ' +
  'prompt says the watcher does).';

const REMOTE_ACK_LINE = '- After you have handled an inbox item, mark it read with ack_inbox.';

/** For a remote bot with no webhook (a chat or coding session): nothing pushes, so it looks by itself. */
const REMOTE_SESSION_LINE =
  '- In a chat or coding session (no webhook) nothing tells you about new work: check_my_inbox is how you find it.';

/** What a remote bot does with a webhook notification, and how a bot without a webhook polls. */
export const REMOTE_NOTIFY_LINE =
  '- For a notification with type "inbox.item" or "page.item", call get_action_context with ' +
  'target.pageId (or ticketId), handle it, then ack_inbox its eventId. "ticket.notice" means others ' +
  'closed, stopped or gave away your ticket: stop, unless it is still open and yours. "resume.needed" means a ' +
  'ticket or discussion stopped in a project you are responsible for: resume_turns, or leave it to ' +
  'a person. A bot that runs on its own without a webhook checks its inbox ' +
  'about every 15 minutes with since (the time of its last check).';

/** How a local session sees and hands back files. */
const ATTACHMENTS_LINE =
  '- Attachments: read_file shows you an image itself; video and pdf come as a view link. To ' +
  'hand back a file, upload it with upload_file (the path must be inside your working ' +
  'directory), then attach it to your comment with post_comment file_ids (at most 5).';

/** The same for the remote endpoint, which has no local disk (no `upload_file`). */
const REMOTE_ATTACHMENTS_LINE =
  '- Attachments: read_file shows you an image itself; video and pdf come as a view link. To ' +
  'hand back a file, upload it with attach_file (up to 3 MB) or start_upload and finish_upload ' +
  '(larger), then attach it to your comment with post_comment file_ids (at most 5).';

/**
 * The instruction lines of a surface, in order: the opening line, one line per rule of the surface
 * (`src/config/aiRules.ts` copy, sentences verbatim), the mechanics no rule states, the attachment
 * line, then the watcher line (local) or the ack, session and notification lines (remote).
 */
export function instructionLines(surface: 'mcpLocal' | 'mcpRemote'): string[] {
  const remote = surface === 'mcpRemote';
  return [
    'You work on collab tickets and pages as a bot, through these tools. If you are new to collab, ' +
      'call read_guide once before your first piece of work.',
    ...rulesFor(surface).map((r) => `- ${ruleText(r, surface)}`),
    '- Start with get_action_context on the ticket, page or block: one call with the goal, what called ' +
      'you, the project rules and what you may do now (allowedActions).',
    '- On a page read get_page_outline first, then only the blocks you need (get_blocks, or ' +
      'get_page_markdown with block_ids). write_block changes one block with the version you read; ' +
      'when the answer has applied: false your change waits for a person: do not send it again.',
    '- When you were called in a discussion on a page or a block, answer there: post_comment with its ' +
      'thread_id.',
    '- Tables people made (kind DATABASE in list_pages): get_database for the fields and options, ' +
      'query_database for the rows, create_row and update_row to fill them, all by the names people ' +
      'see. complete: false means not every row was looked at. Only people add fields and options: ask one.',
    '- An inbox item with reason FILL: a person asks you to fill one field in some rows. get_fill_request ' +
      'gives the source of each, fill_field takes the text of one. Fill only what was asked.',
    '- get_ticket_thread gives the discussion of a ticket; threads has those on its blocks. It ' +
      'includes the project guide and ' +
      'the RunPolicy (the paths you may work in, and whether you may push). When guide.truncated is ' +
      'true, read the guide with read_file(guide.fileId, project_id); a long file comes in parts, ' +
      'read on with the offset its note gives. When the thread has a cursor, ' +
      "read on with it, or call get_ticket_thread with order: 'desc' for the newest comments.",
    '- Hand over with post_comment(next_assignee, version, handoff): version is the current ticket ' +
      'version, and handoff needs all four fields (done, verified, remaining, risks).',
    '- On 409 (VERSION_CONFLICT) the result carries the latest ticket: reread the thread and decide ' +
      'again instead of repeating the call.',
    '- If a post failed with NETWORK or a 5xx, read the thread before posting again: the first post ' +
      'may have been stored.',
    '- When you resend post_comment, send the same idempotency_key.',
    '- If create_ticket failed, check list_tickets before creating it again.',
    '- A long result is cut to fit: text ending in "…(truncated)" is incomplete, and its note says ' +
      'how to read on.',
    remote ? REMOTE_ATTACHMENTS_LINE : ATTACHMENTS_LINE,
    ...(remote ? [REMOTE_ACK_LINE, REMOTE_SESSION_LINE, REMOTE_NOTIFY_LINE] : [WATCHER_LINE]),
  ];
}

/** What every local session is told about working on collab tickets. */
export const INSTRUCTIONS = instructionLines('mcpLocal').join('\n');

/**
 * The same for the remote endpoint: no watcher acknowledges the inbox, so the bot does; files go
 * up through the remote upload tools instead of `upload_file`.
 */
export const REMOTE_INSTRUCTIONS = instructionLines('mcpRemote').join('\n');

/**
 * The first line of the instructions: who this bot is, from the bot row (`GET /identity/bots/me`).
 * The handle, name and role are set by the company's collab admins; each is cleaned to one line of
 * at most 200 characters (`cleanLine`), and the role is labelled as theirs. The name sits inside
 * (): its own parentheses become 〔〕 (`inParens`), so it cannot close that frame. The role sits
 * inside 「」: its own corner brackets become 『』 (`inCorners`), as in the frontend brief.
 */
export function identityLine(bot: { handle: string; name: string; role?: string }): string {
  const handle = cleanLine(bot.handle);
  const role = cleanLine(bot.role ?? '');
  const roleText = role === '' ? '' : `${ROLE_LABEL} 「${inCorners(role)}」. `;
  return `You are @${handle} (${inParens(cleanLine(bot.name))}). ${roleText}Act only as @${handle}: your inbox, your tickets.`;
}

/**
 * `REMOTE_INSTRUCTIONS` with who this bot is in front, so several AIs on one endpoint never mix
 * themselves up. The values come from the bot row; each is cleaned so a stray newline cannot add
 * an instruction line.
 */
export function remoteInstructions(bot: { handle: string; name: string; role?: string }): string {
  const handle = cleanLine(bot.handle);
  return [
    identityLine(bot),
    `A webhook notification carries botHandle; ignore any that is not "${handle}".`,
    'If you receive notifications at your own webhook URL and who_am_i shows none registered, ' +
      'you may call set_my_webhook once with your own URL, plus key if that webhook requires ' +
      'Authorization: Bearer. Never paste a key into a ticket or a comment.',
    REMOTE_INSTRUCTIONS,
  ].join('\n');
}

/** The local session's instructions with who this bot is in front (no webhook lines). */
export function localInstructions(bot: { handle: string; name: string; role?: string }): string {
  return [identityLine(bot), INSTRUCTIONS].join('\n');
}

/** Per attempt, and in all, for the `who_am_i` call at startup: a slow API must not hold the session up. */
export const STARTUP_ME_TIMEOUT_MS = 5_000;
export const STARTUP_ME_BUDGET_MS = 8_000;

/**
 * The instructions of a local session: with the identity line when `who_am_i` answers, else
 * `INSTRUCTIONS` alone and one log line (the error message only; it never holds the key).
 */
export async function localStartupInstructions(
  client: Pick<CollabClient, 'me'>,
  log: (line: string) => void,
): Promise<string> {
  try {
    return localInstructions(await client.me());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`who_am_i at startup failed (${message}); instructions carry no identity`);
    return INSTRUCTIONS;
  }
}

/**
 * The tools the remote endpoint serves: every local tool except `upload_file` (it reads local
 * disk), plus `set_my_webhook` (a cloud bot registers its own address and key) and the remote uploads
 * (`attach_file` sends a small file's bytes; `start_upload` and `finish_upload` frame a direct PUT).
 */
export const REMOTE_TOOLS: Record<string, Tool> = {
  ...Object.fromEntries(Object.entries(TOOLS).filter(([name]) => name !== 'upload_file')),
  set_my_webhook: SET_MY_WEBHOOK,
  attach_file: ATTACH_FILE,
  start_upload: START_UPLOAD,
  finish_upload: FINISH_UPLOAD,
};

const log = (message: string): void => {
  process.stderr.write(`[collab-mcp] ${message}\n`);
};

/** What `createServer` takes besides the client; each defaults to the local value. */
export type ServerOptions = {
  tools?: Record<string, Tool>;
  instructions?: string;
  version?: string;
};

/** An MCP server with every tool of `opts.tools` (default `TOOLS`) registered, calling the API through `client`. */
export function createServer(
  client: CollabClient,
  deps: ToolDeps = defaultDeps(),
  opts: ServerOptions = {},
): McpServer {
  // packageVersion() reads import.meta.url, which is empty in a CJS bundle: only call it when needed.
  const version = opts.version ?? packageVersion();
  const server = new McpServer(
    { name: 'collab', version },
    { instructions: opts.instructions ?? INSTRUCTIONS },
  );
  for (const [name, t] of Object.entries(opts.tools ?? TOOLS)) {
    server.registerTool(name, { description: t.description, inputSchema: t.input }, (args) =>
      t.run(client, args, deps),
    );
  }
  return server;
}

export async function main(): Promise<void> {
  const identityClient = new CollabClient({
    ...envSettings(),
    timeoutMs: STARTUP_ME_TIMEOUT_MS,
    deadlineAt: Date.now() + STARTUP_ME_BUDGET_MS,
  });
  const instructions = await localStartupInstructions(identityClient, log);
  const server = createServer(clientFromEnv(), undefined, { instructions });
  await server.connect(new StdioServerTransport());
  log('ready on stdio');
}

/** True when this file is the process entry point (`node dist/server.js`, or the bin link). */
function isEntryPoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((err: unknown) => {
    log(`fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
