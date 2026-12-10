// Small text helpers shared by the server and the watcher.

/** Characters that break a line or separate words: they become one space. */
const SEPARATORS = /[\p{Cc}\u{2028}\u{2029}\u{200B}\u{FEFF}]+/gu;

/**
 * Invisible characters that can hide, reorder or carry text: removed. That is every format
 * character (`\p{Cf}`: zero-width joiners and marks, bidi marks, embeddings, overrides and
 * isolates, invisible operators, the soft hyphen U+00AD, the Arabic letter mark U+061C, the
 * Mongolian vowel separator U+180E), the whole Unicode tag block U+E0000 to U+E007F, the
 * variation selectors (U+FE00 to U+FE0F and U+E0100 to U+E01EF, which can encode bytes after a
 * visible character), the combining grapheme joiner U+034F, the Hangul fillers (U+115F, U+1160,
 * U+3164, U+FFA0) and the Mongolian free variation selectors U+180B to U+180F. Together with
 * `SEPARATORS` this covers everything the injection scan of `mcp/tests/aiTextScan.ts` flags as
 * invisible.
 */
const INVISIBLE =
  /[\p{Cf}\u{AD}\u{34F}\u{61C}\u{115F}\u{1160}\u{180B}-\u{180F}\u{3164}\u{FE00}-\u{FE0F}\u{FFA0}\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]+/gu;

/**
 * One value of a line the AI reads: control, line and separator characters (`\p{Cc}` incl.
 * U+0085, U+2028, U+2029, U+200B, U+FEFF) and whitespace runs become one space; the invisible
 * characters of `INVISIBLE` are removed (a ZWJ emoji sequence falls apart into its emoji, and an
 * emoji loses its presentation selector); trimmed, cut to `max` code points, trimmed again (the
 * cut can leave a trailing space).
 */
export const cleanLine = (v: string, max = 200): string =>
  Array.from(v.replace(SEPARATORS, ' ').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim())
    .slice(0, max)
    .join('')
    .trim();

/**
 * A value placed inside 「」: its own corner brackets become white ones (『』), so it cannot close
 * the frame and continue as text of ours. The same rule as `inCorners` in the frontend brief.
 */
export const inCorners = (v: string): string => v.replace(/[「｢]/gu, '『').replace(/[」｣]/gu, '』');

/**
 * A value placed inside （） or (): its own parentheses become 〔〕, so it cannot close the frame.
 * The same rule as `inParens` in the frontend brief.
 */
export const inParens = (v: string): string => v.replace(/[（(]/gu, '〔').replace(/[）)]/gu, '〕');
