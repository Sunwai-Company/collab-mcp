// The tools for pages (MCP 0.2.0): what a bot needs to start, the pages of a project, their text in
// parts, a change to one block, a file, and letting a stopped discussion go on. A ticket of a company
// with the workspace is a page too, so `page_id` may be its id. An answer that is too long is cut
// between two blocks, never in one, and says where to go on: nothing is left out silently.

import { z } from 'zod';
import { cutToFit, fitRows, RESULT_MAX_CHARS } from './bound.js';
import type { CollabClient } from './client.js';
import { UNSEEN_PAGE } from './config.js';
import { isDisplayId, isEntityId } from './ids.js';
import {
  blocksPath,
  contextPath,
  outlinePath,
  pageFileContentPath,
  pageFilePath,
  pageMarkdownPath,
  projectPagesPath,
  projectTreePath,
  searchPath,
  threadPath,
  threadResumePath,
  ticketPath,
  writeBlockPath,
} from './routes.js';
import {
  ArgumentError,
  blockId,
  companyId,
  cursor,
  defined,
  handle,
  id,
  idempotencyKey,
  keyOf,
  MAIN_THREAD,
  normalizeHandle,
  pageId,
  pageOrTicket,
  projectId,
  said,
  text,
  threadId,
  threadOf,
  tool,
  toolResult,
  type Tool,
  type ToolResult,
} from './toolBase.js';

type Obj = Record<string, unknown>;
const list = (v: unknown): Obj[] => (Array.isArray(v) ? (v as Obj[]) : []);

const PAGES_PER_PART = 100;
const blockIds = z.array(z.string()).min(1).max(50);
const blocksOf = (ids: string[]): string[] => ids.map((b) => id('bk', b));

// ---- the Markdown of a page, cut between blocks -------------------------------------------------

