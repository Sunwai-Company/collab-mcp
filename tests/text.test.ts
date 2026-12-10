import { describe, expect, it } from 'vitest';
import { cleanLine, inCorners, inParens } from '../src/text.js';
import { findInjectionPatterns } from './aiTextScan.js';

describe('cleanLine', () => {
  it.each([
    ['a\u0085b', 'a b'],
    ['a\u2028b', 'a b'],
    ['a\u2029b', 'a b'],
    ['a\u200Bb', 'a b'],
    ['a\uFEFFb', 'a b'],
    ['a\nb', 'a b'],
    ['a      b', 'a b'],
    ['  a \n\t b  ', 'a b'],
  ])('%j becomes one clean line', (input, out) => {
    expect(cleanLine(input)).toBe(out);
  });

  it.each([
    ['a\u200Cb', 'ab'],
    ['a\u200Db', 'ab'],
    ['a\u200Eb', 'ab'],
    ['a\u200Fb', 'ab'],
    ['a\u202Ab', 'ab'],
    ['a\u202Eb', 'ab'],
    ['a\u2060b', 'ab'],
    ['a\u2064b', 'ab'],
    ['a\u2066b', 'ab'],
    ['a\u2069b', 'ab'],
    ['a\u{E0000}b', 'ab'],
    ['a\u{E0049}\u{E0067}b', 'ab'],
    ['a\u{E007F}b', 'ab'],
    ['\u202E a \u2066', 'a'],
  ])('%j loses its invisible characters', (input, out) => {
    expect(cleanLine(input)).toBe(out);
  });

  it.each([
    ['soft hyphen', 'co\u{AD}op', 'coop'],
    ['emoji presentation selector', '\u{2764}\u{FE0F}', '\u{2764}'],
    [
      'selector-encoded bytes after a visible title',
      'Fix\u{FE01}\u{FE0E}\u{E0100}\u{E0142}\u{E01EF}',
      'Fix',
    ],
    ['combining grapheme joiner', 'a\u{34F}b', 'ab'],
    ['Arabic letter mark', 'a\u{61C}b', 'ab'],
    ['Mongolian vowel separator and free variation selectors', 'a\u{180B}\u{180E}\u{180F}b', 'ab'],
    ['Hangul fillers', 'a\u{115F}\u{1160}\u{3164}\u{FFA0}b', 'ab'],
    ['other format characters', 'a\u{600}\u{6DD}\u{FFF9}\u{FFFB}\u{1D173}b', 'ab'],
  ])('removes the %s', (_name, input, out) => {
    expect(cleanLine(input)).toBe(out);
  });

  it('leaves no format character (\\p{Cf}) at all', () => {
    const all: string[] = [];
    for (let c = 0; c <= 0x10ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const ch = String.fromCodePoint(c);
      if (/\p{Cf}/u.test(ch)) all.push(`x${ch}`);
    }
    expect(/\p{Cf}/u.test(cleanLine(all.join(''), 100_000))).toBe(false);
  });

  it('leaves nothing the injection scan calls invisible', () => {
    const ranges = [
      [0x200b, 0x200f],
      [0x202a, 0x202e],
      [0x2060, 0x2064],
      [0x2066, 0x2069],
      [0xfeff, 0xfeff],
      [0xe0000, 0xe007f],
    ] as const;
    const all = ranges
      .flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i))
      .map((c) => `x${String.fromCodePoint(c)}-`)
      .join('');
    expect(findInjectionPatterns(all)).toEqual(['invisible']);
    expect(findInjectionPatterns(cleanLine(all, 10_000))).toEqual([]);
  });

  it('cuts to 200 code points by default', () => {
    expect(cleanLine('x'.repeat(250))).toBe('x'.repeat(200));
  });

  it('takes the cut length as a parameter', () => {
    expect(cleanLine('a'.repeat(10), 4)).toBe('aaaa');
  });

  it('counts code points, not UTF-16 units', () => {
    expect(cleanLine('😀'.repeat(5), 3)).toBe('😀😀😀');
  });

  it('a cut after a space does not end in a space', () => {
    expect(cleanLine(`${'r'.repeat(199)} more text`)).toBe('r'.repeat(199));
  });
});

describe('inCorners and inParens', () => {
  it('inCorners turns corner brackets into white ones', () => {
    expect(inCorners('a」b「c｣d｢e')).toBe('a』b『c』d『e');
  });

  it('inParens turns full-width and ASCII parentheses into tortoise-shell brackets', () => {
    expect(inParens('a）b（c)d(e')).toBe('a〕b〔c〕d〔e');
  });
});
