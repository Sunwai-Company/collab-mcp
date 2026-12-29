// One function per Phase ② route the MCP tools and the watcher call. Every id is checked with
// `isEntityId` first, so nothing an agent passes can change the path (`../`, `?`, `#`); query
// values are URL-encoded and omitted when absent.

import { isEntityId, type EntityPrefix } from './ids.js';

const KINDS: Record<'co' | 'pj' | 'tk' | 'fl', string> = {
  co: 'company',
  pj: 'project',
  tk: 'ticket',
  fl: 'file',
};

/** `s` when it is a valid `{prefix}_` id; the error names the kind, never the value. */
function valid(prefix: keyof typeof KINDS & EntityPrefix, s: string): string {
  if (!isEntityId(prefix, s)) throw new Error(`invalid ${KINDS[prefix]} id`);
  return s;
}

/** `?a=1&b=2` from the present, non-empty values, in the given order; `''` when none. */
function query(params: Array<[string, string | undefined]>): string {
  const parts = params
    .filter((p): p is [string, string] => typeof p[1] === 'string' && p[1] !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`);
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

/** The calling bot's own row: who it is, and (for a cloud bot) its webhook. */
export const ME_PATH = '/identity/bots/me';

/** Where a cloud bot registers its own webhook (PUT). */
export const MY_WEBHOOK_PATH = '/identity/bots/me/webhook';

/** Where the watcher reports a LOCAL bot's heartbeat (POST `{ version }`). */
export const HEARTBEAT_PATH = '/identity/bots/me/heartbeat';

const company = (cid: string) => `/board/companies/${valid('co', cid)}`;
const project = (cid: string, pid: string) => `${company(cid)}/projects/${valid('pj', pid)}`;
const ticket = (tid: string) => `/board/tickets/${valid('tk', tid)}`;

export const projectsPath = (cid: string, cursor?: string): string =>
  `${company(cid)}/projects${query([['cursor', cursor]])}`;

/** `limit` 1-100 (the server's bounds; it answers 50 when absent). */
export type TicketsPage = { limit?: number; cursor?: string };

/** `?status=&limit=&cursor=`; `status` stays the third argument (Task 9's `list_tickets`). */
export function ticketsPath(
  cid: string,
  pid: string,
  status?: string,
  page: TicketsPage = {},
): string {
  const { limit, cursor } = page;
  if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 100)) {
    throw new Error('limit must be an integer from 1 to 100');
  }
  const qs = query([
    ['status', status],
    ['limit', limit === undefined ? undefined : String(limit)],
    ['cursor', cursor],
  ]);
  return `${project(cid, pid)}/tickets${qs}`;
}

/** PATCH: change a project's settings; reading them, with who may, is `projectSettingsPath`. */
export const projectPath = (cid: string, pid: string): string => project(cid, pid);

export const projectSettingsPath = (cid: string, pid: string): string =>
  `${project(cid, pid)}/settings`;

export const companySettingsPath = (cid: string): string => `${company(cid)}/settings`;

/** PATCH: change the company's settings (the identity API owns the company row). */
export const companyPath = (cid: string): string => `/identity/companies/${valid('co', cid)}`;

export const participantsPath = (cid: string, pid: string): string =>
  `${project(cid, pid)}/participants`;

export const docsPath = (cid: string, pid: string, cursor?: string): string =>
  `${project(cid, pid)}/docs${query([['cursor', cursor]])}`;

/** A project document's row with its download (and, for media, view) link. */
export const docPath = (cid: string, pid: string, fid: string): string =>
  `${project(cid, pid)}/docs/${valid('fl', fid)}`;

export const docContentPath = (cid: string, pid: string, fid: string): string =>
  `${docPath(cid, pid, fid)}/content`;

export const ticketPath = (tid: string): string => ticket(tid);

export type ThreadQuery = { cursor?: string; order?: 'asc' | 'desc'; filesCursor?: string };

export function threadPath(tid: string, q: ThreadQuery = {}): string {
  if (q.order !== undefined && q.order !== 'asc' && q.order !== 'desc') {
    throw new Error('order must be asc or desc');
  }
  const qs = query([
    ['cursor', q.cursor],
    ['order', q.order],
    ['filesCursor', q.filesCursor],
  ]);
  return `${ticket(tid)}/thread${qs}`;
}

export const commentsPath = (tid: string): string => `${ticket(tid)}/comments`;

export const ticketFilesPath = (tid: string): string => `${ticket(tid)}/files`;

/** A ticket attachment's row with its download (and, for media, view) link. */
export const ticketFilePath = (tid: string, fid: string): string =>
  `${ticket(tid)}/files/${valid('fl', fid)}`;

export const ticketFileContentPath = (tid: string, fid: string): string =>
  `${ticketFilePath(tid, fid)}/content`;

export const confirmPath = (tid: string, fid: string): string =>
  `${ticketFilePath(tid, fid)}/confirm`;

/** `since` (an ISO 8601 ms UTC time, checked by the tool) comes before `cursor`. */
export const inboxPath = (cid: string, cursor?: string, since?: string): string =>
  `${company(cid)}/inbox${query([
    ['since', since],
    ['cursor', cursor],
  ])}`;

export const inboxAckPath = (cid: string): string => `${company(cid)}/inbox/ack`;
