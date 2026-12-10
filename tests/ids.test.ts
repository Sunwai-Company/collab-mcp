import { describe, expect, it } from 'vitest';
import { isEntityId } from '../src/ids.js';

const ULID = '01JDQ8ZK3M4N5P6Q7R8S9T0VWX';

describe('isEntityId', () => {
  it('accepts {prefix}_ plus a 26-character Crockford ULID', () => {
    for (const p of ['pj', 'tk', 'fl', 'bt', 'ms', 'ev', 'co'] as const) {
      expect(isEntityId(p, `${p}_${ULID}`), p).toBe(true);
    }
    expect(isEntityId('tk', 'tk_01M6A6FT00X1ZPRN2BA9AY7CFX')).toBe(true);
  });

  it('rejects path tricks, other prefixes, wrong lengths, lower case and I L O U', () => {
    const bad: unknown[] = [
      '../companies/x',
      `tk_${ULID}/../x`,
      `tk_${ULID}?a=1`,
      `tk_${ULID}#`,
      `tk_${ULID}\n`,
      ` tk_${ULID}`,
      `pj_${ULID}`,
      `tk${ULID}`,
      `tk_${ULID.slice(1)}`,
      `tk_${ULID}0`,
      `tk_${ULID.toLowerCase()}`,
      `tk_${'I'.repeat(26)}`,
      `tk_${'L'.repeat(26)}`,
      `tk_${'O'.repeat(26)}`,
      `tk_${'U'.repeat(26)}`,
      'tk_..',
      '',
      undefined,
      null,
      42,
      { toString: () => `tk_${ULID}` },
    ];
    for (const s of bad) expect(isEntityId('tk', s), String(s)).toBe(false);
  });
});
