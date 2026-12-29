// The only place response bodies are read. Each decoder checks the fields the MCP server and the
// watcher rely on and throws `unexpected … shape` on anything else, so a contract change fails
// loudly here instead of as `undefined` somewhere downstream. Field names follow "Phase ② contract".

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

class ShapeError extends Error {
  constructor(what: string) {
    super(`unexpected ${what} shape`);
    this.name = 'ShapeError';
  }
}

// ---- GET /identity/bots/me ----------------------------------------------------------------------

export type BotMe = {
  botId: string;
  companyId: string;
  companySlug: string;
  handle: string;
  name: string;
  kind: string;
  projectIds: string[];
  role?: string;
};

export function botMe(body: unknown): BotMe {
  const b = isObj(body) ? body : {};
  const { botId, companyId, companySlug, handle, name, kind, projectIds, role } = b;
  if (
    !isStr(botId) ||
    !isStr(companyId) ||
    !isStr(companySlug) ||
    !isStr(handle) ||
    !isStr(name) ||
    !isStr(kind) ||
    !isStrArray(projectIds) ||
    (role !== undefined && !isStr(role))
  ) {
    throw new ShapeError('bots/me');
  }
  return {
    botId,
    companyId,
    companySlug,
    handle,
    name,
    kind,
    projectIds: [...projectIds],
    ...(role === undefined ? {} : { role }),
  };
}

// ---- GET /board/companies/{cid}/inbox -----------------------------------------------------------

/** `ticket` on an inbox item: the ticket's current summary, `null` when it is gone. */
export type InboxTicket = { displayId: string; title: string; status: string };

export type InboxItem = {
  eventId: string;
  /** `null` for an item on a page that is no ticket (`pageId`), or about no page at all. */
  ticketId: string | null;
  projectId: string | null;
  reason: string;
  /** The comment that made the event, `null` for events without one. */
  messageId: string | null;
  summary: string;
  createdAt: string;
  ticket: InboxTicket | null;
  /** With the workspace: the page (a ticket is one too), and where on it. */
  pageId?: string;
  threadId?: string;
  blockId?: string;
  /** `FYI`: news, nothing to do. */
  intent?: string;
};

const PLACE = ['pageId', 'threadId', 'blockId', 'intent'] as const;

function inboxTicketOf(v: unknown): InboxTicket | null {
  if (v === null) return null;
  if (!isObj(v) || !isStr(v.displayId) || !isStr(v.title) || !isStr(v.status)) {
    throw new ShapeError('inbox');
  }
  return { displayId: v.displayId, title: v.title, status: v.status };
}

function inboxItemOf(i: unknown): InboxItem {
  const it = isObj(i) ? i : {};
  const { eventId, ticketId, projectId, reason, messageId, summary, createdAt } = it;
  if (!isStr(eventId)) throw new ShapeError('inbox');
  if (ticketId !== null && !isStr(ticketId)) throw new ShapeError('inbox');
  if (projectId !== null && !isStr(projectId)) throw new ShapeError('inbox');
  if (!isStr(reason) || !isStr(summary) || !isStr(createdAt)) throw new ShapeError('inbox');
  if (messageId !== null && !isStr(messageId)) throw new ShapeError('inbox');
  if (!('ticket' in it)) throw new ShapeError('inbox');
  const ticket = inboxTicketOf(it.ticket);
  const place: Pick<InboxItem, (typeof PLACE)[number]> = {};
  for (const k of PLACE) {
    const v = it[k];
    if (v === undefined) continue;
    if (!isStr(v)) throw new ShapeError('inbox');
    place[k] = v;
  }
  // The row of a page names the page where a ticket's names the ticket.
  const tid = ticketId?.startsWith('pg_') ? null : ticketId;
  return {
    ...{ eventId, ticketId: tid, projectId, reason, messageId, summary, createdAt, ticket },
    ...place,
  };
}

/** One inbox page; `cursor` only when another page follows, so the watcher can page on. */
export function inboxItems(body: unknown): { items: InboxItem[]; cursor?: string } {
  if (!isObj(body) || !Array.isArray(body.items)) throw new ShapeError('inbox');
  const { cursor } = body;
  if (cursor !== undefined && cursor !== null && !isStr(cursor)) throw new ShapeError('inbox');
  const items = body.items.map(inboxItemOf);
  return isStr(cursor) && cursor !== '' ? { items, cursor } : { items };
}

// ---- GET /board/tickets/{tid}/thread ------------------------------------------------------------

export type RunPolicyView = { paths: string[]; allowPush: boolean };

export type ThreadView = {
  ticketId: string;
  displayId: string;
  title: string;
  status: string;
  /** `ticket.assignee?.id` */
  assigneeId: string | null;
  labels: string[];
  version: number;
  /** `project.runPolicy` */
  runPolicy: RunPolicyView | null;
  /** `project.maxTurns`, `null` when absent. */
  maxTurns: number | null;
};

