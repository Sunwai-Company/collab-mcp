// The tools for projects, tickets, the inbox and files, and with `PAGE_TOOLS`, `SCHEDULE_TOOLS`,
// `TABLE_TOOLS` and `FILL_TOOLS` all that `collab-mcp` registers. The remote endpoint serves the same without `upload_file`, plus the four at the end of
// this file (`set_my_webhook`, `attach_file`, `start_upload`, `finish_upload`). Each one validates
// its arguments (ids before any request, so nothing an agent passes reaches a URL unchecked), calls
// the HTTP API through `CollabClient`, and returns the server's JSON as text: a refused call comes
// back verbatim with `isError`, so a 409 carries the latest ticket and the model rereads. The company
// id is the bot's own (`client.me()`); handles are normalized before sending (decision 18).

import { randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { ApiResult, CollabClient } from './client.js';
import {
  FILE_NAME_MAX,
  FILE_TYPES,
  INLINE_MAX_BYTES,
  kindOf,
  MEDIA_MAX_BYTES,
  maxBytesFor,
  PAGE_FILE_TYPES,
  PRIORITIES,
  SENT_STOP_CODES,
  TEXT_MAX_BYTES,
  UPLOAD_EXTENSIONS,
  type FileKind,
  type FileTypes,
} from './config.js';
import { FILL_TOOLS } from './fillTools.js';
import { BOT_GUIDE, GUIDE_HINT } from './guide.js';
import { fileTextPart, PAGE_TOOLS } from './pageTools.js';
import { SCHEDULE_TOOLS } from './scheduleTools.js';
import { TABLE_TOOLS } from './tableTools.js';
import {
  commentsPath,
  companyPath,
  companySettingsPath,
  confirmPath,
  docContentPath,
  docPath,
  docsPath,
  inboxAckPath,
  inboxPath,
  ME_PATH,
  MY_WEBHOOK_PATH,
  pageCommentsPath,
  pageFileConfirmPath,
  pageFilePath,
  pageFilesPath,
  participantsPath,
  projectPath,
  projectSettingsPath,
  projectsPath,
  threadPath,
  ticketFileContentPath,
  ticketFilePath,
  ticketFilesPath,
  ticketPath,
  ticketsPath,
} from './routes.js';
import { compactTicketList, fileGet, uploadTicket } from './shapes.js';
import {
  ArgumentError,
  blockId,
  changed,
  closing,
  companyId,
  cursor,
  decisionOptions,
  defined,
  dueDate,
  dueOf,
  errorMessage,
  handle,
  handoff,
  id,
  inboxEventId,
  ISO_MS,
  keyOf,
  labels,
  linkedRefs,
  linksOf,
  MAIN_THREAD,
  maxTurns,
  normalizeHandle,
  optionsOf,
  pageId,
  pageOrTicket,
  projectId,
  said,
  settingsResult,
  status,
  statusOrName,
  subtaskChanges,
  subtasksOf,
  text,
  threadId,
  threadOf,
  ticketId,
  tool,
  toolResult,
  version,
  type Tool,
  type ToolDeps,
  type ToolResult,
} from './toolBase.js';

const botEditMode = z.enum(['PROPOSAL_DIFF', 'DIRECT_WRITE_MARKED']).nullable().optional();

export { normalizeHandle, toolResult, type Tool, type ToolDeps, type ToolResult };

// ---- upload -------------------------------------------------------------------------------------

/** `p` is `root` or inside it (both absolute). */
function inside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Where a file goes: a ticket or a page, its routes, and the types it takes. */
type FileHome = {
  uploads: string;
  confirm: (fid: string) => string;
  types: FileTypes;
  /** The argument that names it, for `finish_upload`. */
  arg: 'ticket_id' | 'page_id';
};

function homeOf(a: { ticket_id?: string; page_id?: string }): FileHome {
  if ((a.ticket_id === undefined) === (a.page_id === undefined)) {
    throw new ArgumentError('pass exactly one of ticket_id and page_id');
  }
  if (a.ticket_id !== undefined) {
    const tid = id('tk', a.ticket_id);
    const confirm = (fid: string) => confirmPath(tid, fid);
    return { uploads: ticketFilesPath(tid), confirm, types: FILE_TYPES, arg: 'ticket_id' };
  }
  const page = pageOrTicket(a.page_id!);
  const confirm = (fid: string) => pageFileConfirmPath(page, fid);
  return { uploads: pageFilesPath(page), confirm, types: PAGE_FILE_TYPES, arg: 'page_id' };
}

/** The two arguments of every upload. */
const HOME = {
  ticket_id: ticketId.optional(),
  page_id: pageId.optional().describe('Instead of ticket_id: a page (pg_…) you may change'),
};

/** The content type and kind of `fileName`, by extension; its length is checked too. */
function typeOf(
  fileName: string,
  types: FileTypes = FILE_TYPES,
): { contentType: string; kind: FileKind } {
  const ext = extname(fileName).toLowerCase();
  if (!Object.hasOwn(types, ext)) {
    throw new ArgumentError(`only ${Object.keys(types).join(', ')} files can be uploaded`);
  }
  if ([...fileName].length > FILE_NAME_MAX) {
    throw new ArgumentError(`the file name is longer than ${FILE_NAME_MAX} characters`);
  }
  const { contentType, kind } = types[ext]!;
  return { contentType, kind };
}

/**
 * What the server would refuse, checked before anything is sent: the extension, the name length,
 * an empty file, the kind's size limit and, for text only, valid UTF-8.
 */
export function checkBytes(
  fileName: string,
  data: Uint8Array,
  types: FileTypes = FILE_TYPES,
): { contentType: string; kind: FileKind } {
  const type = typeOf(fileName, types);
  if (data.byteLength === 0) throw new ArgumentError('the file is empty');
  const max = maxBytesFor(type.kind);
  if (data.byteLength > max) throw new ArgumentError(`the file is larger than ${max} bytes`);
  if (type.kind === 'TEXT') {
    try {
      utf8.decode(data);
    } catch {
      throw new ArgumentError('the file is not valid UTF-8');
    }
  }
  return type;
}

async function readLocal(deps: ToolDeps, p: string, maxBytes: number): Promise<Uint8Array> {
  try {
    return await deps.readFile(p, maxBytes);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    const why = code === 'ENOENT' ? 'no such file' : errorMessage(err);
    throw new ArgumentError(`cannot read the file: ${why}`);
  }
}

/** POST the confirm; a repeated confirm is idempotent (READY → 200), so a 5xx or NETWORK is tried once more. */
async function confirmUpload(client: CollabClient, confirm: string): Promise<ToolResult> {
  let done = await client.request('POST', confirm);
  if (!done.ok && (done.status === 0 || done.status >= 500)) {
    done = await client.request('POST', confirm);
  }
  return toolResult(done);
}

/** Request an upload, PUT the bytes to the presigned URL, confirm: the confirm's answer. */
async function uploadBytes(
  client: CollabClient,
  home: FileHome,
  fileName: string,
  contentType: string,
  data: Uint8Array,
): Promise<ToolResult> {
  const req = await client.request('POST', home.uploads, {
    fileName,
    sizeBytes: data.byteLength,
    contentType,
  });
  if (!req.ok) return toolResult(req);
  const up = uploadTicket(req.body);
  const put = await client.putPresigned(up.url, up.headers, data);
  if (!put.ok) return toolResult(put);
  return confirmUpload(client, home.confirm(up.fileId));
}

async function uploadFile(
  client: CollabClient,
  args: { path: string; ticket_id?: string; page_id?: string },
  deps: ToolDeps,
): Promise<ToolResult> {
  const home = homeOf(args);
  const root = resolve(deps.cwd());
  const abs = resolve(root, args.path);
  if (abs === root || !inside(root, abs)) {
    throw new ArgumentError(
      'path must be a file inside the upload root (COLLAB_UPLOAD_ROOT or the working directory)',
    );
  }
  const fileName = basename(abs);
  // One byte past the kind's limit is enough to see a file is too large.
  const data = await readLocal(deps, abs, maxBytesFor(typeOf(fileName, home.types).kind) + 1);
  const { contentType } = checkBytes(fileName, data, home.types);
  return uploadBytes(client, home, fileName, contentType, data);
}

// ---- read_file ----------------------------------------------------------------------------------

/**
 * The `{ file, content }` body from character `offset` on, with `offset` added; as is for offset 0
 * or a refused call. An offset inside a surrogate pair starts at the whole pair.
 */
function fromOffset(r: ApiResult, offset: number): ApiResult {
  if (!r.ok || offset === 0) return r;
  const b = r.body as { content?: unknown } | null;
  if (typeof b !== 'object' || b === null || typeof b.content !== 'string') return r;
  let start = offset;
  const prev = b.content.charCodeAt(start - 1);
  if (start < b.content.length && prev >= 0xd800 && prev <= 0xdbff) start -= 1;
  return { ...r, body: { ...b, content: b.content.slice(start), offset: start } };
}

const VIEW_HINT = 'open view.url (valid until view.expiresAt)';
const DOWNLOAD_HINT = 'open download.url (valid until download.expiresAt)';

/**
 * `read_file` after the file row: text through `/content` (read on with `offset`); an image of at
 * most `INLINE_MAX_BYTES` with a view link as the image itself, after `{ file }`; anything else,
 * or an image whose fetch failed, as `{ file, view, download, note }` (not an error).
 */
async function readFile(
  client: CollabClient,
  metaPath: string,
  readText: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const meta = await client.request('GET', metaPath);
  if (!meta.ok) return toolResult(meta);
  const { file, download, view } = fileGet(meta.body);
  const kind = kindOf(file.contentType, PAGE_FILE_TYPES);
  // A type outside the table is left to the server's `/content` answer.
  if (kind === 'TEXT' || kind === null) {
    return readText();
  }
  let note: string;
  if (kind === 'IMAGE' && file.sizeBytes > INLINE_MAX_BYTES) {
    note = `this image is larger than ${INLINE_MAX_BYTES} bytes; ${VIEW_HINT}`;
  } else if (kind === 'IMAGE') {
    try {
      if (view === undefined) throw new Error('no view link');
      const bytes = await client.fetchBytes(view.url, INLINE_MAX_BYTES);
      const image = {
        type: 'image' as const,
        data: Buffer.from(bytes).toString('base64'),
        mimeType: file.contentType,
      };
      return { content: [...text({ file }), image] };
    } catch {
      const hint = view === undefined ? DOWNLOAD_HINT : VIEW_HINT;
      note = `the image could not be fetched; ${hint}`;
    }
  } else {
    const what = { PDF: 'a pdf', VIDEO: 'a video', OFFICE: 'an Office file', AUDIO: 'sound' }[kind];
    note = `this file is ${what}, not text; ${view === undefined ? DOWNLOAD_HINT : VIEW_HINT}`;
  }
  return { content: text(defined({ file, view, download, note })) };
}

// ---- the tools ----------------------------------------------------------------------------------

export const TOOLS: Record<string, Tool> = {
  list_projects: tool(
    "List the projects of this bot's company. Pass `cursor` from the previous page to read on.",
    { cursor },
    async (client, a) =>
      toolResult(await client.request('GET', projectsPath(await companyId(client), a.cursor))),
  ),

  list_tickets: tool(
    'List the tickets of a project, last changed first, optionally only one status. A page may be ' +
      'short or empty while a cursor follows: read on until there is none. Each row is a ' +
      'summary without body, scope, acceptance and closing (acceptanceCount says how many ' +
      "acceptance items there are): read a ticket's full text and acceptance with " +
      'get_ticket_thread. Pass `cursor` to read on; `limit` (1-100, default 50) sets the page size.',
    {
      project_id: projectId,
      status: status.optional(),
      cursor,
      limit: z.number().int().min(1).max(100).optional().describe('Tickets per page (1-100)'),
    },
    async (client, a) => {
      const pid = id('pj', a.project_id);
      const page = { cursor: a.cursor, limit: a.limit };
      const path = ticketsPath(await companyId(client), pid, a.status, page);
      const r = await client.request('GET', path);
      return toolResult(r.ok ? { ...r, body: compactTicketList(r.body) } : r);
    },
  ),

  get_ticket_thread: tool(
    'Read a ticket with its project (RunPolicy), the project guide, comments and files. Read it ' +
      'before acting. Comments are oldest first; when `cursor` is present, call again with it to ' +
      "read on, or use order: 'desc' for the newest. `files_cursor` pages the file list.",
    {
      ticket_id: ticketId,
      cursor: z.string().optional().describe('The `cursor` of the previous comments page'),
      order: z.enum(['asc', 'desc']).optional().describe('asc (default, oldest first) or desc'),
      files_cursor: z.string().optional().describe('The `filesCursor` of the previous page'),
    },
    async (client, a) => {
      const path = threadPath(id('tk', a.ticket_id), {
        cursor: a.cursor,
        order: a.order,
        filesCursor: a.files_cursor,
      });
      return toolResult(await client.request('GET', path));
    },
  ),

  create_ticket: tool(
    'Create a ticket in a project, optionally assigned to a handle, with a scope and acceptance ' +
      'items. Not retried: after a failure, check list_tickets before creating again.',
    {
      project_id: projectId,
      title: z.string(),
      body: z.string().describe('The ticket description (may be empty)'),
      assignee: handle.optional(),
      scope: z.string().optional(),
      acceptance: z.array(z.string()).optional().describe('What must hold to close the ticket'),
      labels,
      due_date: dueDate.optional(),
      priority: z.enum(PRIORITIES).optional(),
      blocked_by: z
        .array(z.string())
        .max(10)
        .optional()
        .describe(
          'Ids (tk_…) of tickets of this project that must be done first; until then no bot can start, send for review or close it',
        ),
      linked_refs: linkedRefs.optional(),
      subtasks: z
        .array(said())
        .max(100)
        .optional()
        .describe('The steps of the work, each at most 200 characters'),
    },
    async (client, a) => {
      const pid = id('pj', a.project_id);
      const payload = defined({
        title: a.title,
        body: a.body,
        assignee: a.assignee === undefined ? undefined : normalizeHandle(a.assignee),
        scope: a.scope,
        acceptance: a.acceptance,
        labels: a.labels,
        ...dueOf(a.due_date),
        priority: a.priority,
        blockedBy: a.blocked_by?.map((t) => id('tk', t)),
        linkedRefs: linksOf(a.linked_refs),
        subtasks: a.subtasks,
      });
      const path = ticketsPath(await companyId(client), pid);
      return toolResult(await client.request('POST', path, payload));
    },
  ),

  update_ticket: tool(
    'Change a ticket: status, assignee (null unassigns), hand-over, closing evidence. Only the ' +
      'assignee, or a bot responsible for the project, may change status or assignee (else 403 ' +
      'NOT_ASSIGNEE). Moving to NEEDS_HUMAN needs reason_code and a note or question. Closing ' +
      '(status DONE) needs one closing entry per acceptance item, each item copied word for word; ' +
      'a bot that set the scope or acceptance itself cannot close it. ' +
      'To hand over and change status together (for example REVIEW for a reviewer), send ' +
      'status, assignee and handoff in this one call: once you have handed over you are no ' +
      'longer the assignee and cannot change status. A 409 carries the latest ticket.',
    {
      ticket_id: ticketId,
      version,
      status: statusOrName.optional(),
      assignee: handle.nullable().optional(),
      handoff: handoff.optional(),
      closing: closing.optional(),
      reason_code: z
        .enum(SENT_STOP_CODES)
        .optional()
        .describe(
          'Why it moves to NEEDS_HUMAN. DECISION_REQUIRED and PERMISSION_REQUIRED wait for a person; a bot responsible for the project may settle MISSING_INFO, BLOCKED and CONFLICT_UNRESOLVED',
        ),
      needs_human_reason: z
        .enum(['BOT_BLOCKED', 'RUN_FAILED'])
        .optional()
        .describe('For runners: RUN_FAILED. Otherwise send reason_code'),
      note: z
        .string()
        .optional()
        .describe(
          'Why (stored as your comment). Only with NEEDS_HUMAN, or when you let a stopped ticket go on; otherwise use post_comment',
        ),
      question: z
        .string()
        .optional()
        .describe('With NEEDS_HUMAN: what a person must decide, at most 500 characters'),
      decision_options: decisionOptions,
      acceptance_evidence: z
        .array(z.object({ item_id: z.string(), evidence: said() }))
        .optional()
        .describe(
          'With DONE, instead of closing: evidence for each acceptance item by its id (itemId in get_action_context)',
        ),
      acceptance_checks: z
        .array(z.object({ item_id: z.string(), checked: z.boolean() }))
        .optional()
        .describe('Tick or untick acceptance items by id without closing the ticket'),
      scope: z.string().optional(),
      acceptance: z.array(z.string()).optional().describe('What must hold to close the ticket'),
      labels,
      subtasks: subtaskChanges.optional(),
    },
    async (client, a) => {
      const path = ticketPath(id('tk', a.ticket_id));
      const items = <T extends { item_id: string }>(list: T[] | undefined) =>
        list?.map(({ item_id: itemId, ...rest }) => ({ itemId, ...rest }));
      const payload = defined({
        version: a.version,
        status: a.status,
        assignee:
          a.assignee === undefined || a.assignee === null
            ? a.assignee
            : normalizeHandle(a.assignee),
        handoff: a.handoff,
        closing: a.closing,
        reasonCode: a.reason_code,
        needsHumanReason: a.needs_human_reason,
        note: a.note,
        question: a.question,
        decisionOptions: optionsOf(a.decision_options),
        acceptanceEvidence: items(a.acceptance_evidence),
        acceptanceChecks: items(a.acceptance_checks),
        scope: a.scope,
        acceptance: a.acceptance,
        labels: a.labels,
        subtasks: subtasksOf(a.subtasks),
      });
      return toolResult(await client.request('PATCH', path, payload));
    },
  ),

  post_comment: tool(
    'Comment on a ticket (ticket_id) or a page (page_id); answer in the discussion you were ' +
      'called in (thread_id), or start one on a block (block_id). To hand the ticket over, also send next_assignee, the current version ' +
      'and a handoff with all four fields (done, verified, remaining, risks). next_assignee hands ' +
      'over at once and keeps the status: to change status too (for example REVIEW), use ' +
      'update_ticket with status, assignee and handoff instead. A 409 carries the ' +
      'latest ticket: reread and decide. If a post failed with NETWORK or a 5xx, read the ' +
      'thread before posting again: the first post may have been stored. To repeat a post safely, ' +
      'retry with the same idempotency_key: it is stored once. To attach files, upload them ' +
      'first and pass their ids in file_ids. Each comment you post counts as one turn toward the ' +
      "project's maxTurns (get_ticket_thread project.maxTurns).",
    {
      ticket_id: ticketId.optional().describe('Ticket id (tk_…); this or page_id'),
      page_id: pageId.optional().describe('Page id (pg_…), instead of ticket_id'),
      thread_id: threadId.optional(),
      block_id: blockId.optional().describe('Start a discussion on this block (bk_…)'),
      content: z.string(),
      decision_options: decisionOptions.describe(
        'Up to 4 answers a person picks from; you are told which one was chosen. On your own ticket they stop it until then',
      ),
      next_assignee: handle.optional(),
      version: version.optional(),
      handoff: handoff.optional(),
      idempotency_key: z
        .string()
        .regex(/^[A-Za-z0-9:._-]{1,124}$/)
        .optional()
        .describe('Your own key (1-124 of A-Z a-z 0-9 : . _ -); reuse it when you retry this post'),
      file_ids: z
        .array(z.string())
        .min(1)
        .max(5)
        .optional()
        .describe('Ids (fl_…) of READY files of this ticket or page to attach, at most 5'),
    },
    async (client, a, deps) => {
      if ((a.ticket_id === undefined) === (a.page_id === undefined)) {
        throw new ArgumentError('pass exactly one of ticket_id and page_id');
      }
      if (a.thread_id && a.block_id) {
        throw new ArgumentError('pass thread_id or block_id, not both');
      }
      const thread = a.thread_id && threadOf(a.thread_id);
      const block = a.block_id && id('bk', a.block_id);
      const inside = (thread !== undefined && thread !== MAIN_THREAD) || block !== undefined;
      const onPage = a.ticket_id === undefined || inside;
      if (onPage && (a.next_assignee ?? a.version ?? a.handoff) !== undefined) {
        throw new ArgumentError(
          'hand a ticket over in its own discussion: ticket_id, no thread_id',
        );
      }
      const path =
        a.ticket_id === undefined
          ? pageCommentsPath(pageOrTicket(a.page_id!))
          : (inside ? pageCommentsPath : commentsPath)(id('tk', a.ticket_id));
      const fileIds = a.file_ids?.map((f) => id('fl', f));
      const payload = defined({
        content: a.content,
        threadId: onPage ? thread : undefined,
        blockId: block,
        decisionOptions: optionsOf(a.decision_options),
        nextAssignee: a.next_assignee === undefined ? undefined : normalizeHandle(a.next_assignee),
        version: a.version,
        handoff: a.handoff,
        fileIds,
        idempotencyKey: keyOf(a.idempotency_key ?? deps.newKey()),
      });
      return toolResult(await client.request('POST', path, payload, { retrySafe: true }));
    },
  ),

  check_my_inbox: tool(
    'List what needs this bot, newest first; only unread items; ack_inbox removes an item. reason: ' +
      'MENTION; ASSIGNED (also a hand-over); DECISION (a person decided what you asked); PROPOSAL ' +
      '(what became of your proposal); STATUS_CHANGED (others closed, stopped or gave away your ' +
      'ticket: stop, unless it is still open and yours); TURN_LIMIT (it stopped, and you may let it go on: ' +
      'resume_turns); FILL (a person asks you to fill a field of a table: get_fill_request with fill.databaseId and fill.fieldId). intent FYI: nothing to do. `paused`: you are stopped. Pass `cursor` to read on, `since` to list only items ' +
      'newer than that time.',
    {
      cursor,
      since: z
        .string()
        .regex(ISO_MS)
        .optional()
        .describe('Only items created after this time (ISO 8601 UTC with milliseconds)'),
    },
    async (client, a) =>
      toolResult(
        await client.request('GET', inboxPath(await companyId(client), a.cursor, a.since)),
      ),
  ),

  ack_inbox: tool(
    'Mark inbox items as read (1 to 25 event ids). Pass each eventId exactly as the inbox lists ' +
      'it: an item a comment made carries that message id (ms_…), any other item an ev_… id.',
    {
      event_ids: z
        .array(z.string())
        .min(1)
        .max(25)
        .describe('The eventId of each item (ev_… or ms_…)'),
    },
    async (client, a) => {
      const eventIds = a.event_ids.map(inboxEventId);
      const path = inboxAckPath(await companyId(client));
      return toolResult(await client.request('POST', path, { eventIds }));
    },
  ),

  who_am_i: tool(
    'Who you are in collab: your handle, name, role, projects, what you are responsible for ' +
      '(responsibleFor: the company, and which projects) and, for a cloud bot, the webhook ' +
      'registered for you. New to collab? Call read_guide once.',
    {},
    // Fresh on every call (not the cached `me()`): the role and the webhook can change.
    async (client) => {
      const r = await client.request('GET', ME_PATH);
      return toolResult(r.ok ? { ...r, body: { ...(r.body as object), guide: GUIDE_HINT } } : r);
    },
  ),

  read_guide: tool(
    'How to work in collab, for a bot that is new here: tickets and who moves them, hand-overs, ' +
      'mentions, the inbox, the turn limit, when to stop for a person, files, where you may run, ' +
      'roles, and how to close a ticket. Markdown; read only, always the same. Read it once, before ' +
      'your first piece of work.',
    {},
    async () => ({ content: [{ type: 'text', text: BOT_GUIDE }] }),
  ),

  get_project_settings: tool(
    'Read the settings of a project: name, description, turn limit, run scope and time zone, who is ' +
      'responsible for it, what you may change (mayChange) and, if you are responsible, the ' +
      'latest changes and a run scope that waits for approval.',
    { project_id: projectId },
    async (client, a) => {
      const pid = id('pj', a.project_id);
      return toolResult(
        await client.request('GET', projectSettingsPath(await companyId(client), pid)),
      );
    },
  ),

  update_project_settings: tool(
    'Change the settings of a project you are responsible for, its time zone too (else 403 ' +
      'NOT_RESPONSIBLE, with whom to ask); send only what changes. A run scope wider than an Owner ' +
      'or Admin has confirmed is not in force yet: the answer has pending: true and says who can approve it.',
    {
      project_id: projectId,
      name: said().optional(),
      description: z.string().optional(),
      max_turns: maxTurns,
      run_policy: z
        .object({ paths: z.array(z.string()), allow_push: z.boolean() })
        .nullable()
        .optional()
        .describe('The folders local agents may work in, and whether they may push; null: none'),
      bot_edit_mode: botEditMode.describe(
        'PROPOSAL_DIFF: a person decides about each change a bot makes to a page. DIRECT_WRITE_MARKED: it is written at once and marked. null: the default',
      ),
      scope_lock: z
        .boolean()
        .optional()
        .describe('true: a bot changes only the blocks people gave it, and its own'),
      timezone: z
        .string()
        .nullable()
        .optional()
        .describe("The zone of its dates: an IANA name such as Asia/Taipei; null: the company's"),
      reason: z
        .string()
        .optional()
        .describe('Why the run scope must be wider, for who approves it'),
    },
    async (client, a) => {
      const pid = id('pj', a.project_id);
      const changes = changed({
        name: a.name,
        description: a.description,
        maxTurns: a.max_turns,
        runPolicy: a.run_policy && {
          paths: a.run_policy.paths,
          allowPush: a.run_policy.allow_push,
        },
        botEditMode: a.bot_edit_mode,
        scopeLock: a.scope_lock,
        timezone: a.timezone,
      });
      const path = projectPath(await companyId(client), pid);
      const payload = defined({ ...changes, reason: a.reason });
      return settingsResult(await client.request('PATCH', path, payload));
    },
  ),

  get_company_settings: tool(
    'Read the settings of your company: name, colors, time zone and what a new project starts ' +
      'with, who is responsible for the company, what you may change (mayChange) and, if you are ' +
      'responsible, the latest changes.',
    {},
    async (client) =>
      toolResult(await client.request('GET', companySettingsPath(await companyId(client)))),
  ),

  update_company_settings: tool(
    'Change the settings of your company, when you are responsible for it (else 403 ' +
      'NOT_RESPONSIBLE, with whom to ask); send only what changes.',
    {
      name: said().optional(),
      palette: z.enum(['rose', 'dawn', 'jade', 'wisteria', 'graphite']).optional(),
      theme: z.enum(['system', 'light', 'dark']).optional(),
      timezone: z
        .string()
        .nullable()
        .optional()
        .describe('An IANA name such as Asia/Taipei; null: the default'),
      new_project_max_turns: maxTurns,
      new_project_bot_edit_mode: botEditMode.describe('What a new project starts with'),
    },
    async (client, a) => {
      const defaults = defined({
        maxTurns: a.new_project_max_turns,
        botEditMode: a.new_project_bot_edit_mode,
      });
      const payload = changed({
        name: a.name,
        palette: a.palette,
        theme: a.theme,
        timezone: a.timezone,
        projectDefaults: Object.keys(defaults).length > 0 ? defaults : undefined,
      });
      return toolResult(
        await client.request('PATCH', companyPath(await companyId(client)), payload),
      );
    },
  ),

  list_participants: tool(
    'List the members and bots of a project, with their handles.',
    { project_id: projectId },
    async (client, a) => {
      const pid = id('pj', a.project_id);
      return toolResult(
        await client.request('GET', participantsPath(await companyId(client), pid)),
      );
    },
  ),

  list_project_docs: tool(
    'List the documents of a project (guideFileId names the project guide). Pass `cursor` to read on.',
    { project_id: projectId, cursor },
    async (client, a) => {
      const pid = id('pj', a.project_id);
      return toolResult(
        await client.request('GET', docsPath(await companyId(client), pid, a.cursor)),
      );
    },
  ),

  read_file: tool(
    'Read a file: a ticket attachment (with ticket_id), a file on a page (with page_id) or a ' +
      'project document such as the guide (with project_id). Pass exactly one of the three. Text comes as text; a long file comes in ' +
      'parts: the note says which offset to read on from. An image of at most 3145728 bytes ' +
      'comes as the image itself; a larger image, a video or a pdf comes as its details and a ' +
      'view link to open.',
    {
      file_id: z.string().describe('File id (fl_…)'),
      ticket_id: ticketId.optional(),
      project_id: projectId.optional(),
      page_id: pageId.optional(),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('The character to start at (default 0), from the note of the previous part'),
    },
    async (client, a) => {
      if ([a.ticket_id, a.project_id, a.page_id].filter((v) => v !== undefined).length !== 1) {
        throw new ArgumentError('pass exactly one of ticket_id, page_id and project_id');
      }
      const fid = id('fl', a.file_id);
      const from = a.offset ?? 0;
      const textAt = (path: string) => async () =>
        toolResult(fromOffset(await client.request('GET', path), from));
      if (a.page_id !== undefined) {
        const at = { pageId: pageOrTicket(a.page_id), fileId: fid };
        return readFile(client, pageFilePath(at.pageId, fid), () =>
          fileTextPart(client, { ...at, from }, (content, next) => ({
            content,
            offset: from,
            nextOffset: next,
            ...(next !== null && { note: `Not all of it: read on with offset: ${next}.` }),
          })),
        );
      }
      if (a.ticket_id !== undefined) {
        const tid = id('tk', a.ticket_id);
        return readFile(client, ticketFilePath(tid, fid), textAt(ticketFileContentPath(tid, fid)));
      }
      const pid = id('pj', a.project_id!); // before `me()`: a bad id sends nothing
      const cid = await companyId(client);
      return readFile(client, docPath(cid, pid, fid), textAt(docContentPath(cid, pid, fid)));
    },
  ),

  upload_file: tool(
    `Attach a local file to a ticket or a page: ${UPLOAD_EXTENSIONS.join(', ')}; a page (page_id) ` +
      'also takes .csv, .json, .docx, .xlsx, .pptx, .mp3 and .m4a. ' +
      `Text must be valid UTF-8 ` +
      `and at most ${TEXT_MAX_BYTES} bytes; images, video and pdf at most ${MEDIA_MAX_BYTES} ` +
      `bytes; a file name of at most ${FILE_NAME_MAX} characters. The path must be inside the ` +
      'working directory (or COLLAB_UPLOAD_ROOT). Then attach it to a comment with post_comment ' +
      'file_ids.',
    {
      path: z.string().describe('Path of the file, relative to the working directory'),
      ...HOME,
    },
    uploadFile,
  ),

  ...PAGE_TOOLS,
  ...SCHEDULE_TOOLS,
  ...TABLE_TOOLS,
  ...FILL_TOOLS,
};

// ---- default dependencies -----------------------------------------------------------------------

/** The file system calls `defaultDeps().readFile` makes (replaced in tests). */
export type FsOps = Pick<typeof fsp, 'realpath' | 'lstat' | 'open'>;

const sameFile = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }): boolean =>
  a.dev === b.dev && a.ino === b.ino;

