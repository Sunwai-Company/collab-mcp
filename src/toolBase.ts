// What every tool is made of: its result, its errors, its checked arguments, and the argument
// schemas that more than one tool takes.

import { z, type ZodRawShape } from 'zod';
import type { ApiResult, CollabClient } from './client.js';
import { boundedJson } from './bound.js';
import { SUB_OPS_MAX, TICKET_STATUSES } from './config.js';
import { isEntityId, type EntityPrefix } from './ids.js';

export type ToolResult = {
  content: Array<
    { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
  >;
  isError?: boolean;
};

export type ToolDeps = {
  /** A fresh unique string; `post_comment` sends `mcp:` + it as the idempotency key. */
  newKey(): string;
  /** At most `maxBytes` bytes of a local file (`upload_file`). */
  readFile(p: string, maxBytes: number): Promise<Uint8Array>;
  /** The folder `upload_file` paths resolve in, and must stay inside. */
  cwd(): string;
};

export type Tool = {
  description: string;
  input: ZodRawShape;
  // The MCP SDK hands over arguments it has validated against `input`; `run` validates again,
  // so a direct call is just as safe.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run(client: CollabClient, args: any, deps: ToolDeps): Promise<ToolResult>;
};

/** Compact JSON, at most `RESULT_MAX_CHARS` characters (long text fields cut, see bound.ts). */
export const text = (body: unknown): ToolResult['content'] => [
  { type: 'text', text: boundedJson(body) },
];

/** `ok` → the body as (bounded, compact) JSON; not ok → the server body verbatim with `isError`. */
export function toolResult(r: ApiResult): ToolResult {
  return r.ok ? { content: text(r.body) } : { content: text(r.body), isError: true };
}

/** A 202: saved, but the wider run scope waits; `pending` and `note` say so in front of the body. */
export function settingsResult(r: ApiResult): ToolResult {
  if (!r.ok) return toolResult(r);
  const body = r.body as { ask?: string[] };
  if (r.status !== 202) return { content: text({ pending: false, ...body }) };
  const who = (body.ask ?? []).map((h) => `@${h}`).join(', ');
  const note =
    'The run scope is wider than an Owner or Admin has confirmed, so it waits for one of ' +
    `${who} to approve it in the project settings. Everything else in this call is saved.`;
  return { content: text({ pending: true, note, ...body }) };
}

export const toolError = (code: string, message: string): ToolResult => ({
  content: text({ error: { code, message } }),
  isError: true,
});

/** A bad argument, found before anything is sent: `INVALID_ARGUMENT`. */
export class ArgumentError extends Error {}

const ID_KIND: Partial<Record<EntityPrefix, string>> = {
  pj: 'project',
  tk: 'ticket',
  fl: 'file',
  pg: 'page',
  bk: 'block',
  th: 'thread',
  fd: 'field',
};

/** `v` when it is a valid `{prefix}_` id; the error names the kind, never the value. */
export function id(prefix: EntityPrefix, v: string): string {
  if (!isEntityId(prefix, v)) throw new ArgumentError(`invalid ${ID_KIND[prefix] ?? prefix} id`);
  return v;
}

/**
 * An inbox item's event id: `ev_…`, or the message id (`ms_…`) of the comment that made the row
 * (Phase ② writes a comment's inbox rows with `eventId = messageId`).
 */
export function inboxEventId(v: string): string {
  if (!isEntityId('ev', v) && !isEntityId('ms', v)) throw new ArgumentError('invalid event id');
  return v;
}

/** Phase ②'s handle normalization: trim, one leading `@` off, lower case. */
export const normalizeHandle = (h: string): string => h.trim().replace(/^@/, '').toLowerCase();

/** `v` when it is a page's id; a ticket is a page under its own id. */
export const pageOrTicket = (v: string): string => (isEntityId('tk', v) ? v : id('pg', v));

/** The thread that is the discussion of the whole page or ticket. */
export const MAIN_THREAD = 'MAIN';

export const threadOf = (v: string): string => (v === MAIN_THREAD ? v : id('th', v));

/** What the server is sent for a tool's own `idempotency_key`. */
export const keyOf = (key: string): string => `mcp:${key}`;

/** `o` without its `undefined` entries (`null` stays: it means "clear"). */
export function defined(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/** `defined(o)`, refused before anything is sent when nothing is left. */
export function changed(o: Record<string, unknown>): Record<string, unknown> {
  const changes = defined(o);
  if (Object.keys(changes).length === 0) throw new ArgumentError('send at least one change');
  return changes;
}

export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

export function tool<S extends ZodRawShape>(
  description: string,
  input: S,
  body: (
    client: CollabClient,
    args: z.infer<z.ZodObject<S>>,
    deps: ToolDeps,
  ) => Promise<ToolResult>,
): Tool {
  const schema = z.object(input);
  return {
    description,
    input,
    async run(client, args, deps) {
      const parsed = schema.safeParse(args ?? {});
      if (!parsed.success) return toolError('INVALID_ARGUMENT', z.prettifyError(parsed.error));
      try {
        return await body(client, parsed.data, deps);
      } catch (err) {
        const code = err instanceof ArgumentError ? 'INVALID_ARGUMENT' : 'CLIENT_ERROR';
        return toolError(code, errorMessage(err));
      }
    },
  };
}

/** Same shape as the board's `since`: ISO 8601 UTC with milliseconds. */
export const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const companyId = async (client: CollabClient): Promise<string> =>
  client.companyId ?? (await client.me()).companyId;

// ---- argument schemas ---------------------------------------------------------------------------

/** Free text that must say something: trimmed, at least one character (Phase ② trims too). */
export const said = () => z.string().trim().min(1);
export const projectId = z.string().describe('Project id (pj_…)');
export const ticketId = z.string().describe('Ticket id (tk_…)');
export const cursor = z.string().optional().describe('The cursor of the previous page, to read on');
export const handle = z.string().describe('A bot or member handle, with or without @');
export const version = z
  .number()
  .int()
  .positive()
  .describe("The ticket's current version (from get_ticket_thread); a stale one is a 409");
export const status = z.enum(TICKET_STATUSES);
/** The server knows the statuses a project has made. */
export const statusOrName = said().describe(
  `${TICKET_STATUSES.join(', ')}, or with the workspace the name of a status of the project; a wrong name answers with those there are`,
);

const DUE = /^(\d{4}-\d{2}-\d{2})(?: ([01]\d|2[0-3]):([0-5]\d))?$/;
export const dueDate = z
  .string()
  .regex(DUE)
  .describe('YYYY-MM-DD, or YYYY-MM-DD HH:mm, in the time of the project; never in UTC');
/** As the API takes it. */
export function dueOf(due: string | undefined): { dueDate?: string; dueTime?: string } {
  if (due === undefined) return {};
  const [day, time] = due.split(' ') as [string, string?];
  return { dueDate: day, ...(time !== undefined && { dueTime: time }) };
}

export const linkedRefs = z
  .array(z.object({ page_id: z.string(), block_id: z.string().optional() }))
  .max(20)
  .describe('Pages the ticket is about: pg_… (or tk_…), with block_id (bk_…) for one paragraph');
export const linksOf = (links: z.infer<typeof linkedRefs> | undefined) =>
  links?.map((l) => ({
    pageId: pageOrTicket(l.page_id),
    ...(l.block_id !== undefined && { blockId: id('bk', l.block_id) }),
  }));

export const subtaskChanges = z
  .array(
    z.union([
      z.strictObject({ text: said() }),
      z.strictObject({ item_id: z.string(), done: z.boolean() }),
    ]),
  )
  .max(SUB_OPS_MAX)
  .describe(
    `With the workspace: { text } adds a sub-task, { item_id, done } ticks one (itemId in get_action_context); at most ${SUB_OPS_MAX} at once, all or none. People change the text and the order`,
  );
export const subtasksOf = (list: z.infer<typeof subtaskChanges> | undefined) =>
  list?.map((s) => ('text' in s ? s : { itemId: s.item_id, done: s.done }));
export const labels = z
  .array(z.string())
  .optional()
  .describe(
    'All labels of the ticket. AUTO_RUN starts a local agent: only a bot responsible for the project may add it, inside a confirmed run scope and not on its own ticket',
  );
export const maxTurns = z
  .number()
  .int()
  .nullable()
  .optional()
  .describe('Bot comments in a row before a ticket stops for a person (1-20); null: the default');
export const handoff = z
  .object({ done: said(), verified: said(), remaining: said(), risks: said() })
  .describe('Hand-over note: what is done, what was verified, what remains, the risks');
export const closing = z
  .array(z.object({ item: said(), evidence: said() }))
  .describe(
    'One { item, evidence } per acceptance item, to close the ticket (status DONE); item must equal the acceptance text exactly',
  );
export const pageId = z
  .string()
  .describe('Page id (pg_…), or the id of a ticket (tk_…), which is a page too');
export const blockId = z.string().describe('Block id (bk_…)');
export const threadId = z
  .string()
  .describe('Thread id (th_…), or MAIN: the discussion of the whole page or ticket');
export const idempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9:._-]{1,124}$/)
  .describe(
    'Your own key for this change (1-124 of A-Z a-z 0-9 : . _ -). Send the same one when you retry it, and a new one for any other change',
  );
export const decisionOptions = z
  .array(
    z.object({
      option_id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
      label: said().describe('At most 20 characters'),
      description: z.string().optional().describe('At most 100 characters'),
    }),
  )
  .max(4)
  .optional()
  .describe('Up to 4 answers a person picks from; you are told which one was chosen');

/** As the API takes them. */
export const optionsOf = (options: z.infer<typeof decisionOptions>) =>
  options?.map(({ option_id: optionId, ...o }) => ({ optionId, ...o }));