function runPolicyOf(v: unknown): RunPolicyView | null {
  if (v === null) return null;
  if (!isObj(v) || !isStrArray(v.paths) || typeof v.allowPush !== 'boolean') {
    throw new ShapeError('thread');
  }
  return { paths: [...v.paths], allowPush: v.allowPush };
}

function maxTurnsOf(v: unknown): number | null {
  if (v === undefined) return null;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new ShapeError('thread');
  return v;
}

function assigneeIdOf(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (!isObj(v) || !isStr(v.id)) throw new ShapeError('thread');
  return v.id;
}

export function threadView(body: unknown): ThreadView {
  if (!isObj(body) || !isObj(body.ticket) || !isObj(body.project)) throw new ShapeError('thread');
  const { ticketId, displayId, title, status, labels, version } = body.ticket;
  if (!isStr(ticketId) || !isStr(displayId) || !isStr(title) || !isStr(status)) {
    throw new ShapeError('thread');
  }
  if (!isStrArray(labels) || !Number.isInteger(version)) throw new ShapeError('thread');
  return {
    ticketId,
    displayId,
    title,
    status,
    assigneeId: assigneeIdOf(body.ticket.assignee),
    labels: [...labels],
    version: version as number,
    runPolicy: runPolicyOf(body.project.runPolicy),
    maxTurns: maxTurnsOf(body.project.maxTurns),
  };
}

// ---- POST /board/tickets/{tid}/files ------------------------------------------------------------

export type UploadTicket = {
  fileId: string;
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
};

/** From `{ file: { fileId }, upload: { url, method, headers } }`; the PUT sends exactly `headers`. */
export function uploadTicket(body: unknown): UploadTicket {
  if (!isObj(body) || !isObj(body.file) || !isObj(body.upload)) throw new ShapeError('upload');
  const { fileId } = body.file;
  const { url, method, headers } = body.upload;
  if (!isStr(fileId) || !isStr(url) || method !== 'PUT' || !isObj(headers)) {
    throw new ShapeError('upload');
  }
  if (!Object.values(headers).every(isStr)) throw new ShapeError('upload');
  return { fileId, url, method, headers: { ...(headers as Record<string, string>) } };
}

// ---- GET /board/tickets/{tid}/files/{fid} and GET …/projects/{pid}/docs/{fid} ------------------

/** A presigned S3 link and when it stops working. */
export type Link = { url: string; expiresAt: string };

export type FileGet = {
  file: { fileId: string; fileName: string; contentType: string; sizeBytes: number } & Record<
    string,
    unknown
  >;
  download: Link;
  /** Present for every kind but text. */
  view?: Link;
};

function linkOf(v: unknown): Link {
  if (!isObj(v) || !isStr(v.url) || !isStr(v.expiresAt)) throw new ShapeError('file');
  return { url: v.url, expiresAt: v.expiresAt };
}

/** From `{ file, download, view? }` (a null `view` counts as absent); every field of `file` is kept. */
export function fileGet(body: unknown): FileGet {
  if (!isObj(body) || !isObj(body.file)) throw new ShapeError('file');
  const { fileId, fileName, contentType, sizeBytes } = body.file;
  if (!isStr(fileId) || !isStr(fileName) || !isStr(contentType)) throw new ShapeError('file');
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes)) throw new ShapeError('file');
  const file = { ...body.file, fileId, fileName, contentType, sizeBytes };
  const download = linkOf(body.download);
  if (body.view === undefined || body.view === null) return { file, download };
  return { file, download, view: linkOf(body.view) };
}

// ---- GET /board/companies/{cid}/projects/{pid}/tickets ------------------------------------------

/**
 * The ticket page with each row compacted for a model: the long text (`body`, `scope`,
 * `acceptance`, `closing`) dropped and `acceptanceCount` added, every other field as sent, so a
 * page of 50 fits a tool result. The full ticket is in its thread. A body without a `tickets`
 * array is returned as is (a list result is not something to fail on).
 */
export function compactTicketList(body: unknown): unknown {
  if (!isObj(body) || !Array.isArray(body.tickets)) return body;
  const tickets = body.tickets.map((t: unknown) => {
    if (!isObj(t)) return t;
    const { body: _body, scope: _scope, acceptance, closing: _closing, ...rest } = t;
    return { ...rest, acceptanceCount: Array.isArray(acceptance) ? acceptance.length : 0 };
  });
  return { ...body, tickets };
}

// ---- errors -------------------------------------------------------------------------------------

/** `error.code` of an `{ error: { code, message } }` body, else null. */
export function apiErrorCode(body: unknown): string | null {
  if (!isObj(body) || !isObj(body.error) || !isStr(body.error.code)) return null;
  return body.error.code;
}