/**
 * The real dependencies: random UUID keys, the upload root `COLLAB_UPLOAD_ROOT` (else the process
 * working directory), and a file reader that:
 * - follows symlinks and junctions only to files still inside that root (`realpath`),
 * - reads only a regular file, and only the one it checked: `lstat` before `open` and `fstat`
 *   after must name the same file (device and inode), so a swap in between is refused,
 * - reads at most `maxBytes` bytes, into a buffer of `min(maxBytes, size + 1)` (the `+ 1` sees a
 *   file that grew after `fstat`).
 */
export function defaultDeps(env: NodeJS.ProcessEnv = process.env, fs: FsOps = fsp): ToolDeps {
  const cwd = () => env.COLLAB_UPLOAD_ROOT?.trim() || process.cwd();
  return {
    newKey: () => randomUUID(),
    cwd,
    async readFile(p, maxBytes) {
      const root = await fs.realpath(resolve(cwd()));
      const real = await fs.realpath(p);
      if (!inside(root, real)) throw new Error('the file is outside the upload root');
      const before = await fs.lstat(real, { bigint: true });
      if (!before.isFile()) throw new Error('not a regular file');
      const fh = await fs.open(real, 'r');
      try {
        const after = await fh.stat({ bigint: true });
        if (!after.isFile() || !sameFile(before, after)) {
          throw new Error('the file changed while it was opened');
        }
        const buf = new Uint8Array(Math.min(maxBytes, Number(after.size) + 1));
        let n = 0;
        while (n < buf.length) {
          const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
          if (bytesRead === 0) break;
          n += bytesRead;
        }
        return buf.subarray(0, n);
      } finally {
        await fh.close();
      }
    },
  };
}

