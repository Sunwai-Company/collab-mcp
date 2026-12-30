import { describe, expect, it } from 'vitest';
import { RESULT_MAX_CHARS } from '../src/bound.js';
import { CollabClient } from '../src/client.js';
import {
  ATTACH_FILE,
  FINISH_UPLOAD,
  START_UPLOAD,
  TOOLS,
  type ToolDeps,
  type ToolResult,
} from '../src/tools.js';
import { fakeFetch, fakeKey, fakeSleep, type Call, type Step } from './helpers.js';

const BASE = 'https://api.example.test';
const id = (p: string, n = 1) => `${p}_01M6A6FT00X1ZPRN2BA9AY${String(n).padStart(4, '0')}`;
const [CID, PID, PG, TK, BK, TH, FL] = ['co', 'pj', 'pg', 'tk', 'bk', 'th', 'fl'].map((p) =>
  id(p),
) as [string, string, string, string, string, string, string];

const deps: ToolDeps = {
  newKey: () => 'fresh',
  readFile: async () => new TextEncoder().encode('a,b\n1,2\n'),
  cwd: () => process.cwd(),
};

const ALL: typeof TOOLS = {
  ...TOOLS,
  attach_file: ATTACH_FILE,
  start_upload: START_UPLOAD,
  finish_upload: FINISH_UPLOAD,
};

async function run(
  name: string,
  args: Record<string, unknown>,
  answer: (call: Call) => Step = () => ({ status: 200, body: {} }),
) {
  const f = fakeFetch(answer);
  const client = new CollabClient({
    apiBase: BASE,
    botKey: fakeKey(),
    companyId: CID,
    fetchImpl: f.fetchImpl,
    sleep: fakeSleep().sleep,
  });
  const r: ToolResult = await ALL[name]!.run(client, args, deps);
  const first = r.content[0];
  const text = first?.type === 'text' ? first.text : '';
  return {
    r,
    text,
    body: JSON.parse(text) as Record<string, unknown>,
    sent: f.calls.map((c) => [
      c.method,
      c.url.slice(BASE.length),
      c.body === undefined ? undefined : JSON.parse(c.body),
    ]),
    calls: f.calls,
  };
}
const refusal = (status: number, code: string) => () => ({
  status,
  body: { error: { code, message: 'no', retryable: false } },
});

/** One allowed call of each tool: what it sends, and what comes back when the server refuses. */
const ALLOWED: [string, Record<string, unknown>, unknown[], [number, string]][] = [
  [
    'get_action_context',
    { target_id: TK },
    ['GET', `/pages/context/${TK}`, undefined],
    [404, 'NOT_FOUND'],
  ],
  [
    'get_page_outline',
    { page_id: PG, cursor: BK },
    ['GET', `/pages/${PG}/outline?cursor=${BK}`, undefined],
    [404, 'NOT_FOUND'],
  ],
  [
    'get_blocks',
    { page_id: PG, block_ids: [BK, id('bk', 2)] },
    ['GET', `/pages/${PG}/blocks?ids=${BK}%2C${id('bk', 2)}`, undefined],
    [404, 'NOT_FOUND'],
  ],
  [
    'get_page_markdown',
    { page_id: TK },
    ['GET', `/pages/${TK}/markdown`, undefined],
    [404, 'NOT_FOUND'],
  ],
  [
    'write_block',
    {
      page_id: PG,
      block_id: BK,
      op: 'propose_diff',
      proposed_op: 'insert_after',
      content_markdown: 'new',
      expected_version: 5,
      idempotency_key: 'k-1',
    },
    [
      'POST',
      `/pages/${PG}/blocks`,
      {
        op: 'propose_diff',
        blockId: BK,
        proposedOp: 'insert_after',
        markdown: 'new',
        expectedVersion: 5,
        idempotencyKey: 'mcp:k-1',
      },
    ],
    [403, 'BLOCK_LOCKED'],
  ],
  [
    'create_page',
    {
      project_id: PID,
      parent_id: PG,
      title: 'Plan',
      content_markdown: '# a',
      idempotency_key: 'k-1',
    },
    [
      'POST',
      `/pages/companies/${CID}/projects/${PID}/pages`,
      { title: 'Plan', parentId: PG, markdown: '# a', idempotencyKey: 'mcp:k-1' },
    ],
    [403, 'PERMISSION_DENIED'],
  ],
  [
    'search',
    { query: 'web site & 設計', cursor: '50' },
    [
      'GET',
      `/pages/companies/${CID}/search?q=web%20site%20%26%20%E8%A8%AD%E8%A8%88&cursor=50`,
      undefined,
    ],
    [400, 'VALIDATION_FAILED'],
  ],
  [
    'resume_turns',
    { target_id: PG, next_bot: '@Codex', reason: 'Clear now.', idempotency_key: 'k-1' },
    [
      'POST',
      `/pages/${PG}/threads/MAIN/resume`,
      { next: 'codex', note: 'Clear now.', idempotencyKey: 'mcp:k-1' },
    ],
    [403, 'RESUME_NOT_ALLOWED'],
  ],
];

