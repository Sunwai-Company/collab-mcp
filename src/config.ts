// Values fixed by the spec (§8) for the MCP server and the watcher. The file formats and limits
// mirror `src/config/files.ts` (package 2 §4.1); the cross-project parity test comes back in
// package 2's Task 4, and `tests/config.test.ts` pins this copy to the spec table meanwhile.

import { homedir } from 'node:os';
import { join } from 'node:path';

/** `COLLAB_API_BASE` when unset. */
export const DEFAULT_API_BASE = 'https://api.collab.sunwai.com';

/** Phase ②'s `TICKET_STATUSES` (`src/types/entities.ts`); `tests/mcpParity.test.ts` guards the copy. */
export const TICKET_STATUSES = ['OPEN', 'IN_PROGRESS', 'REVIEW', 'NEEDS_HUMAN', 'DONE'] as const;

/** How urgent a ticket is (`PRIORITIES`, `src/types/workspace.ts`). */
export const PRIORITIES = ['HIGH', 'MEDIUM', 'LOW'] as const;
/** Sub-tasks added or ticked in one call (`SUB_OPS_MAX`, `src/config/workspace.ts`). */
export const SUB_OPS_MAX = 20;

/**
 * Why a ticket stops, as its assignee may say it (`SENT_STOP_CODES`, `src/config/guardrails.ts`);
 * `tests/mcpParity.test.ts` guards the copy.
 */
export const SENT_STOP_CODES = [
  'DECISION_REQUIRED',
  'MISSING_INFO',
  'PERMISSION_REQUIRED',
  'CONFLICT_UNRESOLVED',
  'BLOCKED',
  'OTHER',
] as const;

/** The longest RunPolicy path the server stores (`RUN_POLICY_PATH_MAX`, `src/config/guardrails.ts`). */
export const RUN_POLICY_PATH_MAX = 500;

/** Watcher: seconds between inbox polls, runs at once per watcher, minutes before a run is killed. */
export const WATCH_INTERVAL_SEC = 30;
export const WATCH_MAX_PARALLEL = 1;
export const WATCH_RUN_TIMEOUT_MIN = 30;

/** A file's kind: it decides the size limit and how `read_file` returns it. */
export type FileKind = 'TEXT' | 'IMAGE' | 'VIDEO' | 'PDF' | 'OFFICE' | 'AUDIO';
export type FileTypes = Record<string, { contentType: string; kind: FileKind }>;

/**
 * Allowed extensions (lower case), the content type each must be uploaded with and its kind: the
 * server answers 400 `FILE_TYPE_NOT_ALLOWED` unless `contentType` equals `FILE_TYPES[ext]`. Same
 * entries, order and shape as the backend's table.
 */
export const FILE_TYPES = {
  '.txt': { contentType: 'text/plain', kind: 'TEXT' },
  '.md': { contentType: 'text/markdown', kind: 'TEXT' },
  '.markdown': { contentType: 'text/markdown', kind: 'TEXT' },
  '.png': { contentType: 'image/png', kind: 'IMAGE' },
  '.jpg': { contentType: 'image/jpeg', kind: 'IMAGE' },
  '.jpeg': { contentType: 'image/jpeg', kind: 'IMAGE' },
  '.gif': { contentType: 'image/gif', kind: 'IMAGE' },
  '.webp': { contentType: 'image/webp', kind: 'IMAGE' },
  '.mp4': { contentType: 'video/mp4', kind: 'VIDEO' },
  '.webm': { contentType: 'video/webm', kind: 'VIDEO' },
  '.mov': { contentType: 'video/quicktime', kind: 'VIDEO' },
  '.pdf': { contentType: 'application/pdf', kind: 'PDF' },
} as const satisfies Record<string, { contentType: string; kind: FileKind }>;

/** What a page takes: the same, and tables, Office files and sound. The backend's table too. */
export const PAGE_FILE_TYPES = {
  ...FILE_TYPES,
  '.csv': { contentType: 'text/csv', kind: 'TEXT' },
  '.json': { contentType: 'application/json', kind: 'TEXT' },
  '.docx': {
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    kind: 'OFFICE',
  },
  '.xlsx': {
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    kind: 'OFFICE',
  },
  '.pptx': {
    contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    kind: 'OFFICE',
  },
  '.mp3': { contentType: 'audio/mpeg', kind: 'AUDIO' },
  '.m4a': { contentType: 'audio/mp4', kind: 'AUDIO' },
} as const satisfies FileTypes;

export type FileExt = keyof typeof FILE_TYPES;

/** Every allowed extension, in table order. */
export const UPLOAD_EXTENSIONS = Object.keys(FILE_TYPES) as FileExt[];

/** Size limits (the server answers 400 unless these hold) and the longest file name. */
export const TEXT_MAX_BYTES = 2_097_152;
export const MEDIA_MAX_BYTES = 52_428_800;
export const FILE_NAME_MAX = 100;

/**
 * The largest image `read_file` returns as the image itself, and the largest `attach_file`
 * content: base64 grows it by 4/3, which still fits Lambda's 6 MB request and response.
 */
export const INLINE_MAX_BYTES = 3_145_728;

/** The size limit of a kind: `TEXT_MAX_BYTES` for text, `MEDIA_MAX_BYTES` for the rest. */
export const maxBytesFor = (kind: FileKind): number =>
  kind === 'TEXT' ? TEXT_MAX_BYTES : MEDIA_MAX_BYTES;

/** The kind of the first table entry with this content type; null for any other type. */
export function kindOf(contentType: string, types: FileTypes = FILE_TYPES): FileKind | null {
  const hit = Object.values(types).find((t) => t.contentType === contentType);
  return hit ? hit.kind : null;
}

/** What the server writes instead of the name of a linked page that the bot may not see. */
export const UNSEEN_PAGE = '看不到的頁面';

/** `~/.collab/watch.json`: the watcher's bots, commands and roots. */
export const watchConfigPath = (): string => join(homedir(), '.collab', 'watch.json');

/** `~/.collab/watch-state.json`: event ids already notified (decision 6). */
export const watchStatePath = (): string => join(homedir(), '.collab', 'watch-state.json');