/** The line before each block; text that looks like one is escaped by the server. */
const MARK = /^[ \t]*<!-- \[(bk_[0-9A-Z]+) \| /gm;

/** `body.markdown` up to the last block that fits; the others are named, or follow the cursor. */
function markdownPart(body: Obj, asked: string[] | undefined): Obj {
  if (JSON.stringify(body).length <= RESULT_MAX_CHARS) return body;
  const all = String(body.markdown);
  const marks = [...all.matchAll(MARK)].map((m) => ({ id: m[1]!, at: m.index }));
  const head = all.slice(0, marks[0]?.at);
  const parts = marks.map((m, n) => ({
    id: m.id,
    text: all.slice(m.at, marks[n + 1]?.at),
  }));
  const answer = (shown: { id: string; text: string }[], rest: { id: string }[]): Obj => ({
    ...body,
    markdown: head + shown.map((p) => p.text).join(''),
    nextCursor: asked ? null : rest.length > 0 ? shown.at(-1)!.id : body.nextCursor,
    ...(asked && rest.length > 0 && { notShown: rest.map((p) => p.id) }),
    ...(rest.length > 0 && {
      note: asked
        ? 'Not all blocks fit: ask again for those in notShown.'
        : 'Not all of it fits: read on with cursor: nextCursor.',
    }),
  });
  const [first, ...others] = parts;
  if (!first) return body;
  // One block that is too long alone: its start, and it says so.
  if (JSON.stringify(answer([first], others)).length > RESULT_MAX_CHARS) {
    return cutToFit(first.text, (cut) => answer([{ id: first.id, text: `${cut}\n\n` }], others));
  }
  return fitRows(parts, answer);
}

// ---- the text of a file, in parts ---------------------------------------------------------------

/** From character `from` on, as much as fits; `next` is where to go on, null at the end. */
export async function fileTextPart(
  client: CollabClient,
  at: { pageId: string; fileId: string; from: number },
  answer: (part: string, next: number | null) => Obj,
): Promise<ToolResult> {
  const r = await client.request('GET', pageFileContentPath(at.pageId, at.fileId, at.from));
  if (!r.ok) return toolResult(r);
  const { content, nextOffset } = r.body as { content?: unknown; nextOffset?: unknown };
  const whole = typeof content === 'string' ? content : '';
  const end = typeof nextOffset === 'number' ? nextOffset : null;
  const full = answer(whole, end);
  if (JSON.stringify(full).length <= RESULT_MAX_CHARS) return { content: text(full) };
  return {
    content: text(cutToFit(whole, (part) => answer(part, at.from + part.length), { mark: '' })),
  };
}

const offsetOf = (c: string | undefined): number => {
  if (c !== undefined && !/^\d{1,9}$/.test(c)) throw new ArgumentError('invalid cursor');
  return Number(c ?? 0);
};

// ---- the tools ----------------------------------------------------------------------------------

const targetPath = (target: string, page: string | undefined): string => {
  if (isEntityId('bk', target)) {
    if (page === undefined) throw new ArgumentError('a block needs its page_id');
    return contextPath(target, pageOrTicket(page));
  }
  return contextPath(isDisplayId(target) ? target : pageOrTicket(target));
};

export const PAGE_TOOLS: Record<string, Tool> = {
  get_action_context: tool(
    'The one call to make before you start: the goal, scope, acceptance items and sub-tasks (with ' +
      'their ids), priority and dates (with their time zone), the open tickets it waits for, ' +
      'what called you with the text around it, the project rules, the latest hand-over, an open ' +
      'decision, and allowedActions: what you may do right now. target_id: a ticket (tk_… or its ' +
      'number, WEB-14), a page (pg_…) or a block (bk_…, with page_id). `truncated` names what was ' +
      'cut. NOT_FOUND for a ticket: its company does not use the workspace yet; use ' +
      'get_ticket_thread.',
    {
      target_id: z.string().describe('tk_…, a ticket number such as WEB-14, pg_… or bk_…'),
      page_id: pageId.optional().describe('Only with a block: the page it is on'),
    },
    async (client, a) =>
      toolResult(await client.request('GET', targetPath(a.target_id, a.page_id))),
  ),

  get_page_outline: tool(
    'What is on a page without its text: each block with its id, type, heading, number of words and ' +
      'version. Read this first, then only the blocks you need. With if_none_match (the etag of ' +
      'your last read) an unchanged page answers { unchanged: true }.',
    {
      page_id: pageId,
      if_none_match: z.string().optional().describe('The etag of your last read'),
      cursor: z.string().optional().describe('The nextCursor of the previous part'),
    },
    async (client, a) => {
      const path = outlinePath(pageOrTicket(a.page_id), a.cursor);
      const etag = a.if_none_match;
      const r = await client.request('GET', path, undefined, { ...(etag && { etag }) });
      if (r.status === 304) return { content: text({ unchanged: true, etag }) };
      if (!r.ok) return toolResult(r);
      const body = r.body as Obj;
      const part = fitRows(list(body.blocks), (blocks, rest) => ({
        ...body,
        blocks,
        nextCursor: rest.length > 0 ? blocks.at(-1)?.blockId : body.nextCursor,
      }));
      return { content: text(part) };
    },
  ),

  get_blocks: tool(
    'Up to 50 blocks of a page as they are stored, with their versions. notFound names those that ' +
      'are not on the page, notShown those that did not fit.',
    { page_id: pageId, block_ids: blockIds.describe('Block ids (bk_…), at most 50') },
    async (client, a) => {
      const ids = blocksOf(a.block_ids);
      const r = await client.request('GET', blocksPath(pageOrTicket(a.page_id), ids));
      if (!r.ok) return toolResult(r);
      const rows = list((r.body as Obj).blocks);
      const there = new Set(rows.map((b) => b.id));
      const notFound = ids.filter((b) => !there.has(b));
      const part = fitRows(rows, (blocks, rest) => ({
        blocks,
        ...(notFound.length > 0 && { notFound }),
        ...(rest.length > 0 && {
          notShown: rest.map((b) => b.id),
          note:
            blocks.length > 0
              ? 'Not all blocks fit: ask again for those in notShown.'
              : 'The first block is too long for this tool: read it with get_page_markdown.',
        }),
      }));
      return { content: text(part) };
    },
  ),

  get_page_markdown: tool(
    'A page as Markdown. Before each block is a line with its id, its version, whether you may ' +
      'change it (EDITABLE, LOCKED, or RULE for the project guide) and who changed it last. Give ' +
      'block_ids for only some blocks, or cursor (the nextCursor of the previous part) to read on; ' +
      `not both. A link to another page is [@name](collab:pg_…); 「${UNSEEN_PAGE}」 as its name is a page ` +
      'you may not see, or that is deleted: keep the address when you change the words round it.',
    {
      page_id: pageId,
      block_ids: blockIds.optional().describe('Only these blocks (bk_…), at most 50'),
      cursor: z.string().optional().describe('The nextCursor of the previous part'),
    },
    async (client, a) => {
      if (a.block_ids && a.cursor) throw new ArgumentError('pass block_ids or cursor, not both');
      const ids = a.block_ids && blocksOf(a.block_ids);
      const path = pageMarkdownPath(pageOrTicket(a.page_id), { ids, cursor: a.cursor });
      const r = await client.request('GET', path);
      return r.ok ? { content: text(markdownPart(r.body as Obj, ids)) } : toolResult(r);
    },
  ),

  write_block: tool(
    'Change one block of a page, from Markdown: replace it, insert_after it, delete it, or ' +
      'propose_diff (with proposed_op) for a person to apply. expected_version is the version you ' +
      'read. Where the project wants proposals first, any change becomes one by itself: the answer ' +
      'then has applied: false and a proposalId; do not send it again. On 409 ' +
      'BLOCK_VERSION_CONFLICT compare the three texts, merge, and retry with the new version and a ' +
      'new idempotency_key, at most twice.',
    {
      page_id: pageId,
      block_id: blockId
        .nullable()
        .describe('Block id (bk_…); null, with version 0, inserts at the start of the page'),
      op: z.enum(['replace', 'insert_after', 'delete', 'propose_diff']),
      proposed_op: z
        .enum(['replace', 'insert_after', 'delete'])
        .optional()
        .describe('Only with propose_diff: what is proposed (default replace)'),
      content_markdown: z
        .string()
        .optional()
        .describe('The new text, one or more blocks; not needed to delete'),
      expected_version: z
        .number()
        .int()
        .min(0)
        .describe('The version of the block you read; for insert_after, of the block before'),
      idempotency_key: idempotencyKey,
    },
    async (client, a) => {
      if (a.proposed_op && a.op !== 'propose_diff') {
        throw new ArgumentError('proposed_op is only for propose_diff');
      }
      const deletes = a.op === 'delete' || a.proposed_op === 'delete';
      if (a.content_markdown === undefined && !deletes) {
        throw new ArgumentError('content_markdown is missing');
      }
      const payload = defined({
        op: a.op,
        blockId: a.block_id === null ? null : id('bk', a.block_id),
        proposedOp: a.proposed_op,
        markdown: a.content_markdown,
        expectedVersion: a.expected_version,
        idempotencyKey: keyOf(a.idempotency_key),
      });
      const path = writeBlockPath(pageOrTicket(a.page_id));
      return toolResult(await client.request('POST', path, payload, { retrySafe: true }));
    },
  ),

  create_page: tool(
    'Make a page in a project, at the top or inside another page (parent_id), with its first text ' +
      'as Markdown.',
    {
      project_id: projectId,
      parent_id: z.string().optional().describe('The page (pg_…) it goes in; none: at the top'),
      title: said().describe('At most 200 characters'),
      content_markdown: z.string().describe('The text of the page (may be empty)'),
      idempotency_key: idempotencyKey,
    },
    async (client, a) => {
      const pid = id('pj', a.project_id);
      const payload = defined({
        title: a.title,
        parentId: a.parent_id === undefined ? undefined : id('pg', a.parent_id),
        markdown: a.content_markdown,
        idempotencyKey: keyOf(a.idempotency_key),
      });
      const path = projectPagesPath(await companyId(client), pid);
      return toolResult(await client.request('POST', path, payload, { retrySafe: true }));
    },
  ),

  list_pages: tool(
    'The pages of a project you may see, 100 at a time, in the order of the page tree; parentId is ' +
      'the page each one is in. own says what the project has one of: its HOME, the table of its TICKETS ' +
      '(listed by list_tickets), the table of its MEETINGS, its GUIDE (guidePageId of ' +
      'get_project_settings).',
    { project_id: projectId, cursor },
    async (client, a) => {
      const pid = id('pj', a.project_id);
      const r = await client.request('GET', projectTreePath(await companyId(client), pid));
      if (!r.ok) return toolResult(r);
      const all = list((r.body as Obj).pages).map(
        ({ pageId: page, kind, title, parentId, level, own }) => ({
          pageId: page,
          kind,
          title,
          parentId,
          level,
          ...(own !== undefined && { own }),
        }),
      );
      const after = a.cursor ? all.findIndex((p) => p.pageId === a.cursor) : -1;
      if (a.cursor && after === -1) {
        throw new ArgumentError('the pages changed: list them again without cursor');
      }
      const left = all.slice(after + 1);
      const part = fitRows(left.slice(0, PAGES_PER_PART), (pages) => ({
        pages,
        ...(pages.length < left.length && { cursor: pages.at(-1)?.pageId }),
      }));
      return { content: text(part) };
    },
  ),

  search: tool(
    'Find pages and tickets of your company by words in their title (at least 2 characters). ' +
      '`more` says there are, or may be, others: read on with cursor, also when this answer is empty ' +
      '(it does not mean that nothing was found).',
    { query: said(), cursor: z.string().optional().describe('The cursor of the previous part') },
    async (client, a) => {
      // of the server as it is, or a place in a list, as it once was
      if (a.cursor !== undefined && !/^(\d{1,4}|[\w-]{39,})$/.test(a.cursor)) {
        throw new ArgumentError('invalid cursor');
      }
      const path = searchPath(await companyId(client), a.query, a.cursor);
      return toolResult(await client.request('GET', path));
    },
  ),

  get_file: tool(
    'A file on a page: its details, a download link that works for a few minutes and, for an image, ' +
      'video or pdf, a view link. extract_text: true also gives the text of a text file (.txt, .md, ' +
      '.csv, .json); a long one comes in parts, read on with cursor.',
    {
      file_id: z.string().describe('File id (fl_…)'),
      page_id: pageId,
      extract_text: z.boolean().optional(),
      cursor: z.string().optional().describe('The cursor of the previous part of the text'),
    },
    async (client, a) => {
      const at = { pageId: pageOrTicket(a.page_id), fileId: id('fl', a.file_id) };
      const from = offsetOf(a.cursor);
      const meta = await client.request('GET', pageFilePath(at.pageId, at.fileId));
      if (!meta.ok || !a.extract_text) return toolResult(meta);
      const body = meta.body as Obj;
      const read = await fileTextPart(client, { ...at, from }, (part, next) => ({
        ...body,
        text: part,
        ...(next !== null && { cursor: String(next) }),
      }));
      if (!read.isError) return read;
      const [first] = read.content;
      const failed = first?.type === 'text' ? (JSON.parse(first.text) as Obj) : {};
      return { content: text({ ...body, textError: failed.error }) };
    },
  ),

  resume_turns: tool(
    'As a bot responsible for the project: let a ticket or a discussion that stopped go on, and say ' +
      'which bot takes it. For one at its turn limit, or a ticket stopped by RUN_FAILED, ' +
      'MISSING_INFO, BLOCKED or CONFLICT_UNRESOLVED. Not for one you stopped or would take ' +
      'yourself, and not while a person has to decide (403 RESUME_NOT_ALLOWED). Bots may do this a ' +
      'few times until a person speaks (then 409 RESUME_LIMIT_REACHED: wait for one). When in ' +
      'doubt, leave it to a person.',
    {
      target_id: z.string().describe('The ticket (tk_…) or page (pg_…) that stopped'),
      thread_id: threadId
        .optional()
        .describe('The discussion on it (th_…); none: the ticket itself, or that of the page'),
      next_bot: handle,
      reason: said().describe('What is settled and what to do next (stored as your comment)'),
      idempotency_key: idempotencyKey,
    },
    async (client, a) => {
      const target = pageOrTicket(a.target_id);
      const thread = threadOf(a.thread_id ?? MAIN_THREAD);
      const next = normalizeHandle(a.next_bot);
      const key = { note: a.reason, idempotencyKey: keyOf(a.idempotency_key) };
      const safe = { retrySafe: true };
      if (thread !== MAIN_THREAD || !isEntityId('tk', target)) {
        const path = threadResumePath(target, thread);
        return toolResult(await client.request('POST', path, { next, ...key }, safe));
      }
      const now = await client.request('GET', threadPath(target, { guide: '0' }));
      if (!now.ok) return toolResult(now);
      const { version } = (now.body as { ticket: { version: number } }).ticket;
      const payload = { version, status: 'IN_PROGRESS', assignee: next, ...key };
      return toolResult(await client.request('PATCH', ticketPath(target), payload, safe));
    },
  ),
};