/**
 * Remote-only: served by the collab API's remote MCP endpoint, never by this package's
 * `collab-mcp` (it is not in `TOOLS`, which is all `collab-mcp` registers). A cloud bot registers
 * where it receives its notifications, and optionally the Bearer key that receiver wants as
 * `Authorization: Bearer` (a Grok Bot routine shows one next to its webhook URL): `key` is sent as
 * `bearerToken`. The server checks the caller is a cloud bot, the URL, the key and any clash with
 * another AI; it only ever changes the caller's own bot. Its answer (including a 4xx or 409 body)
 * comes back verbatim, and it never holds the key: the tool result has `hasBearer` only. Any other
 * argument is dropped by the schema before anything is sent.
 */
export const SET_MY_WEBHOOK: Tool = tool(
  'Register the https address where YOU receive collab notifications. Use your own address only. ' +
    "Only the first one: a person changes it later, on the bot's page in collab. " +
    'key: only if your receiver requires Authorization: Bearer, the Bearer key of your own ' +
    'webhook routine (for example the key a Grok Bot routine shows next to its webhook URL). ' +
    'collab stores it for its notifications to you and never shows it back. ' +
    'Without key the first address has no key; the same url sent again keeps its key. Never paste a key into a ticket or a comment.',
  {
    url: z.string().url(),
    key: z
      .string()
      .optional()
      .describe(
        'The Bearer key of your own webhook routine, if it requires one; sent as bearerToken, never shown back',
      ),
  },
  async (client, a) =>
    toolResult(
      await client.request('PUT', MY_WEBHOOK_PATH, defined({ url: a.url, bearerToken: a.key })),
    ),
);

