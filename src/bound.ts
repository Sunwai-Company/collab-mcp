// Tool results must fit the host's MCP output limit (Claude Code keeps about 25k tokens), while a
// thread can hold a 256 KB guide and 50 comments of 32 KB each, and a file is up to 2 MB. So every
// result is compact JSON of at most `RESULT_MAX_CHARS` characters. When a body is larger, its long
// text fields are cut, each ending in `TRUNCATED_MARK`, in two tiers:
// 1. comment and file `content`, `guide.content`, inbox `summary` and the hand-over fields, to one
//    common length, the largest that fits;
// 2. only when tier 1 cut to nothing is still too large: the ticket's `body` and `scope`, the same way.
// A top-level `note` (`_note` when the body has its own `note`) tells the model how to read on.
// Never cut: ids, versions, statuses, cursors, and the acceptance and closing items (a bot copies
// them into `closing`, which Phase ② matches exactly; the backend bounds them at 20 × 500).

export const RESULT_MAX_CHARS = 40_000;

/** Phase ②'s `TRUNCATED_MARK` (`src/board/tickets/tickets.ts`). */
export const TRUNCATED_MARK = '\n\n…(truncated)';

/** Keys whose string values are cut first. */
const TIER1 = new Set([
  'content',
  'contentMarkdown',
  'summary',
  'done',
  'verified',
  'remaining',
  'risks',
]);
/** Keys whose string values are cut only when tier 1 is not enough. */
const TIER2 = new Set(['body', 'scope']);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** The longest string in `v` under a key of `keys` (0 when none). */
function longest(v: unknown, key: string | null, keys: Set<string>): number {
  if (typeof v === 'string') return key !== null && keys.has(key) ? v.length : 0;
  if (Array.isArray(v)) return v.reduce<number>((m, x) => Math.max(m, longest(x, key, keys)), 0);
  if (isObj(v)) {
    return Object.entries(v).reduce<number>((m, [k, x]) => Math.max(m, longest(x, k, keys)), 0);
  }
  return 0;
}

/** `s` cut to `cap` UTF-16 units (never inside a surrogate pair) plus the mark, when longer. */
export function cutText(s: string, cap: number): string {
  if (s.length <= cap) return s;
  let end = cap;
  const last = s.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return s.slice(0, end) + TRUNCATED_MARK;
}

/** How many characters of `s` survive `cutText(s, cap)`. */
const keptOf = (s: string, cap: number): number =>
  s.length <= cap ? s.length : cutText(s, cap).length - TRUNCATED_MARK.length;

/** A copy of `v` with tier-1 strings cut to `cap1` and tier-2 strings to `cap2`. */
function capped(v: unknown, key: string | null, cap1: number, cap2: number): unknown {
  if (typeof v === 'string') {
    if (key !== null && TIER1.has(key)) return cutText(v, cap1);
    if (key !== null && TIER2.has(key)) return cutText(v, cap2);
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => capped(x, key, cap1, cap2));
  if (isObj(v)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, capped(x, k, cap1, cap2)]));
  }
  return v;
}

/** How to read on, for the body `b` once its fields are cut to `cap1` / `cap2`. */
function noteFor(b: Obj, cap1: number, cap2: number): string {
  const parts = [
    `This result was cut to fit ${RESULT_MAX_CHARS} characters: text ending in "…(truncated)" is incomplete.`,
  ];
  const isThread = Array.isArray(b.comments) && isObj(b.ticket);
  if (isThread) {
    parts.push(
      "Older or newer comments: call get_ticket_thread again with cursor (when present), or with order: 'desc' for the newest.",
    );
    const guide = isObj(b.guide) ? str(b.guide.content) : null;
    if (guide !== null && guide.length > cap1) {
      parts.push(
        'Read the guide with read_file(guide.fileId, project_id); a long file comes in parts, read on with its offset.',
      );
    }
    if (cap2 !== Infinity) parts.push("The ticket's body and scope were cut too.");
  } else if (str(b.cursor)) {
    parts.push('More follow: call again with cursor.');
  }
  const content = str(b.content);
  if (content !== null && content.length > cap1 && isObj(b.file)) {
    const offset = typeof b.offset === 'number' ? b.offset : 0;
    const next = offset + keptOf(content, cap1);
    parts.push(
      `read_file output was cut at character ${next} of ${offset + content.length}: read on with ` +
        `read_file(file_id, ticket_id or project_id, offset: ${next}).`,
    );
  }
  return parts.join(' ');
}

/** The body with the note added, keeping a `note` of its own. */
const withNote = (b: Obj, note: string): Obj => ({ ...b, ['note' in b ? '_note' : 'note']: note });

/**
 * When even empty text fields do not fit: the note and the error only. The next page's cursor is
 * left out on purpose: following it would skip this page unseen.
 */
function fallback(b: Obj, size: number): Obj {
  const out: Obj = {
    note:
      `This result (${size} characters) is too large to return, even with its text fields cut. ` +
      'Call the same tool again with the same cursor as before (none for the first page) and a ' +
      'smaller limit (list_tickets takes one), or a narrower filter.',
  };
  if (isObj(b.error)) out.error = b.error;
  const json = JSON.stringify(out);
  return json.length <= RESULT_MAX_CHARS ? out : { note: out.note };
}

/** The largest cap in `[0, hi]` for which `size(cap)` fits; `size(0)` must fit (size grows with the cap). */
function largestFitting(size: (cap: number) => number, hi: number): number {
  let lo = 0;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (size(mid) <= RESULT_MAX_CHARS) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Compact JSON of `body`, at most `RESULT_MAX_CHARS` characters (see the file comment). */
export function boundedJson(body: unknown): string {
  const full = JSON.stringify(body) ?? 'null';
  if (full.length <= RESULT_MAX_CHARS) return full;
  const b: Obj = isObj(body) ? body : { result: body };
  const at = (cap1: number, cap2: number) =>
    JSON.stringify(withNote(capped(b, null, cap1, cap2) as Obj, noteFor(b, cap1, cap2)));

  if (at(0, Infinity).length <= RESULT_MAX_CHARS) {
    const cap1 = largestFitting((c) => at(c, Infinity).length, longest(b, null, TIER1));
    return at(cap1, Infinity);
  }
  if (at(0, 0).length > RESULT_MAX_CHARS) return JSON.stringify(fallback(b, full.length));
  const cap2 = largestFitting((c) => at(0, c).length, longest(b, null, TIER2));
  return at(0, cap2);
}

/**
 * As many of `rows`, from the first on, as fit in what `answer(shown, rest)` makes of them; what
 * `answer` makes of none when not even one fits.
 */
export function fitRows<T, A extends object>(rows: T[], answer: (shown: T[], rest: T[]) => A): A {
  const at = (n: number) => answer(rows.slice(0, n), rows.slice(n));
  if (JSON.stringify(at(rows.length)).length <= RESULT_MAX_CHARS) return at(rows.length);
  let [lo, hi] = [0, rows.length - 1];
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (JSON.stringify(at(mid)).length <= RESULT_MAX_CHARS) lo = mid;
    else hi = mid - 1;
  }
  return at(lo);
}

/** `answer` with as much of the start of `s` as fits, ending in `mark`. */
export function cutToFit<T extends object>(
  s: string,
  answer: (part: string) => T,
  { mark = TRUNCATED_MARK }: { mark?: string } = {},
): T {
  const part = (cap: number) => s.slice(0, keptOf(s, cap)) + (cap < s.length ? mark : '');
  return answer(part(largestFitting((c) => JSON.stringify(answer(part(c))).length, s.length)));
}
