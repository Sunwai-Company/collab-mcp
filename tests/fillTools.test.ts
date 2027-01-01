/** What a person asked a bot to fill, through the tools (0.6.0). */
import { expect, it } from 'vitest';
import { RESULT_MAX_CHARS } from '../src/bound.js';
import { CollabClient } from '../src/client.js';
import { TOOLS } from '../src/tools.js';
import { fakeFetch, fakeKey, fakeSleep } from './helpers.js';

const BASE = 'https://api.example.test';
const id = (p: string, n = 1) => `${p}_01M6A6FT00X1ZPRN2BA9AY${String(n).padStart(4, '0')}`;
const at = { database_id: id('pg'), field_id: id('fd') };

async function run(name: string, args: object, body: unknown) {
  const f = fakeFetch(() => ({ status: 200, body }));
  const sleep = fakeSleep().sleep;
  const client = new CollabClient({
    apiBase: BASE,
    botKey: fakeKey(),
    fetchImpl: f.fetchImpl,
    sleep,
  });
  const deps = { newKey: () => 'k', readFile: async () => new Uint8Array(), cwd: () => '.' };
  const { content } = await TOOLS[name]!.run(client, { ...at, ...args }, deps);
  const text = content[0]?.type === 'text' ? content[0].text : '';
  const sent = f.calls.map((c) => [`${c.method} ${c.url.slice(BASE.length)}`, c.body]);
  return { text, body: JSON.parse(text), sent };
}

it('reads what it was asked, whole rows only, and fills one', async () => {
  const rows = [1, 2, 3].map((n) => ({ rowId: id('tk', n), source: '字'.repeat(16_000) }));
  const part = await run('get_fill_request', {}, { fillId: 'jb_1', rows, nextCursor: null });
  expect(part.sent[0]![0]).toBe(`GET /pages/${at.database_id}/fills/${at.field_id}/rows`);
  expect(part.text.length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
  expect(part.body).toEqual({ fillId: 'jb_1', rows: rows.slice(0, 2), nextCursor: id('tk', 2) });

  const cell = { fill_id: 'jb_1', row_id: id('tk'), source_hash: 'a.b', idempotency_key: 'k1' };
  const done = await run('fill_field', { ...cell, text: '一句話' }, { rowId: id('tk'), left: 2 });
  const [[where, body]] = done.sent as [[string, string]];
  expect(where).toBe(`PUT /pages/${at.database_id}/fills/${at.field_id}/rows/${id('tk')}`);
  const sent = { fillId: 'jb_1', sourceHash: 'a.b', text: '一句話', idempotencyKey: 'mcp:k1' };
  expect(JSON.parse(body)).toEqual(sent);
});