/** Exactly base64 (standard alphabet, padded): the length is checked apart, a multiple of 4. */
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** ASCII whitespace, which encoders put in base64 (GNU `base64` and MIME wrap at 76 columns). */
const ASCII_SPACE_RE = /[\t\n\v\f\r ]+/g;

/** The longest base64 text that can decode to at most `INLINE_MAX_BYTES`. */
const INLINE_MAX_BASE64 = Math.ceil(INLINE_MAX_BYTES / 3) * 4;

/**
 * Remote only: a cloud bot has no local disk, so it sends a small file's bytes as base64 and the
 * endpoint requests, PUTs and confirms it (at most `INLINE_MAX_BYTES`, so it fits a Lambda).
 */
export const ATTACH_FILE: Tool = tool(
  'Attach a file to a ticket or a page by sending its bytes as base64: text (.txt, .md, ' +
    '.markdown), images (.png, .jpg, .jpeg, .gif, .webp), video (.mp4, .webm, .mov) or .pdf; a ' +
    'page (page_id) also takes .csv, .json, .docx, .xlsx, .pptx, .mp3 and .m4a. At most 3145728 bytes after decoding. For a larger file use start_upload, then finish_upload. ' +
    'Then attach it to a comment with post_comment file_ids.',
  {
    ...HOME,
    file_name: z.string().describe('The file name, with its extension'),
    content_base64: z.string().describe('The file bytes, base64-encoded'),
  },
  async (client, a) => {
    const home = homeOf(a);
    // Line breaks, spaces and tabs are dropped first; the cap is on what is left.
    const b64 = a.content_base64.replace(ASCII_SPACE_RE, '');
    const tooLarge = `the file is larger than ${INLINE_MAX_BYTES} bytes; use start_upload`;
    if (b64.length > INLINE_MAX_BASE64) throw new ArgumentError(tooLarge);
    if (b64.length % 4 !== 0 || !BASE64_RE.test(b64)) {
      throw new ArgumentError(
        'content_base64 must be standard base64 (A–Z a–z 0–9 + /, = padding)',
      );
    }
    const data = Buffer.from(b64, 'base64');
    if (data.byteLength > INLINE_MAX_BYTES) throw new ArgumentError(tooLarge);
    const { contentType } = checkBytes(a.file_name, data, home.types);
    return uploadBytes(client, home, a.file_name, contentType, data);
  },
);

