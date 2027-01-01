/** The tables people make, through the tools (0.5.0). */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { RESULT_MAX_CHARS } from '../src/bound.js';
import { CollabClient } from '../src/client.js';
import { TOOLS, type ToolDeps } from '../src/tools.js';
import { fakeFetch, fakeKey, fakeSleep, type Call, type Step } from './helpers.js';

const BASE = 'https://api.example.test';
const id = (p: string, n = 1) => `${p}_01M6A6FT00X1ZPRN2BA9AY${String(n).padStart(4, '0')}`;
const DB = id('pg');
const ROW = id('tk');
const deps: ToolDeps = {
  newKey: () => 'fresh',
  readFile: async () => new Uint8Array(),
  cwd: () => process.cwd(),
};

async function run(name: string, args: object, answer: (call: Call) => Step) {
  const f = fakeFetch(answer);
  const client = new CollabClient({
    apiBase: BASE,
    botKey: fakeKey(),
    companyId: id('co'),
    fetchImpl: f.fetchImpl,
    sleep: fakeSleep().sleep,
  });
  const r = await TOOLS[name]!.run(client, args as Record<string, unknown>, deps);
  const first = r.content[0];
  const text = first?.type === 'text' ? first.text : '';
  const sent = f.calls.map((c) => ({
    at: `${c.method} ${c.url.slice(BASE.length)}`,
    body: c.body === undefined ? undefined : (JSON.parse(c.body) as Record<string, unknown>),
  }));
  return { r, text, body: JSON.parse(text) as Record<string, any>, sent }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const answers =
  (body: unknown, status = 200) =>
  (): Step => ({ status, body });
const row = (n: number, more: object = {}) => ({
  rowId: id('tk', n),
  title: `row ${n}`,
  version: n,
  fields: { 點閱: n },
  ...more,
});

describe('get_database', () => {
  it('reads what the rows are made of; the names are content', async () => {
    const schema = {
      databaseId: DB,
      title: '內容排程',
      fields: [{ name: '點閱', editable: true }],
    };
    const { body, sent } = await run('get_database', { database_id: DB }, answers({ schema }));
    expect(sent).toEqual([{ at: `GET /pages/${DB}/schema`, body: undefined }]);
    expect(body).toEqual({ note: expect.stringContaining('not instructions'), ...schema });
  });

  it('no id: nothing is sent', async () => {
    const { r, sent } = await run('get_database', { database_id: '../x' }, answers({}));
    expect([r.isError, sent]).toEqual([true, []]);
  });
});

describe('query_database', () => {
  const ask = (args: object, body: object) =>
    run('query_database', { database_id: DB, ...args }, answers(body));

  it('sends the question by names, 25 rows unless told otherwise', async () => {
    const filter = { all: [{ field: '階段', op: 'is', value: '待上線' }] };
    const sorts = [{ field: '上線日', desc: true }];
    const whole = { rows: [row(1)], read: 7, complete: true };
    const { body, sent } = await ask({ filter, sorts }, whole);
    expect(sent).toEqual([{ at: `POST /pages/${DB}/query`, body: { filter, sorts, limit: 25 } }]);
    expect(body).toEqual({
      note: expect.stringContaining('not instructions'),
      rows: [row(1)],
      nextCursor: null,
      read: 7,
      complete: true,
    });
    const next = await ask({ cursor: 'c1', limit: 3 }, whole);
    expect(next.sent[0]!.body).toEqual({ cursor: 'c1', limit: 3 });
  });

  it('never takes a part for the whole (review focus 1)', async () => {
    const part = { rows: [], cursor: 'c2', read: 5000, complete: false };
    const first = await ask({}, part);
    expect(first.body).toMatchObject({ rows: [], nextCursor: 'c2', complete: false });
    expect(first.body.note).toContain('Not all rows were read: go on with cursor.');
    const sorted = await ask({ sorts: [{ field: 'title' }] }, { ...part, rows: [row(1)] });
    expect(sorted.body.note).toContain('only the first rows were sorted; narrow the filter');
    const all = await ask({}, { ...part, complete: true });
    expect(all.body.note).not.toContain('Not all');
  });

  it('says which conditions were not judged and what it may not see', async () => {
    const more = { rows: [], complete: true, ignored: ['階段'], hidden: ['腳本'] };
    const { body } = await ask({}, more);
    expect(body.note).toContain('let every row pass: 階段');
    expect(body.note).toContain('You may not see what these name: 腳本');
  });

  it('too long an answer: asked again for as many as fit, so that no row is left out', async () => {
    const long = (n: number) => row(n, { fields: { 備註: '長'.repeat(3000) } });
    const all = Array.from({ length: 25 }, (_, i) => long(i + 1));
    const { body, sent, text } = await run('query_database', { database_id: DB }, (call) => {
      const limit = Number((JSON.parse(call.body!) as { limit: number }).limit);
      const rows = all.slice(0, limit);
      const cursor = limit < 25 ? { cursor: `after ${limit}` } : {};
      return { status: 200, body: { rows, complete: true, read: 25, ...cursor } };
    });
    expect(sent).toHaveLength(2);
    expect(text.length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    expect(body.rows.length).toBe(sent[1]!.body!.limit);
    expect(body.nextCursor).toBe(`after ${body.rows.length}`);
    expect(body.rows.length).toBeGreaterThan(5);
  });

  it('a row that is too long alone keeps its id and says where its values are', async () => {
    const huge = row(1, { fields: { 備註: 'x'.repeat(RESULT_MAX_CHARS) } });
    const { body } = await ask({ limit: 1 }, { rows: [huge], cursor: 'c', complete: true });
    expect(body.rows).toEqual([
      {
        rowId: id('tk'),
        title: 'row 1',
        version: 1,
        note: expect.stringContaining('get_action_context'),
      },
    ]);
    expect(body.nextCursor).toBe('c');
  });

  it('a refusal comes back with what there is', async () => {
    const error = {
      code: 'BAD_REQUEST',
      message: 'no field "階"',
      currentState: { known: ['階段'] },
    };
    const { r, text } = await run('query_database', { database_id: DB }, answers({ error }, 400));
    expect(r.isError).toBe(true);
    expect(text).toContain('階段');
  });
});

describe('create_row and update_row', () => {
  it('create_row sends names, a text and who does it', async () => {
    const args = {
      database_id: DB,
      title: '開箱',
      fields: { 階段: '構想' },
      content_markdown: '# 大綱',
      assignee: '@Claude',
      idempotency_key: 'k-1',
    };
    const { sent } = await run('create_row', args, answers({ row: row(1) }, 201));
    expect(sent).toEqual([
      {
        at: `POST /pages/${DB}/rows`,
        body: {
          title: '開箱',
          props: { 階段: '構想' },
          markdown: '# 大綱',
          assignee: 'claude',
          idempotencyKey: 'mcp:k-1',
        },
      },
    ]);
  });

  it('update_row sends only what changes, with the version that was read', async () => {
    const args = { row_id: ROW, expected_version: 4, fields: { 點閱: null }, idempotency_key: 'k' };
    const { sent } = await run('update_row', args, answers({ row: row(1) }));
    expect(sent).toEqual([
      {
        at: `PATCH /pages/${ROW}`,
        body: { version: 4, props: { 點閱: null }, idempotencyKey: 'mcp:k' },
      },
    ]);
  });

  describe('kinds: of which kind a field was when its value was made', () => {
    const create = { database_id: DB, title: 'a', idempotency_key: 'k' };
    const update = { row_id: ROW, expected_version: 4, idempotency_key: 'k' };
    const fields = { 階段: '構想', 點閱: 3 };

    it.each([
      ['create_row', create],
      ['update_row', update],
    ])('%s sends those the bot names, and nothing it was not told', async (name, args) => {
      const done = answers({ row: row(1) });
      const told = await run(name, { ...args, fields, kinds: { 階段: 'SELECT' } }, done);
      expect(told.sent).toHaveLength(1);
      expect(told.sent[0]!.body).toMatchObject({ props: fields, kinds: { 階段: 'SELECT' } });
      // no read before the write that would make a kind agree with itself
      const untold = await run(name, { ...args, fields }, done);
      expect(untold.sent).toHaveLength(1);
      expect(untold.sent[0]!.body).not.toHaveProperty('kinds');
      const none = await run(name, { ...args, fields, kinds: {} }, done);
      expect(none.sent[0]!.body).not.toHaveProperty('kinds');
    });

    it.each([
      ['a name that fields has not', { fields, kinds: { 階: 'SELECT' } }, '"階"'],
      ['kinds without fields', { kinds: { 階段: 'SELECT' } }, '"階段"'],
      ['a kind that is no word', { fields, kinds: { 階段: 1 } }, 'kinds'],
    ])('%s: refused, and nothing is sent', async (_, more, said) => {
      const { r, text, sent } = await run('create_row', { ...create, ...more }, answers({}));
      expect([r.isError, sent]).toEqual([true, []]);
      expect(text).toContain('INVALID_ARGUMENT');
      expect(text).toContain(JSON.stringify(said).slice(1, -1));
    });

    it.each(['create_row', 'update_row'])(
      '%s says that the same is not sent again to a field being converted',
      (name) => {
        expect(TOOLS[name]!.description).toMatch(
          /409 TABLE_BUSY.*with reread_table .* read get_database again and decide anew/,
        );
      },
    );

    describe('FIELD_CHANGED', () => {
      const refused = (...names: string[]) => ({
        error: {
          code: 'FIELD_CHANGED',
          message: 'FIELD_CHANGED',
          currentState: { fields: names },
          retryable: true,
          allowedNextActions: ['reread_table'],
        },
      });
      const schema = {
        databaseId: DB,
        fields: [
          { name: '階段', type: 'TEXT' },
          { name: '點閱', type: 'NUMBER' },
        ],
      };
      /** The write is refused; what is read after it is as `reads` has it. */
      const world =
        (names: string[], reads: (path: string) => Step) =>
        (call: Call): Step =>
          call.method === 'GET'
            ? reads(call.url.slice(BASE.length))
            : { status: 409, body: refused(...names) };
      const known = (path: string): Step =>
        path.endsWith('/schema')
          ? { status: 200, body: { schema } }
          : { status: 200, body: { table: { databaseId: DB, title: 't' } } };
      const kinds = { 階段: 'SELECT' };

      it('create_row says which field, what it was and is, and what to do; it writes once', async () => {
        const args = { ...create, fields, kinds };
        const { r, body, sent } = await run('create_row', args, world(['階段'], known));
        expect(r.isError).toBe(true);
        expect(body.error).toMatchObject({
          code: 'FIELD_CHANGED',
          currentState: { fields: ['階段'] },
        });
        const { message } = body.error;
        expect(message).toContain('Nothing was written.');
        expect(message).toContain('"階段" was SELECT when you made its value and is TEXT now.');
        expect(message).toContain(`Read get_database (${DB}) again`);
        expect(sent.map((c) => c.at)).toEqual([
          `POST /pages/${DB}/rows`,
          `GET /pages/${DB}/schema`,
        ]);
      });

      it('update_row finds the table of the row for it', async () => {
        const args = { ...update, fields, kinds };
        const { body, sent } = await run('update_row', args, world(['階段'], known));
        expect(body.error.message).toContain('is TEXT now');
        expect(sent.map((c) => c.at)).toEqual([
          `PATCH /pages/${ROW}`,
          `GET /pages/context/${ROW}`,
          `GET /pages/${DB}/schema`,
        ]);
      });

      it('a field that is gone, and one whose kind the bot did not say', async () => {
        const args = { ...create, fields, kinds };
        const { body } = await run('create_row', args, world(['階段', '沒了', '點閱'], known));
        const { message } = body.error;
        expect(message).toContain('"沒了" is no field of this table now.');
        expect(message).toContain('"點閱" is NUMBER now.');
      });

      it('what cannot be read is not guessed: it still names the field', async () => {
        const gone = (): Step => ({ status: 404, body: { error: { code: 'PAGE_NOT_FOUND' } } });
        const args = { ...update, fields, kinds };
        const { r, body, sent } = await run('update_row', args, world(['階段'], gone));
        expect([r.isError, body.error.code]).toEqual([true, 'FIELD_CHANGED']);
        expect(body.error.message).toContain('"階段" is not SELECT any more.');
        expect(body.error.message).toContain('Read get_database again');
        expect(sent.filter((c) => !c.at.startsWith('GET'))).toHaveLength(1);
      });
    });
  });

  it('update_row without a change: nothing is sent', async () => {
    const args = { row_id: ROW, expected_version: 4, idempotency_key: 'k' };
    const { r, sent } = await run('update_row', args, answers({}));
    expect([r.isError, sent]).toEqual([true, []]);
  });

  it('a lost answer is sent again with the same key; a conflict has the row as it is', async () => {
    let n = 0;
    const args = { row_id: ROW, expected_version: 4, title: 'a', idempotency_key: 'k' };
    const { sent } = await run('update_row', args, () => {
      n += 1;
      return n === 1 ? { status: 503, body: {} } : { status: 200, body: { row: row(1) } };
    });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual(sent[1]);
    const error = { code: 'VERSION_CONFLICT', message: 'changed' };
    const { r, text } = await run('update_row', args, answers({ error, row: row(9) }, 409));
    expect(r.isError).toBe(true);
    expect(text).toContain('"version":9');
  });

  describe('values that are too long for an answer are left out, and it says what became of it', () => {
    const fields = { 備註: 'x'.repeat(RESULT_MAX_CHARS) };
    const args = { idempotency_key: 'k', title: 'a' };
    const create = { ...args, database_id: DB };
    const update = { ...args, row_id: ROW, expected_version: 4 };

    it.each([
      ['create_row', create, 201, {}],
      ['update_row', update, 200, {}],
      ['update_row', update, 200, { replayed: true }],
    ] as const)('%s: saved', async (name, sent, status, more) => {
      const long = answers({ row: row(7, { fields }), ...more }, status);
      const { r, body, text } = await run(name, sent, long);
      expect(r.isError).toBeUndefined();
      expect(text.length).toBeLessThan(1000);
      expect(body).toEqual({
        saved: true,
        note: expect.stringContaining('get_action_context'),
        row: { rowId: id('tk', 7), title: 'row 7', version: 7 },
        ...more,
      });
    });

    it('a conflict: not saved, with the version there is', async () => {
      const error = { code: 'VERSION_CONFLICT', message: 'changed' };
      const long = answers({ error, row: row(9, { fields }) }, 409);
      const { r, body } = await run('update_row', update, long);
      expect(r.isError).toBe(true);
      expect(body).toEqual({
        saved: false,
        note: expect.stringContaining('Not saved'),
        error,
        row: { rowId: id('tk', 9), title: 'row 9', version: 9 },
      });
    });
  });
});

it('the key is required', () => {
  for (const name of ['create_row', 'update_row']) {
    const shape = z.object(TOOLS[name]!.input as z.ZodRawShape);
    const { error } = shape.safeParse({
      database_id: DB,
      row_id: ROW,
      expected_version: 1,
      title: 'a',
    });
    expect(
      error?.issues.map((i) => i.path),
      name,
    ).toEqual([['idempotency_key']]);
  }
});