describe('each page tool', () => {
  it.each(ALLOWED)('%s sends one request', async (name, args, sent) => {
    const { r, sent: got } = await run(name, args);
    expect(got).toEqual([sent]);
    expect(r.isError).toBeFalsy();
  });

  it.each(ALLOWED)(
    '%s hands a refusal back as it is',
    async (name, args, _sent, [status, code]) => {
      const { r, body } = await run(name, args, refusal(status, code));
      expect(r.isError).toBe(true);
      expect(body).toEqual({ error: { code, message: 'no', retryable: false } });
    },
  );

  it.each([
    ['get_action_context', { target_id: 'pg_../x' }],
    ['get_action_context', { target_id: BK }], // a block needs its page
    ['get_page_outline', { page_id: 'web' }],
    ['get_blocks', { page_id: PG, block_ids: [] }],
    ['get_blocks', { page_id: PG, block_ids: Array.from({ length: 51 }, (_, n) => id('bk', n)) }],
    ['get_blocks', { page_id: PG, block_ids: [`${BK},x`] }],
    ['get_page_markdown', { page_id: PG, block_ids: [BK], cursor: BK }],
    [
      'write_block',
      { page_id: PG, block_id: BK, op: 'replace', content_markdown: 'x', expected_version: 1 },
    ],
    [
      'write_block',
      {
        page_id: PG,
        block_id: BK,
        op: 'replace',
        content_markdown: 'x',
        idempotency_key: 'k',
      },
    ],
    [
      'write_block',
      {
        page_id: PG,
        block_id: BK,
        op: 'replace',
        proposed_op: 'delete',
        content_markdown: 'x',
        expected_version: 1,
        idempotency_key: 'k',
      },
    ],
    ['create_page', { project_id: PID, title: 'x', content_markdown: '' }],
    ['search', { query: ' ' }],
    ['search', { query: 'ab', cursor: 'x' }],
    ['get_file', { file_id: FL, page_id: 'x' }],
    ['resume_turns', { target_id: PG, next_bot: 'codex', reason: ' ', idempotency_key: 'k' }],
    ['resume_turns', { target_id: PG, next_bot: 'codex', reason: 'x' }],
  ])('%s refuses a wrong argument and sends nothing: %j', async (name, args) => {
    const { sent, body } = await run(name, args);
    expect(sent).toEqual([]);
    expect(body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  });
});

describe('get_action_context', () => {
  it('takes a ticket number, and a block with its page', async () => {
    expect((await run('get_action_context', { target_id: 'WEB-14' })).sent[0]![1]).toBe(
      '/pages/context/WEB-14',
    );
    const { sent } = await run('get_action_context', { target_id: BK, page_id: PG });
    expect(sent[0]![1]).toBe(`/pages/context/${BK}?pageId=${PG}`);
  });
});

describe('get_page_outline', () => {
  it('says so when nothing changed', async () => {
    const etag = 'W/"pg-7"';
    const { r, body, calls } = await run(
      'get_page_outline',
      { page_id: PG, if_none_match: etag },
      () => ({ status: 304 }),
    );
    expect(calls[0]!.headers['if-none-match']).toBe(etag);
    expect(r.isError).toBeFalsy();
    expect(body).toEqual({ unchanged: true, etag });
  });

  it('what does not fit is on the next page, and nothing is lost', async () => {
    const blocks = Array.from({ length: 200 }, (_, n) => ({
      blockId: id('bk', n),
      type: 'heading',
      heading: 'h'.repeat(400),
    }));
    const { text, body } = await run('get_page_outline', { page_id: PG }, () => ({
      status: 200,
      body: { pageId: PG, etag: 'e', blocks, nextCursor: null },
    }));
    expect(text.length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    const shown = body.blocks as { blockId: string }[];
    expect(shown.length).toBeGreaterThan(50);
    expect(shown.length).toBeLessThan(200);
    expect(body.nextCursor).toBe(shown.at(-1)!.blockId);
  });
});

describe('get_blocks', () => {
  it('names the blocks that are not there, and those that did not fit', async () => {
    const [a, b, c] = [id('bk', 1), id('bk', 2), id('bk', 3)];
    const row = (i: string) => ({ id: i, data: { text: 'x'.repeat(25_000) } });
    const { text, body } = await run('get_blocks', { page_id: PG, block_ids: [a, b, c] }, () => ({
      status: 200,
      body: { blocks: [row(a), row(c)] },
    }));
    expect(text.length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    expect((body.blocks as { id: string }[]).map((x) => x.id)).toEqual([a]);
    expect(body.notFound).toEqual([b]);
    expect(body.notShown).toEqual([c]);
  });

  it('one that never fits is named, with where to read it', async () => {
    const row = { id: BK, data: { text: '\n'.repeat(30_000) } };
    const { body } = await run('get_blocks', { page_id: PG, block_ids: [BK] }, () => ({
      status: 200,
      body: { blocks: [row] },
    }));
    expect(body.notShown).toEqual([BK]);
    expect(body.note).toContain('get_page_markdown');
  });
});

describe('get_page_markdown', () => {
  const mark = (n: number) => `<!-- [${id('bk', n)} | v1 | EDITABLE | last_by:HUMAN] -->`;
  const page = (sizes: number[]) =>
    ['---\npage_id: x\n---\n', ...sizes.map((s, n) => `${mark(n)}\n${'y'.repeat(s)}\n`)].join('\n');
  const answer = (markdown: string, nextCursor: string | null) => () => ({
    status: 200,
    body: { pageId: PG, etag: 'e', markdown, nextCursor },
  });

  it('is cut between two blocks, and the cursor goes on after the last one shown', async () => {
    const { text, body } = await run(
      'get_page_markdown',
      { page_id: PG },
      answer(page([15_000, 15_000, 15_000]), null),
    );
    expect(text.length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    expect(body.markdown).toContain(mark(1));
    expect(body.markdown).not.toContain(mark(2));
    expect(body.nextCursor).toBe(id('bk', 1));
  });

  it('with block_ids the ones left out are named', async () => {
    const ids = [0, 1, 2].map((n) => id('bk', n));
    const { body } = await run(
      'get_page_markdown',
      { page_id: PG, block_ids: ids },
      answer(page([15_000, 15_000, 15_000]), null),
    );
    expect(body.notShown).toEqual([id('bk', 2)]);
    expect(body.nextCursor).toBeNull();
  });

  it('a page that fits comes as it is, with the cursor of the server', async () => {
    const { body } = await run('get_page_markdown', { page_id: PG }, answer(page([10]), BK));
    expect(body).toEqual({ pageId: PG, etag: 'e', markdown: page([10]), nextCursor: BK });
  });

  it('one block that does not fit is cut, says so, and the rest follows', async () => {
    const { text, body } = await run(
      'get_page_markdown',
      { page_id: PG },
      answer(`${mark(0)}\n${'\n'.repeat(30_000)}\n${mark(1)}\nend`, null),
    );
    expect(text.length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    expect(body.markdown).toContain('…(truncated)');
    expect(body.nextCursor).toBe(id('bk', 0));
  });
});

describe('write_block', () => {
  const base = { page_id: PG, expected_version: 0, idempotency_key: 'k-1' };

  it('inserts at the start, and deletes without text', async () => {
    const first = { ...base, block_id: null, op: 'insert_after', content_markdown: 'x' };
    expect((await run('write_block', first)).sent[0]![2]).toMatchObject({
      op: 'insert_after',
      blockId: null,
      expectedVersion: 0,
    });
    const del = { ...base, block_id: BK, op: 'delete', expected_version: 2 };
    expect((await run('write_block', del)).sent[0]![2]).toEqual({
      op: 'delete',
      blockId: BK,
      expectedVersion: 2,
      idempotencyKey: 'mcp:k-1',
    });
  });

  it('is sent again after a failure, with the same key', async () => {
    let n = 0;
    const { calls, r } = await run(
      'write_block',
      { ...base, block_id: BK, op: 'replace', content_markdown: 'x', expected_version: 1 },
      () => (++n === 1 ? { status: 502, body: {} } : { status: 200, body: { applied: true } }),
    );
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).toBe(calls[0]!.body);
    expect(r.isError).toBeFalsy();
  });

  it('a conflict keeps its code and versions, however long the three texts are', async () => {
    const long = { contentMarkdown: 'z'.repeat(32_000) };
    const { text, body } = await run(
      'write_block',
      { ...base, block_id: BK, op: 'replace', content_markdown: 'x', expected_version: 1 },
      () => ({
        status: 409,
        body: {
          error: {
            code: 'BLOCK_VERSION_CONFLICT',
            conflict: {
              base: { version: 1, ...long },
              current: { version: 2, ...long },
              yourChange: long,
            },
            retriesRemaining: 1,
          },
        },
      }),
    );
    expect(text.length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    expect(body.error).toMatchObject({
      code: 'BLOCK_VERSION_CONFLICT',
      conflict: { current: { version: 2 } },
      retriesRemaining: 1,
    });
  });
});

describe('list_pages', () => {
  const pages = Array.from({ length: 230 }, (_, n) => ({
    pageId: id('pg', n),
    kind: 'DOC',
    title: `t${n}`,
    icon: '📄',
    parentId: null,
    order: 'a',
    level: 'EDIT',
  }));
  const tree = () => ({ status: 200, body: { pages } });

  it('goes through all of them, 100 at a time', async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let n = 0; n < 5; n += 1) {
      const { body, sent } = await run('list_pages', { project_id: PID, cursor }, tree);
      expect(sent[0]![1]).toBe(`/pages/companies/${CID}/projects/${PID}/tree`);
      seen.push(...(body.pages as { pageId: string }[]).map((p) => p.pageId));
      cursor = body.cursor as string | undefined;
      if (!cursor) break;
    }
    expect(seen).toEqual(pages.map((p) => p.pageId));
  });

  it('a refusal comes back; a cursor that is gone says to start again', async () => {
    const no = await run('list_pages', { project_id: PID }, refusal(404, 'PROJECT_NOT_FOUND'));
    expect(no.r.isError).toBe(true);
    expect(no.body).toMatchObject({ error: { code: 'PROJECT_NOT_FOUND' } });
    const gone = await run('list_pages', { project_id: PID, cursor: id('pg', 999) }, tree);
    expect(gone.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(gone.text).toContain('without cursor');
  });
});

describe('get_file and read_file of a page', () => {
  const link = { url: 'https://s3.example.test/x', expiresAt: '2026-12-08T01:00:00.000Z' };
  const file = { fileId: FL, fileName: 'a.csv', contentType: 'text/csv', sizeBytes: 9 };
  const text = '字'.repeat(130_000);
  const server = (call: Call): Step => {
    const url = new URL(call.url);
    if (!url.pathname.endsWith('/content')) return { status: 200, body: { file, download: link } };
    const from = Number(url.searchParams.get('offset') ?? 0);
    const to = Math.min(from + 100_000, text.length);
    return {
      status: 200,
      body: { file, content: text.slice(from, to), nextOffset: to < text.length ? to : null },
    };
  };

  it('gives the details and the link; the text only when asked', async () => {
    const { sent, body } = await run('get_file', { file_id: FL, page_id: PG }, server);
    expect(sent.map((s) => s[1])).toEqual([`/board/pages/${PG}/files/${FL}`]);
    expect(body).toEqual({ file, download: link });
    const no = await run('get_file', { file_id: FL, page_id: PG }, refusal(404, 'FILE_NOT_FOUND'));
    expect(no.r.isError).toBe(true);
  });

  it('reads all of a long text, part by part', async () => {
    let [all, cursor] = ['', undefined as string | undefined];
    for (let n = 0; n < 10; n += 1) {
      const args = { file_id: FL, page_id: PG, extract_text: true, cursor };
      const { body, text: raw } = await run('get_file', args, server);
      expect(raw.length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
      all += body.text as string;
      cursor = body.cursor as string | undefined;
      if (!cursor) break;
    }
    expect(all).toBe(text);
  });

  it('a file that is not text still gives its link', async () => {
    const { r, body } = await run(
      'get_file',
      { file_id: FL, page_id: PG, extract_text: true },
      (call) =>
        call.url.includes('/content')
          ? { status: 400, body: { error: { code: 'FILE_NOT_TEXT', message: 'x' } } }
          : { status: 200, body: { file, download: link } },
    );
    expect(r.isError).toBeFalsy();
    expect(body).toMatchObject({ file, download: link, textError: { code: 'FILE_NOT_TEXT' } });
  });

  it('read_file takes page_id, and says where to read on', async () => {
    const { sent, body } = await run('read_file', { file_id: FL, page_id: PG }, server);
    expect(sent.map((s) => s[1])).toEqual([
      `/board/pages/${PG}/files/${FL}`,
      `/board/pages/${PG}/files/${FL}/content`,
    ]);
    const next = body.nextOffset as number;
    expect((body.content as string).length).toBe(next);
    const more = await run('read_file', { file_id: FL, page_id: PG, offset: next }, server);
    expect(more.sent[1]![1]).toBe(`/board/pages/${PG}/files/${FL}/content?offset=${next}`);
    const both = await run('read_file', { file_id: FL, page_id: PG, ticket_id: TK }, server);
    expect(both.sent).toEqual([]);
  });
});

describe('uploads to a page', () => {
  const up = {
    file: { fileId: FL },
    upload: { url: 'https://s3.example.test/u', method: 'PUT', headers: {} },
  };

  it('upload_file goes to the page, which takes more kinds of file than a ticket', async () => {
    const path = 'package.json'; // any file inside the root; its bytes are faked
    const { sent } = await run('upload_file', { path, page_id: PG }, (c) => ({
      status: 200,
      body: c.url.endsWith('/files') ? up : {},
    }));
    expect(sent.map((s) => s[1])).toEqual([
      `/board/pages/${PG}/files`,
      expect.anything(),
      `/board/pages/${PG}/files/${FL}/confirm`,
    ]);
    const ticket = await run('upload_file', { path, ticket_id: TK });
    expect(ticket.sent).toEqual([]);
    expect(ticket.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect((await run('upload_file', { path })).sent).toEqual([]);
  });
});

describe('the remote uploads to a page', () => {
  const up = {
    file: { fileId: FL },
    upload: { url: 'https://s3.example.test/u', method: 'PUT', headers: {} },
  };

  it('attach_file, start_upload and finish_upload go to the page', async () => {
    const answer = () => ({ status: 200, body: up });
    const at = { page_id: PG, file_name: 'a.csv' };
    const sent = await run('attach_file', { ...at, content_base64: 'YSxi' }, answer);
    expect(sent.sent[0]).toEqual([
      'POST',
      `/board/pages/${PG}/files`,
      { fileName: 'a.csv', sizeBytes: 3, contentType: 'text/csv' },
    ]);
    const begun = await run('start_upload', { ...at, size_bytes: 3 }, answer);
    expect(begun.sent[0]![1]).toBe(`/board/pages/${PG}/files`);
    expect(begun.body.next).toContain('finish_upload with page_id');
    const done = await run('finish_upload', { page_id: PG, file_id: FL });
    expect(done.sent[0]![1]).toBe(`/board/pages/${PG}/files/${FL}/confirm`);
    expect((await run('finish_upload', { file_id: FL })).sent).toEqual([]);
  });
});

describe('post_comment on a page or in a thread', () => {
  it('goes to the page, to a thread, or starts one on a block', async () => {
    const say = (more: object) => run('post_comment', { content: 'hi', ...more });
    const key = { content: 'hi', idempotencyKey: 'mcp:fresh' };
    expect((await say({ page_id: PG })).sent).toEqual([['POST', `/pages/${PG}/comments`, key]]);
    expect((await say({ page_id: PG, thread_id: TH })).sent[0]![2]).toEqual({
      ...key,
      threadId: TH,
    });
    expect((await say({ page_id: PG, block_id: BK })).sent[0]![2]).toEqual({ ...key, blockId: BK });
    // a thread of a ticket is on the ticket's page; its own discussion is not
    expect((await say({ ticket_id: TK, thread_id: TH })).sent[0]![1]).toBe(`/pages/${TK}/comments`);
    expect((await say({ ticket_id: TK, thread_id: 'MAIN' })).sent).toEqual([
      ['POST', `/board/tickets/${TK}/comments`, key],
    ]);
  });

  it('asks a person with options', async () => {
    const { sent } = await run('post_comment', {
      ticket_id: TK,
      content: 'Which?',
      decision_options: [{ option_id: 'a', label: 'A' }],
    });
    expect(sent[0]![2]).toMatchObject({ decisionOptions: [{ optionId: 'a', label: 'A' }] });
  });

  it.each([
    [{}],
    [{ page_id: PG, ticket_id: TK }],
    [{ page_id: PG, thread_id: TH, block_id: BK }],
    [{ page_id: PG, thread_id: 'x' }],
    [{ page_id: PG, next_assignee: 'codex', version: 1 }],
  ])('refuses %j', async (more) => {
    const { sent, body } = await run('post_comment', { content: 'hi', ...more });
    expect(sent).toEqual([]);
    expect(body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  });
});

describe('update_ticket', () => {
  it('sends a question with options, evidence and ticks', async () => {
    const { sent } = await run('update_ticket', {
      ticket_id: TK,
      version: 4,
      question: 'Which?',
      decision_options: [{ option_id: 'a', label: 'A', description: 'd' }],
      acceptance_evidence: [{ item_id: 'ac_1', evidence: 'seen' }],
      acceptance_checks: [{ item_id: 'ac_2', checked: true }],
    });
    expect(sent[0]![2]).toEqual({
      version: 4,
      question: 'Which?',
      decisionOptions: [{ optionId: 'a', label: 'A', description: 'd' }],
      acceptanceEvidence: [{ itemId: 'ac_1', evidence: 'seen' }],
      acceptanceChecks: [{ itemId: 'ac_2', checked: true }],
    });
  });

  it('sends new and ticked steps, and a status by its name', async () => {
    const { sent } = await run('update_ticket', {
      ticket_id: TK,
      version: 4,
      status: ' 測試中 ',
      subtasks: [{ text: 'ask mei' }, { item_id: 'sb_1', done: true }],
    });
    expect(sent[0]![2]).toEqual({
      version: 4,
      status: '測試中',
      subtasks: [{ text: 'ask mei' }, { itemId: 'sb_1', done: true }],
    });
  });

  it.each([
    ['more than 20 steps', { subtasks: Array.from({ length: 21 }, () => ({ text: 'a' })) }],
    ['a step that is neither new nor ticked', { subtasks: [{ item_id: 'sb_1' }] }],
    [
      'another text for one that is there',
      { subtasks: [{ item_id: 'sb_1', done: true, text: 'b' }] },
    ],
    ['an empty text', { subtasks: [{ text: ' ' }] }],
    ['an empty status', { status: ' ' }],
  ])('refuses %s before anything is sent', async (_, args) => {
    const { body, sent } = await run('update_ticket', { ticket_id: TK, version: 4, ...args });
    expect(body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(sent).toEqual([]);
  });
});

describe('create_ticket', () => {
  const NEW = { project_id: PID, title: 't', body: '' };

  it('sends what is planned with it', async () => {
    const { sent } = await run('create_ticket', {
      ...NEW,
      due_date: '2027-01-08 18:00',
      priority: 'LOW',
      blocked_by: [TK],
      linked_refs: [{ page_id: PG, block_id: BK }, { page_id: TK }],
      subtasks: ['ask mei', 'write it down'],
    });
    expect(sent.at(-1)![2]).toEqual({
      title: 't',
      body: '',
      dueDate: '2027-01-08',
      dueTime: '18:00',
      priority: 'LOW',
      blockedBy: [TK],
      linkedRefs: [{ pageId: PG, blockId: BK }, { pageId: TK }],
      subtasks: ['ask mei', 'write it down'],
    });
    const day = await run('create_ticket', { ...NEW, due_date: '2027-01-08' });
    expect(day.sent.at(-1)![2]).toEqual({ title: 't', body: '', dueDate: '2027-01-08' });
  });

  it.each([
    ['a date in words', { due_date: 'tomorrow' }],
    ['a moment in UTC', { due_date: '2027-01-08T18:00:00Z' }],
    ['a priority there is not', { priority: 'URGENT' }],
    ['a number for an id', { blocked_by: ['WEB-14'] }],
    ['a link to no page', { linked_refs: [{ page_id: 'x' }] }],
    ['a link to no block', { linked_refs: [{ page_id: PG, block_id: 'x' }] }],
  ])('refuses %s before anything is sent', async (_, args) => {
    const { body, sent } = await run('create_ticket', { ...NEW, ...args });
    expect(body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(sent).toEqual([]);
  });
});

describe('resume_turns', () => {
  const args = { target_id: TK, next_bot: 'codex', reason: 'Clear.', idempotency_key: 'k-1' };

  it('of a ticket reads the version, then lets the ticket go on', async () => {
    const { sent } = await run('resume_turns', { ...args, thread_id: 'MAIN' }, (c) => ({
      status: 200,
      body: c.method === 'GET' ? { ticket: { version: 9 } } : {},
    }));
    expect(sent).toEqual([
      ['GET', `/board/tickets/${TK}/thread?guide=0`, undefined],
      [
        'PATCH',
        `/board/tickets/${TK}`,
        {
          version: 9,
          status: 'IN_PROGRESS',
          assignee: 'codex',
          note: 'Clear.',
          idempotencyKey: 'mcp:k-1',
        },
      ],
    ]);
  });

  it('of a thread of a ticket goes to the thread; a ticket it cannot read changes nothing', async () => {
    const { sent } = await run('resume_turns', { ...args, thread_id: TH });
    expect(sent.map((s) => s[1])).toEqual([`/pages/${TK}/threads/${TH}/resume`]);
    const no = await run('resume_turns', args, refusal(404, 'TICKET_NOT_FOUND'));
    expect(no.sent).toHaveLength(1);
    expect(no.r.isError).toBe(true);
  });
});