/**
 * Remote only: a larger file goes straight from the bot to S3. This asks for the presigned PUT and
 * says how to make it; `finish_upload` confirms.
 */
export const START_UPLOAD: Tool = tool(
  'Start uploading a larger file to a ticket or a page (images, video and pdf up to 52428800 bytes; text up ' +
    'to 2097152): returns an upload URL. PUT the bytes there with exactly the returned headers, ' +
    'then call finish_upload.',
  {
    ...HOME,
    file_name: z.string().describe('The file name, with its extension'),
    size_bytes: z.number().int().min(1).describe('The exact size of the file in bytes'),
  },
  async (client, a) => {
    const home = homeOf(a);
    const { contentType, kind } = typeOf(a.file_name, home.types);
    const max = maxBytesFor(kind);
    if (a.size_bytes > max) throw new ArgumentError(`the file is larger than ${max} bytes`);
    const r = await client.request('POST', home.uploads, {
      fileName: a.file_name,
      sizeBytes: a.size_bytes,
      contentType,
    });
    if (!r.ok) return toolResult(r);
    const { fileId } = uploadTicket(r.body);
    const next =
      'PUT the bytes to upload.url with exactly upload.headers (they are signed) and a ' +
      `Content-Length of exactly ${a.size_bytes}, before upload.expiresAt; then call ` +
      `finish_upload with ${home.arg} and file_id ${fileId}.`;
    return { content: text({ ...(r.body as Record<string, unknown>), next }) };
  },
);

/** Remote only: confirms an upload `start_upload` began, once the bot's PUT succeeded. */
export const FINISH_UPLOAD: Tool = tool(
  'Finish an upload started with start_upload, after your PUT succeeded: the file becomes READY. ' +
    'Then attach it to a comment with post_comment file_ids.',
  { ...HOME, file_id: z.string().describe('File id (fl_…) from start_upload') },
  async (client, a) => confirmUpload(client, homeOf(a).confirm(id('fl', a.file_id))),
);
