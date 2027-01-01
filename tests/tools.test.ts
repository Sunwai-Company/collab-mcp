import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CollabClient } from '../src/client.js';
import { REMOTE_TOOLS } from '../src/server.js';
import {
  FILE_NAME_MAX,
  INLINE_MAX_BYTES,
  MEDIA_MAX_BYTES,
  TEXT_MAX_BYTES,
  UPLOAD_EXTENSIONS,
} from '../src/config.js';
import { cutText, RESULT_MAX_CHARS, TRUNCATED_MARK } from '../src/bound.js';
import {
  ATTACH_FILE,
  defaultDeps,
  FINISH_UPLOAD,
  START_UPLOAD,
  TOOLS,
  toolResult,
  type FsOps,
  type ToolDeps,
  type ToolResult,
} from '../src/tools.js';
import { fakeFetch, fakeKey, fakeSleep, fixture, type Call, type Step } from './helpers.js';

const KEY = fakeKey();
const BASE = 'https://api.example.test';
// Real-shaped ids: the route builders refuse test-world ids such as `co_1`.
const CID = 'co_01M6A6FT00X1ZPRN2BA9AY7CF0';
const PID = 'pj_01M6A6FT00X1ZPRN2BA9AY7CF1';
const TID = 'tk_01M6A6FT00X1ZPRN2BA9AY7CFX';
const FID = 'fl_01M8S4YE2EY0Z50Z5ZF9TTXNSY';
const EV1 = 'ev_01M8QEDCZ8FEJ1Z6JNRW44X3S6';
const EV2 = 'ev_01M8QEDC00EW7N0W8QK99M3G2X';
// a comment-made inbox row carries the comment's message id as its event id
const MS1 = 'ms_01M8QEDD00EW7N0W8QK99M3G2X';
const ME = { ...(fixture('me') as Record<string, unknown>), companyId: CID, projectIds: [PID] };

const ROOT = resolve('/work/repo');

const EXPECTED_TOOLS = [
  'list_projects',
  'list_tickets',
  'get_ticket_thread',
  'create_ticket',
  'update_ticket',
  'post_comment',
  'check_my_inbox',
  'ack_inbox',
  'list_participants',
  'list_project_docs',
  'read_file',
  'upload_file',
  'who_am_i',
  'get_project_settings',
  'update_project_settings',
  'get_company_settings',
  'update_company_settings',
  'get_action_context',
  'get_page_outline',
  'get_blocks',
  'get_page_markdown',
  'write_block',
  'create_page',
  'list_pages',
  'search',
  'get_file',
  'resume_turns',
  'list_schedules',
  'propose_schedule',
  'get_database',
  'query_database',
  'create_row',
  'update_row',
  'get_fill_request',
  'fill_field',
];

type Answer = (call: Call) => Step;

/** A client on a fake server: `/identity/bots/me` answers ME, every other call goes to `answer`. */
function setup(answer: Answer = () => ({ status: 200, body: {} })) {
  const f = fakeFetch((call) =>
    call.url === `${BASE}/identity/bots/me` ? { status: 200, body: ME } : answer(call),
  );
  const client = new CollabClient({
    apiBase: BASE,
    botKey: KEY,
    fetchImpl: f.fetchImpl,
    sleep: fakeSleep().sleep,
  });
  /** Calls other than `bots/me`. */
  const api = () => f.calls.filter((c) => c.url !== `${BASE}/identity/bots/me`);
  return { client, calls: f.calls, api };
}

function deps(
  files: Record<string, Uint8Array> = {},
): ToolDeps & { keys: string[]; reads: Array<[string, number]> } {
  const keys: string[] = [];
  const reads: Array<[string, number]> = [];
  let n = 0;
  return {
    keys,
    reads,
    newKey: () => {
      n += 1;
      const k = `key-${n}`;
      keys.push(k);
      return k;
    },
    readFile: async (p: string, maxBytes: number) => {
      reads.push([p, maxBytes]);
      const data = files[p];
      if (!data) throw new Error('ENOENT: no such file');
      return data;
    },
    cwd: () => ROOT,
  };
}

/** The first content item, which is always text. */
const text = (r: ToolResult): string => {
  const c = r.content[0];
  if (c?.type !== 'text') throw new Error('the first content item is not text');
  return c.text;
};
const json = (r: ToolResult): unknown => JSON.parse(text(r));
const sent = (c: Call | undefined): unknown =>
  c?.body === undefined ? undefined : JSON.parse(c.body);
const path = (c: Call | undefined) => c?.url.slice(BASE.length);

async function run(name: string, args: Record<string, unknown>, answer?: Answer, d = deps()) {
  const s = setup(answer);
  const r = await TOOLS[name]!.run(s.client, args, d);
  return { r, ...s, d };
}

const DOWNLOAD = { url: 'https://s3.example.test/d?sig=1', expiresAt: '2026-12-08T00:05:00.000Z' };
const VIEW = { url: 'https://s3.example.test/v?sig=1', expiresAt: '2026-12-08T01:00:00.000Z' };

/** A file row as `GET …/files/{fid}` returns it. */
const fileRow = (fileName: string, contentType: string, sizeBytes: number) => ({
  fileId: FID,
  fileName,
  contentType,
  sizeBytes,
  status: 'READY',
});

/**
 * The board for one file: `GET …/{fid}` → `{ file, download, view? }`, `GET …/content` → `content`
 * (a 400 FILE_NOT_TEXT when absent), the view URL → `view` (the S3 object).
 */
function fileServer(
  meta: { file: unknown; view?: unknown },
  opts: { content?: Step; s3?: Step } = {},
): Answer {
  return (call) => {
    if (call.url === VIEW.url) return opts.s3 ?? { status: 500 };
    if (call.url.endsWith('/content')) {
      return (
        opts.content ?? {
          status: 400,
          body: { error: { code: 'FILE_NOT_TEXT', message: 'this file is not text' } },
        }
      );
    }
    return { status: 200, body: { ...meta, download: DOWNLOAD } };
  };
}

/** Runs a remote-only tool on the fake server. */
async function runRemote(
  t: typeof ATTACH_FILE,
  args: Record<string, unknown>,
  answer?: Answer,
  d = deps(),
) {
  const s = setup(answer);
  const r = await t.run(s.client, args, d);
  return { r, ...s, d };
}

describe('TOOLS', () => {
  it('has exactly the 29 collab tools, each with a description', () => {
    expect(Object.keys(TOOLS).sort()).toEqual([...EXPECTED_TOOLS].sort());
    for (const t of Object.values(TOOLS)) expect(t.description.length).toBeGreaterThan(10);
  });

  it('post_comment says to read the thread before posting again after NETWORK or a 5xx', () => {
    expect(TOOLS.post_comment!.description).toContain('NETWORK or a 5xx');
    expect(TOOLS.post_comment!.description).toContain('read the thread before posting again');
  });

  it("post_comment says each comment counts as one turn toward the project's maxTurns", () => {
    expect(TOOLS.post_comment!.description).toContain('counts as one turn');
    expect(
      TOOLS.post_comment!.description.endsWith(
        " Each comment you post counts as one turn toward the project's maxTurns (get_ticket_thread project.maxTurns).",
      ),
    ).toBe(true);
  });

  it('update_ticket has the agreed description and field descriptions', () => {
    expect(TOOLS.update_ticket!.description).toBe(
      'Change a ticket: status, assignee (null unassigns), hand-over, closing evidence. Only the assignee, or a bot responsible for the project, may change status or assignee (else 403 NOT_ASSIGNEE). Moving to NEEDS_HUMAN needs reason_code and a note. Closing (status DONE) needs one closing entry per acceptance item, each item copied word for word; a bot that set the scope or acceptance itself cannot close it. To hand over and change status together (for example REVIEW for a reviewer), send status, assignee and handoff in this one call: once you have handed over you are no longer the assignee and cannot change status. A 409 carries the latest ticket.',
    );
    const schema = z.toJSONSchema(z.object(TOOLS.update_ticket!.input)) as {
      properties: Record<string, { description?: string }>;
    };
    expect(schema.properties.closing!.description).toBe(
      'One { item, evidence } per acceptance item, to close the ticket (status DONE); item must equal the acceptance text exactly',
    );
    expect(schema.properties.needs_human_reason!.description).toBe(
      'For runners: RUN_FAILED. Otherwise send reason_code',
    );
    expect(schema.properties.reason_code!.description).toContain('DECISION_REQUIRED');
  });
});

describe('who_am_i and set_my_webhook', () => {
  const WHO = {
    botId: 'bt_x',
    companyId: CID,
    companySlug: 'co',
    handle: 'grok1',
    name: 'Grok1',
    kind: 'CLOUD',
    projectIds: [PID],
    role: 'reviewer',
  };

  it('who_am_i reads GET /identity/bots/me fresh, every call, and returns the body', async () => {
    const f = fakeFetch(() => ({ status: 200, body: WHO }));
    const client = new CollabClient({
      apiBase: BASE,
      botKey: KEY,
      companyId: CID,
      fetchImpl: f.fetchImpl,
      sleep: fakeSleep().sleep,
    });
    const r1 = await TOOLS.who_am_i!.run(client, {}, deps());
    await TOOLS.who_am_i!.run(client, {}, deps());
    expect(json(r1)).toEqual(WHO);
    expect(f.calls).toHaveLength(2);
    expect(f.calls.map((c) => [c.method, path(c)])).toEqual([
      ['GET', '/identity/bots/me'],
      ['GET', '/identity/bots/me'],
    ]);
  });

  it('who_am_i has the agreed description and no arguments', () => {
    expect(TOOLS.who_am_i!.description).toBe(
      'Who you are in collab: your handle, name, role, projects, what you are responsible for (responsibleFor: the company, and which projects) and, for a cloud bot, the webhook registered for you.',
    );
    expect(Object.keys(TOOLS.who_am_i!.input)).toEqual([]);
  });

  it('set_my_webhook is a remote-only tool with the agreed description', () => {
    expect(TOOLS).not.toHaveProperty('set_my_webhook');
    const d = REMOTE_TOOLS.set_my_webhook!.description;
    expect(d).toBe(
      "Register the https address where YOU receive collab notifications. Use your own address only. replace: true only when your own address changed; never to take over another AI's address. key: only if your receiver requires Authorization: Bearer, the Bearer key of your own webhook routine (for example the key a Grok Bot routine shows next to its webhook URL). collab stores it for its notifications to you and never shows it back. A new url without key has no key. Never paste a key into a ticket or a comment.",
    );
    expect(d).not.toMatch(/bearer_token/i);
  });

  it('set_my_webhook takes url, replace and an optional key', () => {
    expect(Object.keys(REMOTE_TOOLS.set_my_webhook!.input)).toEqual(['url', 'replace', 'key']);
  });

  it('set_my_webhook forwards key as bearerToken and never echoes it', async () => {
    const K = 'grk_' + 'k'.repeat(40);
    // the server's answer holds hasBearer only
    const answer = { status: 'set', handle: 'grok1', host: 'h.example', hasBearer: true };
    const s = setup(() => ({ status: 200, body: answer }));
    const r = await REMOTE_TOOLS.set_my_webhook!.run(
      s.client,
      { url: 'https://h.example/x', key: K },
      deps(),
    );
    expect(sent(s.api()[0])).toEqual({ url: 'https://h.example/x', bearerToken: K });
    expect(r.isError).toBeUndefined();
    expect(json(r)).toEqual(answer);
    expect(JSON.stringify(r)).not.toContain(K);
  });

  it('set_my_webhook with a refused key returns the fixed 400 verbatim, without the key', async () => {
    const K = 'grk_' + 'k'.repeat(40);
    const body = {
      error: {
        code: 'BAD_REQUEST',
        message: 'bearerToken must be 1-512 visible ASCII characters without spaces, or null',
      },
    };
    const s = setup(() => ({ status: 400, body }));
    const r = await REMOTE_TOOLS.set_my_webhook!.run(
      s.client,
      { url: 'https://h.example/x', key: K },
      deps(),
    );
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual(body);
    expect(JSON.stringify(r)).not.toContain(K);
  });

  it('set_my_webhook refuses a non-string key before sending anything, naming no value', async () => {
    const s = setup();
    const r = await REMOTE_TOOLS.set_my_webhook!.run(
      s.client,
      { url: 'https://h.example/x', key: 12345678 } as Record<string, unknown>,
      deps(),
    );
    expect(r.isError).toBe(true);
    expect(s.api()).toHaveLength(0);
    expect(JSON.stringify(r)).not.toContain('12345678');
  });

  it('set_my_webhook drops an unknown bearer_token argument: only key is sent', async () => {
    const K = 'grk_' + 'k'.repeat(40);
    const s = setup(() => ({ status: 200, body: {} }));
    await REMOTE_TOOLS.set_my_webhook!.run(
      s.client,
      { url: 'https://h.example/x', bearer_token: K } as Record<string, unknown>,
      deps(),
    );
    const body = sent(s.api()[0]) as Record<string, unknown>;
    expect(body).toEqual({ url: 'https://h.example/x' });
    expect(JSON.stringify(s.api())).not.toContain(K);
  });

  it('set_my_webhook without replace or key sends only the url', async () => {
    const s = setup(() => ({ status: 200, body: {} }));
    await REMOTE_TOOLS.set_my_webhook!.run(s.client, { url: 'https://h.example/x' }, deps());
    const body = sent(s.api()[0]) as Record<string, unknown>;
    expect(body).toEqual({ url: 'https://h.example/x' });
    expect(Object.keys(body)).not.toContain('bearerToken');
  });

  it('set_my_webhook returns an unchanged answer verbatim (hasBearer only)', async () => {
    const answer = { status: 'unchanged', handle: 'grok1', host: 'h.example', hasBearer: true };
    const s = setup(() => ({ status: 200, body: answer }));
    const r = await REMOTE_TOOLS.set_my_webhook!.run(
      s.client,
      { url: 'https://h.example/x' },
      deps(),
    );
    expect(r.isError).toBeUndefined();
    expect(json(r)).toEqual(answer);
  });

  it('set_my_webhook returns a 400 body verbatim with isError', async () => {
    const body = { error: { code: 'BAD_REQUEST', message: 'url must be https' } };
    const s = setup(() => ({ status: 400, body }));
    const r = await REMOTE_TOOLS.set_my_webhook!.run(
      s.client,
      { url: 'https://h.example/x' },
      deps(),
    );
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual(body);
  });

  it('set_my_webhook PUTs { url } to /identity/bots/me/webhook', async () => {
    const answer = { status: 'set', handle: 'grok1', host: 'h.example', secret: 'cwh_x' };
    const s = setup(() => ({ status: 200, body: answer }));
    const r = await REMOTE_TOOLS.set_my_webhook!.run(
      s.client,
      { url: 'https://h.example/x' },
      deps(),
    );
    expect(r.isError).toBeUndefined();
    expect(json(r)).toEqual(answer);
    const c = s.api()[0];
    expect(c?.method).toBe('PUT');
    expect(path(c)).toBe('/identity/bots/me/webhook');
    expect(sent(c)).toEqual({ url: 'https://h.example/x' });
  });

  it('set_my_webhook with replace: true sends it', async () => {
    const s = setup(() => ({ status: 200, body: {} }));
    await REMOTE_TOOLS.set_my_webhook!.run(
      s.client,
      { url: 'https://h.example/x', replace: true },
      deps(),
    );
    expect(sent(s.api()[0])).toEqual({ url: 'https://h.example/x', replace: true });
  });

  it('set_my_webhook surfaces a 409 body verbatim with isError', async () => {
    const body = { error: { code: 'WEBHOOK_IN_USE', message: 'already used by @grok2' } };
    const s = setup(() => ({ status: 409, body }));
    const r = await REMOTE_TOOLS.set_my_webhook!.run(
      s.client,
      { url: 'https://h.example/x' },
      deps(),
    );
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual(body);
  });

  it('set_my_webhook refuses a non-URL before sending anything', async () => {
    const s = setup();
    const r = await REMOTE_TOOLS.set_my_webhook!.run(s.client, { url: 'nope' }, deps());
    expect(r.isError).toBe(true);
    expect(s.api()).toHaveLength(0);
  });
});

describe('settings', () => {
  const SETTINGS = `/board/companies/${CID}/projects/${PID}/settings`;

  it('get_project_settings and get_company_settings read their settings', async () => {
    const body = { settings: { name: 'Web' }, mayChange: ['name'] };
    const p = await run('get_project_settings', { project_id: PID }, () => ({ status: 200, body }));
    expect(json(p.r)).toEqual(body);
    expect(p.api().map((c) => [c.method, path(c)])).toEqual([['GET', SETTINGS]]);
    const c = await run('get_company_settings', {}, () => ({ status: 200, body }));
    expect(json(c.r)).toEqual(body);
    expect(c.api().map((x) => [x.method, path(x)])).toEqual([
      ['GET', `/board/companies/${CID}/settings`],
    ]);
  });

  it('update_project_settings sends only what is given, null included', async () => {
    const answer = () => ({ status: 200, body: { project: { name: 'Web' } } });
    const args = {
      project_id: PID,
      max_turns: 20,
      run_policy: null,
      bot_edit_mode: 'DIRECT_WRITE_MARKED',
      scope_lock: true,
    };
    const { r, api } = await run('update_project_settings', args, answer);
    expect(json(r)).toEqual({ pending: false, project: { name: 'Web' } });
    expect(api().map((c) => [c.method, path(c)])).toEqual([
      ['PATCH', `/board/companies/${CID}/projects/${PID}`],
    ]);
    expect(sent(api()[0])).toEqual({
      maxTurns: 20,
      runPolicy: null,
      botEditMode: 'DIRECT_WRITE_MARKED',
      scopeLock: true,
    });
  });

  it('update_project_settings: the time zone as it is given, null too', async () => {
    for (const timezone of ['Asia/Taipei', null, '+8']) {
      const { api } = await run('update_project_settings', { project_id: PID, timezone });
      expect(sent(api()[0])).toEqual({ timezone });
    }
    const { api } = await run('update_project_settings', { project_id: PID, name: 'x' });
    expect(sent(api()[0])).toEqual({ name: 'x' });
    expect(TOOLS.update_project_settings!.description).toContain('time zone');
    expect(TOOLS.get_project_settings!.description).toContain('time zone');
  });

  it('a wider run scope: pending, and who can approve it', async () => {
    const body = { project: {}, pendingRunScope: { reason: 'the API too' }, ask: ['mei'] };
    const { r, api } = await run(
      'update_project_settings',
      {
        project_id: PID,
        name: 'Web',
        description: 'x',
        run_policy: { paths: ['C:/work'], allow_push: true },
        reason: 'the API too',
      },
      () => ({ status: 202, body }),
    );
    expect(json(r)).toEqual({
      pending: true,
      note: 'The run scope is wider than an Owner or Admin has confirmed, so it waits for one of @mei to approve it in the project settings. Everything else in this call is saved.',
      ...body,
    });
    expect(r.isError).toBeUndefined();
    expect(sent(api()[0])).toEqual({
      name: 'Web',
      description: 'x',
      runPolicy: { paths: ['C:/work'], allowPush: true },
      reason: 'the API too',
    });
  });

  it('a refusal comes back as it is, with whom to ask', async () => {
    const body = { error: { code: 'NOT_RESPONSIBLE', message: 'no' }, ask: ['mei'] };
    const refuse = () => ({ status: 403, body });
    const p = await run('update_project_settings', { project_id: PID, max_turns: 3 }, refuse);
    expect(p.r.isError).toBe(true);
    expect(json(p.r)).toEqual(body);
    const c = await run('update_company_settings', { name: 'x' }, refuse);
    expect(c.r.isError).toBe(true);
  });

  it('update_company_settings', async () => {
    const args = {
      name: 'Acme',
      palette: 'jade',
      theme: 'dark',
      timezone: 'Asia/Taipei',
      new_project_max_turns: 10,
      new_project_bot_edit_mode: 'PROPOSAL_DIFF',
    };
    const { api } = await run('update_company_settings', args);
    expect(api().map((c) => [c.method, path(c)])).toEqual([
      ['PATCH', `/identity/companies/${CID}`],
    ]);
    expect(sent(api()[0])).toEqual({
      name: 'Acme',
      palette: 'jade',
      theme: 'dark',
      timezone: 'Asia/Taipei',
      projectDefaults: { maxTurns: 10, botEditMode: 'PROPOSAL_DIFF' },
    });
    const one = await run('update_company_settings', { timezone: null });
    expect(sent(one.api()[0])).toEqual({ timezone: null });
  });

  it('nothing to change, or a bad project id: refused before anything is sent', async () => {
    for (const [name, args] of [
      ['update_project_settings', { project_id: PID }],
      ['update_project_settings', { project_id: PID, reason: 'why' }],
      ['update_project_settings', { project_id: '../x', name: 'x' }],
      ['get_project_settings', { project_id: 'pj_?' }],
      ['update_company_settings', {}],
    ] as const) {
      const { r, api } = await run(name, args);
      expect(json(r)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      expect(api()).toEqual([]);
    }
  });
});

describe('a responsible bot and tickets', () => {
  it('update_ticket sends reason_code, scope, acceptance and labels', async () => {
    const { api } = await run('update_ticket', {
      ticket_id: TID,
      version: 4,
      status: 'NEEDS_HUMAN',
      reason_code: 'MISSING_INFO',
      note: 'Which account?',
      scope: 'api only',
      acceptance: ['tests pass'],
      labels: ['AUTO_RUN'],
    });
    expect(sent(api()[0])).toEqual({
      version: 4,
      status: 'NEEDS_HUMAN',
      reasonCode: 'MISSING_INFO',
      note: 'Which account?',
      scope: 'api only',
      acceptance: ['tests pass'],
      labels: ['AUTO_RUN'],
    });
    const system = { ticket_id: TID, version: 4, reason_code: 'TURN_LIMIT' };
    expect((await run('update_ticket', system)).api()).toEqual([]);
  });

  it('create_ticket sends labels', async () => {
    const args = { project_id: PID, title: 'x', body: '', labels: ['AUTO_RUN'] };
    const { api } = await run('create_ticket', args);
    expect(sent(api()[0])).toEqual({ title: 'x', body: '', labels: ['AUTO_RUN'] });
  });
});

describe('toolResult', () => {
  it('ok -> compact JSON of the body, no isError', () => {
    const body = { a: 1, b: { c: 'x' } };
    const r = toolResult({ ok: true, status: 200, body });
    expect(r).toEqual({ content: [{ type: 'text', text: JSON.stringify(body) }] });
  });

  it('a small thread comes back whole and compact, without a note', () => {
    const thread = fixture('thread');
    expect(text(toolResult({ ok: true, status: 200, body: thread }))).toBe(JSON.stringify(thread));
  });

  it('not ok -> the server body verbatim with isError', () => {
    const body = { error: { code: 'X', message: 'm' } };
    const r = toolResult({ ok: false, status: 400, body });
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual(body);
  });
});

/** A high surrogate without its low half, or a low one without its high half. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('bounded results', () => {
  const thread = fixture('thread') as Record<string, unknown> & {
    ticket: Record<string, unknown>;
    guide: Record<string, unknown>;
    comments: Array<Record<string, unknown>>;
  };
  const base = thread.comments[0]!;
  const ms = (i: number) => `ms_01M6CRWHZ8TW55Y5H7JWRPX${String(i).padStart(3, '0')}`;
  const huge = {
    ...thread,
    guide: { ...thread.guide, content: 'g'.repeat(256 * 1024), truncated: false },
    comments: Array.from({ length: 50 }, (_, i) => ({
      ...base,
      messageId: ms(i),
      content: `c${i} `.repeat(8 * 1024),
      handoff: { done: 'd'.repeat(5000), verified: 'v', remaining: 'r', risks: 'k' },
    })),
    cursor: 'next-page-1',
  };

  it('a huge thread fits, stays valid JSON, keeps ids, version, status and cursor, and says how to read on', async () => {
    const { r } = await run('get_ticket_thread', { ticket_id: TID }, () => ({
      status: 200,
      body: huge,
    }));
    expect(r.isError).toBeUndefined();
    expect(text(r).length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    const out = json(r) as {
      ticket: unknown;
      cursor: string;
      note: string;
      guide: { fileId: unknown; content: string };
      comments: Array<{ messageId: string; content: string; createdAt: unknown }>;
    };
    expect(out.ticket).toEqual(thread.ticket);
    expect(out.cursor).toBe('next-page-1');
    expect(out.guide.fileId).toBe(thread.guide.fileId);
    expect(String(out.guide.content).endsWith(TRUNCATED_MARK)).toBe(true);
    expect(out.comments.map((c) => c.messageId)).toEqual(huge.comments.map((c) => c.messageId));
    for (const c of out.comments) {
      expect(String(c.content).endsWith(TRUNCATED_MARK)).toBe(true);
      expect(String(c.content).startsWith('c')).toBe(true);
      expect(c.createdAt).toBe(base.createdAt);
    }
    expect(out.note).toContain('cursor');
    expect(out.note).toContain("order: 'desc'");
    expect(out.note).toContain('read_file(guide.fileId, project_id)');
  });

  it('a 2 MB read_file fits, keeps the file row and says where it was cut', async () => {
    const file = { fileId: FID, fileName: 'big.md', sizeBytes: TEXT_MAX_BYTES };
    const meta = { file: { ...file, contentType: 'text/markdown' } };
    const { r } = await run(
      'read_file',
      { file_id: FID, ticket_id: TID },
      fileServer(meta, {
        content: { status: 200, body: { file, content: 'a'.repeat(TEXT_MAX_BYTES) } },
      }),
    );
    expect(text(r).length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    // The cut uses the budget, not a fraction of it.
    expect(text(r).length).toBeGreaterThan(RESULT_MAX_CHARS - 1000);
    const out = json(r) as { file: unknown; content: string; note: string };
    expect(out.file).toEqual(file);
    expect(out.content.endsWith(TRUNCATED_MARK)).toBe(true);
    const kept = out.content.length - TRUNCATED_MARK.length;
    expect(out.note).toContain(`cut at character ${kept} of ${TEXT_MAX_BYTES}`);
    expect(out.note).toContain(`offset: ${kept}`);
  });

  /** 2 MB of a-z repeating, so any slice shows where it starts. */
  const abc = Array.from({ length: TEXT_MAX_BYTES }, (_, i) =>
    String.fromCharCode(97 + (i % 26)),
  ).join('');
  const bigRow = { fileId: FID, fileName: 'big.md', sizeBytes: TEXT_MAX_BYTES };
  const readAt = (offset?: number, content = abc) =>
    run(
      'read_file',
      { file_id: FID, ticket_id: TID, ...(offset === undefined ? {} : { offset }) },
      fileServer(
        { file: { ...bigRow, contentType: 'text/markdown' } },
        { content: { status: 200, body: { file: bigRow, content } } },
      ),
    );

  it('read_file offset reads on from where the note said, until the end', async () => {
    const first = json((await readAt()).r) as { content: string; note: string };
    const next = Number(/offset: (\d+)/.exec(first.note)?.[1]);
    expect(next).toBe(first.content.length - TRUNCATED_MARK.length);

    const { r } = await readAt(next);
    expect(text(r).length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    const second = json(r) as { content: string; offset: number; note: string; file: unknown };
    expect(second.offset).toBe(next);
    expect(second.file).toEqual(bigRow);
    expect(second.content.startsWith(abc.slice(next, next + 200))).toBe(true);
    const kept = second.content.length - TRUNCATED_MARK.length;
    expect(second.note).toContain(`cut at character ${next + kept} of ${TEXT_MAX_BYTES}`);
    expect(second.note).toContain(`offset: ${next + kept}`);

    const last = json((await readAt(TEXT_MAX_BYTES - 10)).r) as Record<string, unknown>;
    expect(last).toEqual({ file: bigRow, content: abc.slice(-10), offset: TEXT_MAX_BYTES - 10 });
  });

  it('read_file offset on a small file slices it; past the end gives empty content', async () => {
    expect(json((await readAt(3, 'abcdef')).r)).toEqual({
      file: bigRow,
      content: 'def',
      offset: 3,
    });
    expect(json((await readAt(99, 'abc')).r)).toEqual({ file: bigRow, content: '', offset: 99 });
    // offset 0 is the plain call: the body as is.
    expect(json((await readAt(0, 'abc')).r)).toEqual({ file: bigRow, content: 'abc' });
  });

  it('read_file offset inside a surrogate pair starts at the whole pair', async () => {
    const out = json((await readAt(2, 'a\u{1F600}b')).r) as { content: string; offset: number };
    expect(out).toMatchObject({ content: '\u{1F600}b', offset: 1 });
  });

  it('read_file with a negative or fractional offset -> isError, no fetch', async () => {
    for (const offset of [-1, 1.5]) {
      const { r, calls } = await readAt(offset);
      expect(r.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }
  });

  it('acceptance and closing are never cut; body and scope only when comments alone are not enough', async () => {
    const acceptance = Array.from({ length: 20 }, (_, i) => `${i}:` + 'a'.repeat(498));
    const closing = [{ item: acceptance[0], evidence: 'e'.repeat(500) }];
    const comments = Array.from({ length: 50 }, (_, i) => ({
      ...base,
      messageId: ms(i),
      content: 'c'.repeat(32 * 1024),
    }));
    const make = (body: string, scope: string) => ({
      ...thread,
      ticket: { ...thread.ticket, acceptance, closing, body, scope },
      comments,
    });
    type Out = {
      ticket: { acceptance: string[]; closing: unknown; body: string; scope: string };
      comments: Array<{ content: string }>;
    };

    // Tier 1 is enough: comments cut, the ticket whole.
    const small = make('b'.repeat(5000), 's'.repeat(500));
    const r1 = toolResult({ ok: true, status: 200, body: small });
    expect(text(r1).length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    const o1 = json(r1) as Out;
    expect(o1.ticket.acceptance).toEqual(acceptance);
    expect(o1.ticket.closing).toEqual(closing);
    expect(o1.ticket.body).toBe(small.ticket.body);
    expect(o1.ticket.scope).toBe(small.ticket.scope);
    for (const c of o1.comments) expect(c.content.endsWith(TRUNCATED_MARK)).toBe(true);

    // Tier 1 is not enough: then the body (and scope) are cut too, acceptance still whole.
    const big = make('b'.repeat(60_000), 's'.repeat(20_000));
    const r2 = toolResult({ ok: true, status: 200, body: big });
    expect(text(r2).length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    const o2 = json(r2) as Out & { note: string };
    expect(o2.ticket.acceptance).toEqual(acceptance);
    expect(o2.ticket.closing).toEqual(closing);
    expect(o2.ticket.body.startsWith('bbb')).toBe(true);
    expect(o2.ticket.body.endsWith(TRUNCATED_MARK)).toBe(true);
    for (const c of o2.comments) expect(c.content).toBe(TRUNCATED_MARK);
    expect(o2.note).toContain('body');
  });

  it('the guide note says how to read the guide, without promising it whole in one call', async () => {
    const { r } = await run('get_ticket_thread', { ticket_id: TID }, () => ({
      status: 200,
      body: huge,
    }));
    const note = (json(r) as { note: string }).note;
    expect(note).toContain('read_file(guide.fileId, project_id)');
    expect(note).toContain('offset');
    expect(note).not.toContain('full guide');
  });

  it('a body that already has a top-level note keeps it; ours goes in _note', () => {
    const body = { file: { fileId: FID }, note: 'from the server', content: 'x'.repeat(100_000) };
    const out = JSON.parse(text(toolResult({ ok: true, status: 200, body }))) as {
      note: string;
      _note: string;
    };
    expect(out.note).toBe('from the server');
    expect(out._note).toContain('cut to fit');
  });

  it('text that escapes to more characters (quotes, newlines) still fits', () => {
    const body = { file: { fileId: FID }, content: '"\n'.repeat(100_000) };
    const out = text(toolResult({ ok: true, status: 200, body }));
    expect(out.length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    expect(JSON.parse(out)).toHaveProperty('note');
  });

  it('a cut never splits a surrogate pair', () => {
    for (const pad of ['', 'x']) {
      const body = { file: { fileId: FID }, content: pad + '\u{1F600}'.repeat(100_000) };
      const out = JSON.parse(text(toolResult({ ok: true, status: 200, body }))) as {
        content: string;
      };
      expect(LONE_SURROGATE.test(out.content)).toBe(false);
    }
    // A cap that falls between the two halves keeps the pair out whole.
    expect(cutText('a\u{1F600}b', 2)).toBe(`a${TRUNCATED_MARK}`);
    expect(cutText('a\u{1F600}b', 3)).toBe(`a\u{1F600}${TRUNCATED_MARK}`);
    expect(cutText('abc', 3)).toBe('abc');
  });

  it('a huge error body (409 with the latest ticket) fits and keeps the error and the version', () => {
    const body = {
      error: { code: 'VERSION_CONFLICT', message: 'stale' },
      ticket: { ...thread.ticket, body: 'b'.repeat(100_000) },
    };
    const r = toolResult({ ok: false, status: 409, body });
    expect(r.isError).toBe(true);
    expect(text(r).length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    const out = json(r) as { error: unknown; ticket: { version: unknown; ticketId: unknown } };
    expect(out.error).toEqual(body.error);
    expect(out.ticket.version).toBe(thread.ticket.version);
    expect(out.ticket.ticketId).toBe(TID);
  });

  it('a body with nothing to cut falls back to a note: retry the same cursor with a smaller limit', () => {
    const body = {
      projects: Array.from({ length: 3000 }, () => ({ projectId: PID, name: 'n' })),
      cursor: 'p2',
    };
    const out = text(toolResult({ ok: true, status: 200, body }));
    expect(out.length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    const parsed = JSON.parse(out) as Record<string, unknown> & { note: string };
    expect(parsed.note).toContain('too large');
    expect(parsed.note).toContain('same cursor');
    expect(parsed.note).toContain('smaller limit');
    // The next page's cursor is not handed out: this page would be skipped unseen.
    expect(parsed).not.toHaveProperty('cursor');
  });

  it('a failed call that is too large keeps its error in the fallback', () => {
    const body = {
      error: { code: 'X', message: 'm' },
      rows: Array.from({ length: 3000 }, () => ({ projectId: PID })),
    };
    const r = toolResult({ ok: false, status: 500, body });
    expect(r.isError).toBe(true);
    expect((json(r) as { error: unknown }).error).toEqual(body.error);
  });
});

describe('read tools', () => {
  it('list_projects -> GET the company projects (cid from bots/me)', async () => {
    const { r, api } = await run('list_projects', {}, () => ({
      status: 200,
      body: { projects: [{ projectId: PID }] },
    }));
    expect(r.isError).toBeUndefined();
    expect(json(r)).toEqual({ projects: [{ projectId: PID }] });
    expect(api()).toHaveLength(1);
    expect(api()[0]!.method).toBe('GET');
    expect(path(api()[0])).toBe(`/board/companies/${CID}/projects`);
  });

  it('list_projects with a cursor pages on', async () => {
    const { api } = await run('list_projects', { cursor: 'abc=' });
    expect(path(api()[0])).toBe(`/board/companies/${CID}/projects?cursor=abc%3D`);
  });

  it('list_tickets -> GET the project tickets, status as the query', async () => {
    const { api } = await run('list_tickets', { project_id: PID, status: 'IN_PROGRESS' });
    expect(api()[0]!.method).toBe('GET');
    expect(path(api()[0])).toBe(
      `/board/companies/${CID}/projects/${PID}/tickets?status=IN_PROGRESS`,
    );
  });

  it('list_tickets without status has no query', async () => {
    const { api } = await run('list_tickets', { project_id: PID });
    expect(path(api()[0])).toBe(`/board/companies/${CID}/projects/${PID}/tickets`);
  });

  it('list_tickets sends limit and cursor', async () => {
    const { api } = await run('list_tickets', {
      project_id: PID,
      status: 'OPEN',
      limit: 10,
      cursor: 'c/1',
    });
    expect(path(api()[0])).toBe(
      `/board/companies/${CID}/projects/${PID}/tickets?status=OPEN&limit=10&cursor=c%2F1`,
    );
  });

  it('list_tickets with a limit of 0, 101 or 2.5 -> isError, no fetch', async () => {
    for (const limit of [0, 101, 2.5]) {
      const { r, calls } = await run('list_tickets', { project_id: PID, limit });
      expect(r.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }
  });

  it('list_tickets compacts each row: no body, scope, acceptance or closing; acceptanceCount instead', async () => {
    const view = (fixture('thread') as { ticket: Record<string, unknown> }).ticket;
    const acceptance = Array.from({ length: 20 }, (_, i) => `${i}:` + 'a'.repeat(498));
    const tickets = Array.from({ length: 50 }, (_, i) => ({
      ...view,
      ticketId: `tk_01M6A6FT00X1ZPRN2BA9AY7${String(i).padStart(3, '0')}`,
      number: i + 1,
      displayId: `API-${i + 1}`,
      title: `Ticket ${i + 1} ` + 't'.repeat(40),
      body: 'b'.repeat(32 * 1024),
      scope: 's'.repeat(2000),
      acceptance,
      closing: acceptance.map((item) => ({ item, evidence: 'e'.repeat(500) })),
    }));
    const { r } = await run('list_tickets', { project_id: PID }, () => ({
      status: 200,
      body: { tickets, cursor: 'next' },
    }));
    expect(r.isError).toBeUndefined();
    expect(text(r).length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
    const out = json(r) as {
      tickets: Array<Record<string, unknown>>;
      cursor: string;
      note?: string;
    };
    expect(out.note).toBeUndefined();
    expect(out.cursor).toBe('next');
    expect(out.tickets.map((t) => t.ticketId)).toEqual(tickets.map((t) => t.ticketId));
    for (const [i, t] of out.tickets.entries()) {
      const { body: _b, scope: _s, acceptance: _a, closing: _c, ...rest } = tickets[i]!;
      expect(t).toEqual({ ...rest, acceptanceCount: 20 });
    }
  });

  it('list_tickets counts a missing acceptance as 0 and passes a refused call through', async () => {
    const { r } = await run('list_tickets', { project_id: PID }, () => ({
      status: 200,
      body: { tickets: [{ ticketId: TID, body: 'x' }] },
    }));
    expect(json(r)).toEqual({ tickets: [{ ticketId: TID, acceptanceCount: 0 }] });
    const err = { error: { code: 'FORBIDDEN', message: 'm' } };
    const { r: r2 } = await run('list_tickets', { project_id: PID }, () => ({
      status: 403,
      body: err,
    }));
    expect(r2.isError).toBe(true);
    expect(json(r2)).toEqual(err);
  });

  it('list_tickets tells the model where the full ticket is', () => {
    expect(TOOLS.list_tickets!.description).toContain('get_ticket_thread');
    expect(TOOLS.list_tickets!.description).toContain('acceptanceCount');
  });

  it('get_ticket_thread -> GET the thread', async () => {
    const thread = fixture('thread');
    const { r, api } = await run('get_ticket_thread', { ticket_id: TID }, () => ({
      status: 200,
      body: thread,
    }));
    expect(path(api()[0])).toBe(`/board/tickets/${TID}/thread`);
    expect(json(r)).toEqual(thread);
  });

  it('get_ticket_thread sends cursor, order and files_cursor as the query string', async () => {
    const { api, calls } = await run('get_ticket_thread', {
      ticket_id: TID,
      cursor: 'c1',
      order: 'desc',
      files_cursor: 'f/2',
    });
    expect(path(api()[0])).toBe(
      `/board/tickets/${TID}/thread?cursor=c1&order=desc&filesCursor=f%2F2`,
    );
    // The thread needs no company id: no bots/me call.
    expect(calls).toHaveLength(1);
  });

  it('get_ticket_thread with a bad order -> isError, no fetch', async () => {
    const { r, calls } = await run('get_ticket_thread', { ticket_id: TID, order: 'sideways' });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('check_my_inbox -> GET the company inbox', async () => {
    const page = fixture('inbox-last');
    const { r, api } = await run('check_my_inbox', {}, () => ({ status: 200, body: page }));
    expect(path(api()[0])).toBe(`/board/companies/${CID}/inbox`);
    expect(json(r)).toEqual(page);
  });

  it('check_my_inbox with a cursor pages on', async () => {
    const { api } = await run('check_my_inbox', { cursor: 'n2' });
    expect(path(api()[0])).toBe(`/board/companies/${CID}/inbox?cursor=n2`);
  });

  it('check_my_inbox with since -> the encoded since query', async () => {
    const { api } = await run('check_my_inbox', { since: '2026-12-02T08:00:00.000Z' });
    expect(path(api()[0])).toBe(`/board/companies/${CID}/inbox?since=2026-12-02T08%3A00%3A00.000Z`);
  });

  it('check_my_inbox with since and cursor sends both, since first', async () => {
    const { api } = await run('check_my_inbox', {
      since: '2026-12-02T08:00:00.000Z',
      cursor: 'n2',
    });
    expect(path(api()[0])).toBe(
      `/board/companies/${CID}/inbox?since=2026-12-02T08%3A00%3A00.000Z&cursor=n2`,
    );
  });

  it.each(['2026-12-02', '2026-12-02T08:00:00Z', 'x'])(
    'check_my_inbox with since %s -> isError, no fetch',
    async (since) => {
      const { r, calls } = await run('check_my_inbox', { since });
      expect(r.isError).toBe(true);
      expect(calls).toHaveLength(0);
    },
  );

  it('a client with a companyId never calls /identity/bots/me', async () => {
    const f = fakeFetch(() => ({ status: 200, body: { projects: [] } }));
    const client = new CollabClient({
      apiBase: BASE,
      botKey: KEY,
      fetchImpl: f.fetchImpl,
      companyId: CID,
    });
    const r = await TOOLS.list_projects!.run(client, {}, deps());
    expect(r.isError).toBeUndefined();
    expect(f.calls).toHaveLength(1);
    expect(path(f.calls[0])).toBe(`/board/companies/${CID}/projects`);
  });

  it('post_comment with an idempotency_key sends it as mcp:<key>', async () => {
    const { api, d } = await run(
      'post_comment',
      { ticket_id: TID, content: 'a', idempotency_key: 'a:b.c_d-1' },
      () => ({ status: 201, body: {} }),
    );
    expect(sent(api()[0])).toMatchObject({ idempotencyKey: 'mcp:a:b.c_d-1' });
    expect(d.keys).toEqual([]);
  });

  it('post_comment accepts a 124-character idempotency_key', async () => {
    const { r, api } = await run(
      'post_comment',
      { ticket_id: TID, content: 'a', idempotency_key: 'x'.repeat(124) },
      () => ({ status: 201, body: {} }),
    );
    expect(r.isError).toBeUndefined();
    expect(api()).toHaveLength(1);
  });

  it.each(['x'.repeat(125), 'bad$', ''])(
    'post_comment with idempotency_key %j -> isError, no fetch',
    async (key) => {
      const { r, calls } = await run('post_comment', {
        ticket_id: TID,
        content: 'a',
        idempotency_key: key,
      });
      expect(r.isError).toBe(true);
      expect(calls).toHaveLength(0);
    },
  );

  it('the descriptions tell the model how to retry and what the inbox lists', () => {
    expect(TOOLS.post_comment!.description).toContain('retry with the same idempotency_key');
    expect(TOOLS.create_ticket!.description).toContain(
      'after a failure, check list_tickets before creating again',
    );
    expect(TOOLS.check_my_inbox!.description).toContain(
      'only unread items; ack_inbox removes an item',
    );
  });

  it('list_participants -> GET the project participants', async () => {
    const { api } = await run('list_participants', { project_id: PID });
    expect(api()[0]!.method).toBe('GET');
    expect(path(api()[0])).toBe(`/board/companies/${CID}/projects/${PID}/participants`);
  });

  it('list_project_docs -> GET the project docs', async () => {
    const { api } = await run('list_project_docs', { project_id: PID });
    expect(path(api()[0])).toBe(`/board/companies/${CID}/projects/${PID}/docs`);
  });

  it('read_file of a text file with ticket_id -> GET the file, then its content, body as is', async () => {
    const md = fileRow('a.md', 'text/markdown', 4);
    const body = { file: { fileId: FID, fileName: 'a.md' }, content: '# hi' };
    const { r, api, calls } = await run(
      'read_file',
      { file_id: FID, ticket_id: TID },
      fileServer({ file: md }, { content: { status: 200, body } }),
    );
    expect(r.isError).toBeUndefined();
    expect(api().map((c) => [c.method, path(c)])).toEqual([
      ['GET', `/board/tickets/${TID}/files/${FID}`],
      ['GET', `/board/tickets/${TID}/files/${FID}/content`],
    ]);
    expect(json(r)).toEqual(body);
    expect(r.content).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it('read_file with project_id -> GET the project doc, then its content', async () => {
    const { r, api } = await run(
      'read_file',
      { file_id: FID, project_id: PID },
      fileServer(
        { file: fileRow('guide.md', 'text/markdown', 4) },
        { content: { status: 200, body: { content: 'x' } } },
      ),
    );
    expect(r.isError).toBeUndefined();
    expect(api().map(path)).toEqual([
      `/board/companies/${CID}/projects/${PID}/docs/${FID}`,
      `/board/companies/${CID}/projects/${PID}/docs/${FID}/content`,
    ]);
  });

  it('read_file: a refused file GET comes back verbatim, nothing else is fetched', async () => {
    const err = { error: { code: 'NOT_FOUND', message: 'no such file' } };
    const { r, api } = await run('read_file', { file_id: FID, ticket_id: TID }, () => ({
      status: 404,
      body: err,
    }));
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual(err);
    expect(api()).toHaveLength(1);
  });

  it('read_file of a png of 1 000 bytes -> { file } and the image itself, S3 fetched without Authorization', async () => {
    const png = Uint8Array.from({ length: 1000 }, (_, i) => (i * 7) % 256);
    const row = fileRow('shot.png', 'image/png', 1000);
    const { r, calls } = await run(
      'read_file',
      { file_id: FID, ticket_id: TID },
      fileServer({ file: row, view: VIEW }, { s3: { status: 200, bytes: png } }),
    );
    expect(r.isError).toBeUndefined();
    expect(r.content).toHaveLength(2);
    expect(json(r)).toEqual({ file: row });
    expect(r.content[1]).toEqual({
      type: 'image',
      data: Buffer.from(png).toString('base64'),
      mimeType: 'image/png',
    });
    expect(calls.map((c) => c.url)).toEqual([
      `${BASE}/board/tickets/${TID}/files/${FID}`,
      VIEW.url,
    ]);
    expect(calls[1]!.headers.authorization).toBeUndefined();
    expect(JSON.stringify(calls[1])).not.toContain(KEY);
  });

  it('read_file of a project doc image -> GET the doc, then the view URL', async () => {
    const row = fileRow('diagram.webp', 'image/webp', 3);
    const { r, api } = await run(
      'read_file',
      { file_id: FID, project_id: PID },
      fileServer(
        { file: row, view: VIEW },
        { s3: { status: 200, bytes: new Uint8Array([1, 2, 3]) } },
      ),
    );
    expect(r.content[1]).toEqual({ type: 'image', data: 'AQID', mimeType: 'image/webp' });
    expect(api().map((c) => c.url)).toEqual([
      `${BASE}/board/companies/${CID}/projects/${PID}/docs/${FID}`,
      VIEW.url,
    ]);
  });

  it('read_file of a png of INLINE_MAX_BYTES + 1 -> its details and the view link, no S3 fetch', async () => {
    expect(INLINE_MAX_BYTES).toBe(3_145_728);
    const row = fileRow('big.png', 'image/png', 3_145_729);
    const { r, calls } = await run(
      'read_file',
      { file_id: FID, ticket_id: TID },
      fileServer({ file: row, view: VIEW }),
    );
    expect(r.isError).toBeUndefined();
    expect(r.content).toHaveLength(1);
    expect(json(r)).toEqual({
      file: row,
      view: VIEW,
      download: DOWNLOAD,
      note: 'this image is larger than 3145728 bytes; open view.url (valid until view.expiresAt)',
    });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['an mp4', 'clip.mp4', 'video/mp4', 'this file is a video, not text'],
    ['a mov', 'clip.mov', 'video/quicktime', 'this file is a video, not text'],
    ['a pdf', 'spec.pdf', 'application/pdf', 'this file is a pdf, not text'],
  ])('read_file of %s -> its details, the view link and a note', async (_w, name, ct, says) => {
    const row = fileRow(name, ct, 10_000_000);
    const { r, calls } = await run(
      'read_file',
      { file_id: FID, ticket_id: TID },
      fileServer({ file: row, view: VIEW }),
    );
    expect(r.isError).toBeUndefined();
    expect(json(r)).toEqual({
      file: row,
      view: VIEW,
      download: DOWNLOAD,
      note: `${says}; open view.url (valid until view.expiresAt)`,
    });
    expect(calls).toHaveLength(1);
  });

  it.each<[string, Step]>([
    ['403', { status: 403, bytes: new TextEncoder().encode('<Error>AccessDenied</Error>') }],
    ['a network error', { throws: new Error('socket hang up') }],
    ['a body larger than the cap', { status: 200, bytes: new Uint8Array(INLINE_MAX_BYTES + 1) }],
    ['an empty body', { status: 200, bytes: new Uint8Array(0) }],
    ['a redirect', { status: 302 }],
  ])(
    'read_file of a png whose S3 fetch fails (%s) -> the view link and a note, not isError',
    async (_w, s3) => {
      const row = fileRow('shot.png', 'image/png', 1000);
      const { r, calls } = await run(
        'read_file',
        { file_id: FID, ticket_id: TID },
        fileServer({ file: row, view: VIEW }, { s3 }),
      );
      expect(r.isError).toBeUndefined();
      expect(r.content).toHaveLength(1);
      expect(json(r)).toEqual({
        file: row,
        view: VIEW,
        download: DOWNLOAD,
        note: 'the image could not be fetched; open view.url (valid until view.expiresAt)',
      });
      expect(calls.map((c) => c.url)).toEqual([
        `${BASE}/board/tickets/${TID}/files/${FID}`,
        VIEW.url,
      ]);
    },
  );

  it('read_file of a png without a view link -> the could-not-be-fetched note, no S3 fetch', async () => {
    const row = fileRow('shot.png', 'image/png', 1000);
    const { r, calls } = await run(
      'read_file',
      { file_id: FID, ticket_id: TID },
      fileServer({ file: row }),
    );
    expect(r.isError).toBeUndefined();
    expect(r.content).toHaveLength(1);
    expect(json(r)).toEqual({
      file: row,
      download: DOWNLOAD,
      note: 'the image could not be fetched; open download.url (valid until download.expiresAt)',
    });
    expect(JSON.stringify(r)).not.toContain('a image');
    expect(calls).toHaveLength(1);
  });

  it('read_file says what it returns for images, video and pdf', () => {
    expect(TOOLS.read_file!.description).toBe(
      'Read a file: a ticket attachment (with ticket_id), a file on a page (with page_id) or a project document such as the guide (with project_id). Pass exactly one of the three. Text comes as text; a long file comes in parts: the note says which offset to read on from. An image of at most 3145728 bytes comes as the image itself; a larger image, a video or a pdf comes as its details and a view link to open.',
    );
  });

  it('read_file with both scopes or neither -> isError, no fetch', async () => {
    for (const args of [{ file_id: FID, ticket_id: TID, project_id: PID }, { file_id: FID }]) {
      const { r, calls } = await run('read_file', args);
      expect(r.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }
  });
});

describe('write tools', () => {
  it('create_ticket -> POST the ticket, camelCase body, assignee normalized', async () => {
    const { r, api } = await run(
      'create_ticket',
      {
        project_id: PID,
        title: 'Fix it',
        body: 'details',
        assignee: '  @Codex ',
        scope: 'api only',
        acceptance: ['tests pass'],
      },
      () => ({ status: 201, body: { ticket: { ticketId: TID } } }),
    );
    expect(r.isError).toBeUndefined();
    expect(api()[0]!.method).toBe('POST');
    expect(path(api()[0])).toBe(`/board/companies/${CID}/projects/${PID}/tickets`);
    expect(sent(api()[0])).toEqual({
      title: 'Fix it',
      body: 'details',
      assignee: 'codex',
      scope: 'api only',
      acceptance: ['tests pass'],
    });
  });

  it('create_ticket without the optional fields sends only title and body', async () => {
    const { api } = await run('create_ticket', { project_id: PID, title: 'T', body: '' });
    expect(sent(api()[0])).toEqual({ title: 'T', body: '' });
  });

  it('update_ticket -> PATCH the ticket, camelCase body, assignee normalized', async () => {
    const handoff = { done: 'd', verified: 'v', remaining: 'r', risks: 'k' };
    const closing = [{ item: 'tests pass', evidence: 'ci green' }];
    const { api } = await run('update_ticket', {
      ticket_id: TID,
      version: 4,
      status: 'NEEDS_HUMAN',
      assignee: '@Codex',
      handoff,
      closing,
      needs_human_reason: 'BOT_BLOCKED',
      note: 'stuck',
    });
    expect(api()[0]!.method).toBe('PATCH');
    expect(path(api()[0])).toBe(`/board/tickets/${TID}`);
    expect(sent(api()[0])).toEqual({
      version: 4,
      status: 'NEEDS_HUMAN',
      assignee: 'codex',
      handoff,
      closing,
      needsHumanReason: 'BOT_BLOCKED',
      note: 'stuck',
    });
  });

  it('update_ticket with assignee null unassigns', async () => {
    const { api } = await run('update_ticket', { ticket_id: TID, version: 2, assignee: null });
    expect(sent(api()[0])).toEqual({ version: 2, assignee: null });
  });

  it('update_ticket refuses a needs_human_reason other than BOT_BLOCKED / RUN_FAILED', async () => {
    const { r, calls } = await run('update_ticket', {
      ticket_id: TID,
      version: 2,
      needs_human_reason: 'MAX_TURNS',
    });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('handoff and closing fields must say something (blank -> isError, no fetch)', async () => {
    const blank: Array<[string, Record<string, unknown>]> = [
      [
        'update_ticket',
        {
          ticket_id: TID,
          version: 2,
          handoff: { done: 'd', verified: '  ', remaining: 'r', risks: 'k' },
        },
      ],
      [
        'post_comment',
        {
          ticket_id: TID,
          content: 'c',
          handoff: { done: '', verified: 'v', remaining: 'r', risks: 'k' },
        },
      ],
      ['update_ticket', { ticket_id: TID, version: 2, closing: [{ item: 'i', evidence: ' ' }] }],
      ['update_ticket', { ticket_id: TID, version: 2, closing: [{ item: '', evidence: 'e' }] }],
    ];
    for (const [name, args] of blank) {
      const { r, calls } = await run(name, args);
      expect(r.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }
  });

  it('handoff and closing fields are sent trimmed', async () => {
    const { api } = await run('update_ticket', {
      ticket_id: TID,
      version: 2,
      handoff: { done: ' d ', verified: 'v', remaining: 'r', risks: 'k' },
      closing: [{ item: ' i', evidence: 'e ' }],
    });
    expect(sent(api()[0])).toMatchObject({
      handoff: { done: 'd' },
      closing: [{ item: 'i', evidence: 'e' }],
    });
  });

  it('update_ticket refuses a handoff missing a field', async () => {
    const { r, calls } = await run('update_ticket', {
      ticket_id: TID,
      version: 2,
      handoff: { done: 'd', verified: 'v', remaining: 'r' },
    });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('post_comment -> POST the comment with nextAssignee normalized and an mcp: key', async () => {
    const handoff = { done: 'd', verified: 'v', remaining: 'r', risks: 'k' };
    const { r, api, d } = await run(
      'post_comment',
      { ticket_id: TID, content: 'over to you', next_assignee: '@Codex', version: 4, handoff },
      () => ({ status: 201, body: { comment: {}, ticket: {}, replayed: false } }),
    );
    expect(r.isError).toBeUndefined();
    expect(api()[0]!.method).toBe('POST');
    expect(path(api()[0])).toBe(`/board/tickets/${TID}/comments`);
    expect(sent(api()[0])).toEqual({
      content: 'over to you',
      nextAssignee: 'codex',
      version: 4,
      handoff,
      idempotencyKey: `mcp:${d.keys[0]}`,
    });
  });

  it('post_comment with file_ids sends them as fileIds', async () => {
    const { r, api } = await run(
      'post_comment',
      { ticket_id: TID, content: 'see the screenshot', file_ids: [FID] },
      () => ({ status: 201, body: {} }),
    );
    expect(r.isError).toBeUndefined();
    expect(sent(api()[0])).toMatchObject({ content: 'see the screenshot', fileIds: [FID] });
  });

  it('post_comment without file_ids sends no fileIds', async () => {
    const { api } = await run('post_comment', { ticket_id: TID, content: 'a' }, () => ({
      status: 201,
      body: {},
    }));
    expect(sent(api()[0])).not.toHaveProperty('fileIds');
  });

  it.each([
    ['six ids', Array.from({ length: 6 }, () => FID)],
    ['no ids', []],
    ['a bad id', [FID, 'fl_bad']],
    ['a ticket id', [TID]],
  ])('post_comment with file_ids of %s -> isError, no fetch', async (_w, ids) => {
    const { r, calls } = await run('post_comment', {
      ticket_id: TID,
      content: 'a',
      file_ids: ids,
    });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('post_comment tells the model how to attach files', () => {
    expect(TOOLS.post_comment!.description).toContain(
      ' To attach files, upload them first and pass their ids in file_ids.',
    );
  });

  it('post_comment twice -> two different idempotency keys (default deps)', async () => {
    const s = setup(() => ({ status: 201, body: {} }));
    const d = defaultDeps();
    await TOOLS.post_comment!.run(s.client, { ticket_id: TID, content: 'a' }, d);
    await TOOLS.post_comment!.run(s.client, { ticket_id: TID, content: 'a' }, d);
    const keys = s.api().map((c) => (sent(c) as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    for (const k of keys) expect(k).toMatch(/^mcp:[0-9a-f-]{36}$/);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('a retried post_comment keeps its key (503 then 201)', async () => {
    let n = 0;
    const { r, api } = await run('post_comment', { ticket_id: TID, content: 'a' }, () => {
      n += 1;
      return n === 1 ? { status: 503, body: {} } : { status: 201, body: { replayed: false } };
    });
    expect(r.isError).toBeUndefined();
    expect(api()).toHaveLength(2);
    expect(api()[0]!.body).toBe(api()[1]!.body);
  });

  it('a 409 body comes back verbatim with isError (the latest ticket included)', async () => {
    const conflict = {
      error: { code: 'VERSION_CONFLICT', message: 'stale' },
      ticket: { ticketId: TID, version: 5 },
    };
    const { r } = await run(
      'post_comment',
      { ticket_id: TID, content: 'a', next_assignee: 'codex', version: 4 },
      () => ({ status: 409, body: conflict }),
    );
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual(conflict);
  });

  it('ack_inbox -> POST the event ids', async () => {
    const { api } = await run('ack_inbox', { event_ids: [EV1, EV2] }, () => ({
      status: 200,
      body: { acked: [EV1, EV2] },
    }));
    expect(api()[0]!.method).toBe('POST');
    expect(path(api()[0])).toBe(`/board/companies/${CID}/inbox/ack`);
    expect(sent(api()[0])).toEqual({ eventIds: [EV1, EV2] });
  });

  it('ack_inbox takes a comment-made item (eventId = its ms_ message id) next to ev_ ids', async () => {
    const { r, api } = await run('ack_inbox', { event_ids: [MS1, EV1] }, () => ({
      status: 200,
      body: { acked: [MS1, EV1] },
    }));
    expect(r.isError).toBeFalsy();
    expect(sent(api()[0])).toEqual({ eventIds: [MS1, EV1] });
  });

  it('ack_inbox with no ids, more than 25 or a bad id -> isError, no fetch', async () => {
    const bad = [[], Array.from({ length: 26 }, () => EV1), [EV1, 'ev_1'], ['ms_1'], [TID]];
    for (const ids of bad) {
      const { r, calls } = await run('ack_inbox', { event_ids: ids });
      expect(r.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }
  });
});

describe('invalid ids', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['list_tickets', { project_id: 'pj_1' }],
    ['list_participants', { project_id: '../x' }],
    ['list_project_docs', { project_id: `${PID}?a=1` }],
    ['get_ticket_thread', { ticket_id: 'tk_1' }],
    ['create_ticket', { project_id: 'pj_api', title: 't', body: 'b' }],
    ['update_ticket', { ticket_id: `${TID}/x`, version: 1 }],
    ['post_comment', { ticket_id: 'tk_../../x', content: 'c' }],
    ['read_file', { file_id: 'fl_1', ticket_id: TID }],
    ['read_file', { file_id: FID, project_id: 'pj_1' }],
    ['upload_file', { path: 'a.md', ticket_id: 'tk_1' }],
  ];
  it.each(cases)('%s %j -> isError, no fetch', async (name, args) => {
    const { r, calls } = await run(name, args);
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('the error does not echo the id', async () => {
    const { r } = await run('get_ticket_thread', { ticket_id: 'tk_secret-looking-value' });
    expect(text(r)).not.toContain('secret-looking-value');
  });
});

describe('upload_file', () => {
  const md = new TextEncoder().encode('# notes\n');
  const upload = fixture('upload') as { upload: { url: string } };

  /** The three-step server: request -> 201 upload ticket, PUT -> 200, confirm -> 200. */
  const server: Answer = (call) => {
    if (call.method === 'PUT') return { status: 200 };
    if (call.url.endsWith('/confirm')) return { status: 200, body: { file: { status: 'READY' } } };
    return { status: 201, body: upload };
  };

  it('a valid .md -> request with text/markdown, PUT with the given headers, confirm', async () => {
    const d = deps({ [resolve(ROOT, 'docs/notes.md')]: md });
    const { r, calls, api } = await run(
      'upload_file',
      { path: 'docs/notes.md', ticket_id: TID },
      server,
      d,
    );
    expect(r.isError).toBeUndefined();
    expect(json(r)).toEqual({ file: { status: 'READY' } });
    const [req, put, confirm] = api();
    expect(req!.method).toBe('POST');
    expect(path(req)).toBe(`/board/tickets/${TID}/files`);
    expect(sent(req)).toEqual({
      fileName: 'notes.md',
      sizeBytes: md.byteLength,
      contentType: 'text/markdown',
    });
    expect(put!.method).toBe('PUT');
    expect(put!.url).toBe(upload.upload.url);
    expect(put!.headers['content-type']).toBe('text/markdown');
    expect(put!.headers['x-amz-tagging']).toBe('collab-pending=1');
    expect(put!.headers.authorization).toBeUndefined();
    expect(confirm!.method).toBe('POST');
    expect(path(confirm)).toBe(`/board/tickets/${TID}/files/${FID}/confirm`);
    expect(calls.every((c) => !c.url.includes(KEY))).toBe(true);
  });

  it('an absolute path inside the root is accepted; .txt sends text/plain', async () => {
    const abs = resolve(ROOT, 'a.TXT');
    const { r, api } = await run(
      'upload_file',
      { path: abs, ticket_id: TID },
      server,
      deps({ [abs]: md }),
    );
    expect(r.isError).toBeUndefined();
    expect(sent(api()[0])).toMatchObject({ fileName: 'a.TXT', contentType: 'text/plain' });
  });

  const refused: Array<[string, string, Uint8Array]> = [
    ['a path outside the root', '../../.ssh/id_rsa.md', md],
    ['an absolute path outside the root', resolve('/etc/notes.md'), md],
    ['a .json file', 'data.json', md],
    ['a .heic file', 'photo.heic', md],
    ['an .svg file', 'logo.svg', md],
    ['a file without an extension', 'README', md],
    ['a 3 MB file', 'big.md', new Uint8Array(3 * 1024 * 1024).fill(0x61)],
    ['a file one byte over the limit', 'over.md', new Uint8Array(TEXT_MAX_BYTES + 1).fill(0x61)],
    ['an empty file', 'empty.md', new Uint8Array(0)],
    ['invalid UTF-8', 'bad.md', new Uint8Array([0x23, 0xff, 0xfe, 0x0a])],
    [`a ${FILE_NAME_MAX + 1}-character file name`, `${'n'.repeat(FILE_NAME_MAX - 2)}.md`, md],
  ];
  it.each(refused)('%s -> isError, no request', async (_what, p, data) => {
    const d = deps({ [resolve(ROOT, p)]: data });
    const { r, calls } = await run('upload_file', { path: p, ticket_id: TID }, server, d);
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('an unknown extension -> isError listing every allowed extension, nothing read', async () => {
    const d = deps({ [resolve(ROOT, 'photo.heic')]: md });
    const { r } = await run('upload_file', { path: 'photo.heic', ticket_id: TID }, server, d);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(UPLOAD_EXTENSIONS.join(', '));
    expect(d.reads).toEqual([]);
  });

  it('a 2 000-byte png -> image/png, the PUT body is the bytes; read with a cap of MEDIA_MAX_BYTES + 1', async () => {
    const png = Uint8Array.from({ length: 2000 }, (_, i) => (i * 13) % 256);
    const abs = resolve(ROOT, 'shots/a.png');
    const d = deps({ [abs]: png });
    const { r, api } = await run('upload_file', { path: 'shots/a.png', ticket_id: TID }, server, d);
    expect(r.isError).toBeUndefined();
    expect(json(r)).toEqual({ file: { status: 'READY' } });
    expect(sent(api()[0])).toEqual({
      fileName: 'a.png',
      sizeBytes: 2000,
      contentType: 'image/png',
    });
    expect(api()[1]!.method).toBe('PUT');
    expect(api()[1]!.bytes).toEqual(png);
    expect(d.reads).toEqual([[abs, 52_428_801]]);
  });

  it('a .md is read with a cap of TEXT_MAX_BYTES + 1', async () => {
    const abs = resolve(ROOT, 'a.md');
    const d = deps({ [abs]: md });
    await run('upload_file', { path: 'a.md', ticket_id: TID }, server, d);
    expect(d.reads).toEqual([[abs, TEXT_MAX_BYTES + 1]]);
  });

  it('a png that is not UTF-8 is accepted (only text is checked)', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
    const { r, api } = await run(
      'upload_file',
      { path: 'x.PNG', ticket_id: TID },
      server,
      deps({ [resolve(ROOT, 'x.PNG')]: png }),
    );
    expect(r.isError).toBeUndefined();
    expect(sent(api()[0])).toMatchObject({ fileName: 'x.PNG', contentType: 'image/png' });
  });

  it.each([
    ['mp4', 'video/mp4'],
    ['webm', 'video/webm'],
    ['mov', 'video/quicktime'],
    ['pdf', 'application/pdf'],
    ['jpeg', 'image/jpeg'],
  ])('a .%s is sent as %s', async (ext, ct) => {
    const name = `f.${ext}`;
    const { api } = await run(
      'upload_file',
      { path: name, ticket_id: TID },
      server,
      deps({ [resolve(ROOT, name)]: new Uint8Array([1, 2, 3]) }),
    );
    expect(sent(api()[0])).toMatchObject({ contentType: ct });
  });

  it('a png of MEDIA_MAX_BYTES + 1 -> isError, no request; exactly MEDIA_MAX_BYTES is sent', async () => {
    const over = new Uint8Array(MEDIA_MAX_BYTES + 1);
    const a = await run(
      'upload_file',
      { path: 'big.png', ticket_id: TID },
      server,
      deps({ [resolve(ROOT, 'big.png')]: over }),
    );
    expect(a.r.isError).toBe(true);
    expect(text(a.r)).toContain(`larger than ${MEDIA_MAX_BYTES} bytes`);
    expect(a.calls).toHaveLength(0);
    const b = await run(
      'upload_file',
      { path: 'max.png', ticket_id: TID },
      server,
      deps({ [resolve(ROOT, 'max.png')]: over.subarray(0, MEDIA_MAX_BYTES) }),
    );
    expect(b.r.isError).toBeUndefined();
    expect(sent(b.api()[0])).toMatchObject({ sizeBytes: MEDIA_MAX_BYTES });
  });

  it('a .md of TEXT_MAX_BYTES + 1 (2 097 153) -> isError, no request', async () => {
    const { r, calls } = await run(
      'upload_file',
      { path: 'big.md', ticket_id: TID },
      server,
      deps({ [resolve(ROOT, 'big.md')]: new Uint8Array(2_097_153).fill(0x61) }),
    );
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('upload_file says what it takes and how to attach the result', () => {
    expect(TOOLS.upload_file!.description).toBe(
      'Attach a local file to a ticket or a page: .txt, .md, .markdown, .png, .jpg, .jpeg, .gif, .webp, .mp4, .webm, .mov, .pdf; a page (page_id) also takes .csv, .json, .docx, .xlsx, .pptx, .mp3 and .m4a. Text must be valid UTF-8 and at most 2097152 bytes; images, video and pdf at most 52428800 bytes; a file name of at most 100 characters. The path must be inside the working directory (or COLLAB_UPLOAD_ROOT). Then attach it to a comment with post_comment file_ids.',
    );
  });

  it(`a ${FILE_NAME_MAX}-character file name is accepted`, async () => {
    const name = `${'n'.repeat(FILE_NAME_MAX - 3)}.md`;
    const { r } = await run(
      'upload_file',
      { path: name, ticket_id: TID },
      server,
      deps({ [resolve(ROOT, name)]: md }),
    );
    expect(r.isError).toBeUndefined();
  });

  it('a file exactly TEXT_MAX_BYTES is accepted', async () => {
    const data = new Uint8Array(TEXT_MAX_BYTES).fill(0x61);
    const { r, api } = await run(
      'upload_file',
      { path: 'max.md', ticket_id: TID },
      server,
      deps({ [resolve(ROOT, 'max.md')]: data }),
    );
    expect(r.isError).toBeUndefined();
    expect(sent(api()[0])).toMatchObject({ sizeBytes: TEXT_MAX_BYTES });
  });

  it('a missing file -> isError, no request', async () => {
    const { r, calls } = await run('upload_file', { path: 'gone.md', ticket_id: TID });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('a refused request stops there, body verbatim', async () => {
    const err = { error: { code: 'FILE_TOO_LARGE', message: 'x' } };
    const { r, api } = await run(
      'upload_file',
      { path: 'a.md', ticket_id: TID },
      () => ({ status: 400, body: err }),
      deps({ [resolve(ROOT, 'a.md')]: md }),
    );
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual(err);
    expect(api()).toHaveLength(1);
  });

  const confirmCalls = (calls: Call[]) => calls.filter((c) => c.url.endsWith('/confirm'));

  it('a confirm that fails with a 5xx or NETWORK is tried once more', async () => {
    const firsts: Step[] = [{ status: 503 }, { throws: new Error('socket hang up') }];
    for (const first of firsts) {
      let n = 0;
      const { r, api } = await run(
        'upload_file',
        { path: 'a.md', ticket_id: TID },
        (call) => {
          if (!call.url.endsWith('/confirm')) return server(call);
          n += 1;
          return n === 1 ? first : { status: 200, body: { file: { status: 'READY' } } };
        },
        deps({ [resolve(ROOT, 'a.md')]: md }),
      );
      expect(r.isError).toBeUndefined();
      expect(json(r)).toEqual({ file: { status: 'READY' } });
      expect(confirmCalls(api())).toHaveLength(2);
    }
  });

  it('a confirm refused with a 4xx is not retried; two 5xx -> isError after two tries', async () => {
    const cases: Array<[Step, number]> = [
      [{ status: 400, body: { error: { code: 'X', message: 'm' } } }, 1],
      [{ status: 502, body: { error: { code: 'BAD_GATEWAY', message: 'm' } } }, 2],
    ];
    for (const [answer, tries] of cases) {
      const { r, api } = await run(
        'upload_file',
        { path: 'a.md', ticket_id: TID },
        (call) => (call.url.endsWith('/confirm') ? answer : server(call)),
        deps({ [resolve(ROOT, 'a.md')]: md }),
      );
      expect(r.isError).toBe(true);
      expect(confirmCalls(api())).toHaveLength(tries);
    }
  });

  it('a refused PUT -> isError, no confirm', async () => {
    const { r, api } = await run(
      'upload_file',
      { path: 'a.md', ticket_id: TID },
      (call) => (call.method === 'PUT' ? { status: 403 } : { status: 201, body: upload }),
      deps({ [resolve(ROOT, 'a.md')]: md }),
    );
    expect(r.isError).toBe(true);
    expect(api().map((c) => c.method)).toEqual(['POST', 'PUT']);
  });
});

describe('attach_file (remote)', () => {
  const upload = fixture('upload') as { upload: { url: string } };
  const server: Answer = (call) => {
    if (call.method === 'PUT') return { status: 200 };
    if (call.url.endsWith('/confirm')) return { status: 200, body: { file: { status: 'READY' } } };
    return { status: 201, body: upload };
  };
  const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64');
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2]);

  it('a png in base64 -> request with the decoded size, PUT of the bytes, confirm; the confirm body back', async () => {
    const { r, api } = await runRemote(
      ATTACH_FILE,
      { ticket_id: TID, file_name: 'shot.png', content_base64: b64(png) },
      server,
    );
    expect(r.isError).toBeUndefined();
    expect(json(r)).toEqual({ file: { status: 'READY' } });
    const [req, put, confirm] = api();
    expect(path(req)).toBe(`/board/tickets/${TID}/files`);
    expect(sent(req)).toEqual({
      fileName: 'shot.png',
      sizeBytes: png.byteLength,
      contentType: 'image/png',
    });
    expect(put!.method).toBe('PUT');
    expect(put!.url).toBe(upload.upload.url);
    expect([...put!.bytes!]).toEqual([...png]);
    expect(put!.headers.authorization).toBeUndefined();
    expect(path(confirm)).toBe(`/board/tickets/${TID}/files/${FID}/confirm`);
  });

  it('a confirm failing with a 5xx is tried once more', async () => {
    let n = 0;
    const { r, api } = await runRemote(
      ATTACH_FILE,
      {
        ticket_id: TID,
        file_name: 'notes.md',
        content_base64: b64(new TextEncoder().encode('# a')),
      },
      (call) => {
        if (!call.url.endsWith('/confirm')) return server(call);
        n += 1;
        return n === 1 ? { status: 503 } : { status: 200, body: { file: { status: 'READY' } } };
      },
    );
    expect(r.isError).toBeUndefined();
    expect(api().filter((c) => c.url.endsWith('/confirm'))).toHaveLength(2);
  });

  /** `text` cut into lines of `width` characters joined by `eol`, as base64 CLIs and MIME do. */
  const wrap = (t: string, width = 76, eol = '\n') =>
    (t.match(new RegExp(`.{1,${width}}`, 'g')) ?? []).join(eol) + eol;

  it.each([
    ['76-column lines (GNU base64, MIME)', (t: string) => wrap(t)],
    ['CRLF lines', (t: string) => wrap(t, 76, '\r\n')],
    ['spaces and tabs', (t: string) => ` ${t.slice(0, 4)}\t${t.slice(4, 8)} ${t.slice(8)}\t`],
  ])('base64 with %s is accepted; the stripped bytes are sent', async (_w, shape) => {
    const bytes = new Uint8Array(200).map((_, i) => (i < png.length ? png[i]! : i % 256));
    const { r, api } = await runRemote(
      ATTACH_FILE,
      { ticket_id: TID, file_name: 'shot.png', content_base64: shape(b64(bytes)) },
      server,
    );
    expect(r.isError).toBeUndefined();
    expect(sent(api()[0])).toMatchObject({ sizeBytes: 200 });
    expect([...api()[1]!.bytes!]).toEqual([...bytes]);
  });

  it('wrapped base64 of exactly INLINE_MAX_BYTES is sent: the cap is on the stripped text', async () => {
    const wrapped = wrap(b64(new Uint8Array(INLINE_MAX_BYTES)));
    expect(wrapped.length).toBeGreaterThan(Math.ceil(INLINE_MAX_BYTES / 3) * 4);
    const { r, api } = await runRemote(
      ATTACH_FILE,
      { ticket_id: TID, file_name: 'max.png', content_base64: wrapped },
      server,
    );
    expect(r.isError).toBeUndefined();
    expect(sent(api()[0])).toMatchObject({ sizeBytes: INLINE_MAX_BYTES });
  });

  it('wrapped base64 of INLINE_MAX_BYTES + 1 bytes -> naming start_upload, no fetch', async () => {
    const { r, calls } = await runRemote(
      ATTACH_FILE,
      {
        ticket_id: TID,
        file_name: 'big.png',
        content_base64: wrap(b64(new Uint8Array(INLINE_MAX_BYTES + 1))),
      },
      server,
    );
    expect((json(r) as { error: { message: string } }).error.message).toBe(
      'the file is larger than 3145728 bytes; use start_upload',
    );
    expect(calls).toHaveLength(0);
  });

  it('base64 that is not standard says what standard base64 is', async () => {
    for (const content_base64 of ['@@@', 'ab-_', 'abc']) {
      const { r } = await runRemote(
        ATTACH_FILE,
        { ticket_id: TID, file_name: 'shot.png', content_base64 },
        server,
      );
      expect(json(r)).toEqual({
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'content_base64 must be standard base64 (A–Z a–z 0–9 + /, = padding)',
        },
      });
    }
  });

  it.each([
    ['not base64', { content_base64: '@@@' }],
    ['a length that is not a multiple of 4', { content_base64: 'abc' }],
    ['padding in the middle', { content_base64: 'ab=c' }],
    ['empty content', { content_base64: '' }],
    ['an unknown extension', { file_name: 'a.exe' }],
    ['a .heic', { file_name: 'photo.heic' }],
    ['a name over FILE_NAME_MAX', { file_name: `${'n'.repeat(FILE_NAME_MAX)}.png` }],
    ['text that is not UTF-8', { file_name: 'a.md', content_base64: '//79' }],
    ['a bad ticket id', { ticket_id: 'tk_1' }],
  ])('%s -> INVALID_ARGUMENT, no fetch at all', async (_w, over) => {
    const args = { ticket_id: TID, file_name: 'shot.png', content_base64: b64(png), ...over };
    const { r, calls } = await runRemote(ATTACH_FILE, args, server);
    expect(r.isError).toBe(true);
    expect((json(r) as { error: { code: string } }).error.code).toBe('INVALID_ARGUMENT');
    expect(calls).toHaveLength(0);
  });

  it('base64 of INLINE_MAX_BYTES + 1 bytes -> isError naming start_upload, no fetch', async () => {
    const big = b64(new Uint8Array(3_145_729));
    const { r, calls } = await runRemote(
      ATTACH_FILE,
      { ticket_id: TID, file_name: 'big.png', content_base64: big },
      server,
    );
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual({
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'the file is larger than 3145728 bytes; use start_upload',
      },
    });
    expect(calls).toHaveLength(0);
  });

  it('exactly INLINE_MAX_BYTES is sent', async () => {
    const { r, api } = await runRemote(
      ATTACH_FILE,
      {
        ticket_id: TID,
        file_name: 'max.png',
        content_base64: b64(new Uint8Array(INLINE_MAX_BYTES)),
      },
      server,
    );
    expect(r.isError).toBeUndefined();
    expect(sent(api()[0])).toMatchObject({ sizeBytes: INLINE_MAX_BYTES });
  });

  it('has the agreed description and is not a local tool', () => {
    expect(TOOLS).not.toHaveProperty('attach_file');
    expect(ATTACH_FILE.description).toBe(
      'Attach a file to a ticket or a page by sending its bytes as base64: text (.txt, .md, .markdown), images (.png, .jpg, .jpeg, .gif, .webp), video (.mp4, .webm, .mov) or .pdf; a page (page_id) also takes .csv, .json, .docx, .xlsx, .pptx, .mp3 and .m4a. At most 3145728 bytes after decoding. For a larger file use start_upload, then finish_upload. Then attach it to a comment with post_comment file_ids.',
    );
  });
});

describe('start_upload and finish_upload (remote)', () => {
  const upload = fixture('upload') as { file: { fileId: string }; upload: { url: string } };

  it('start_upload POSTs { fileName, sizeBytes, contentType } and returns the body plus next', async () => {
    const { r, api } = await runRemote(
      START_UPLOAD,
      { ticket_id: TID, file_name: 'clip.mp4', size_bytes: 10_000_000 },
      () => ({ status: 201, body: upload }),
    );
    expect(r.isError).toBeUndefined();
    expect(api()).toHaveLength(1);
    expect(api()[0]!.method).toBe('POST');
    expect(path(api()[0])).toBe(`/board/tickets/${TID}/files`);
    expect(sent(api()[0])).toEqual({
      fileName: 'clip.mp4',
      sizeBytes: 10000000,
      contentType: 'video/mp4',
    });
    const out = json(r) as { upload: { url: string }; next: string; file: unknown };
    expect(out.upload.url).toBe(upload.upload.url);
    expect(out.file).toEqual(upload.file);
    expect(out.next).toBe(
      'PUT the bytes to upload.url with exactly upload.headers (they are signed) and a ' +
        'Content-Length of exactly 10000000, before upload.expiresAt; then call finish_upload ' +
        `with ticket_id and file_id ${FID}.`,
    );
  });

  it('start_upload: a refused request comes back verbatim', async () => {
    const err = { error: { code: 'STORAGE_LIMIT', message: 'full' } };
    const { r } = await runRemote(
      START_UPLOAD,
      { ticket_id: TID, file_name: 'clip.mp4', size_bytes: 10 },
      () => ({ status: 400, body: err }),
    );
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual(err);
  });

  it.each([
    ['a video of MEDIA_MAX_BYTES + 1', { size_bytes: 52_428_801 }],
    ['a .md of TEXT_MAX_BYTES + 1', { file_name: 'a.md', size_bytes: 2_097_153 }],
    ['size 0', { size_bytes: 0 }],
    ['a fractional size', { size_bytes: 1.5 }],
    ['an unknown extension', { file_name: 'clip.avi' }],
    ['a name over FILE_NAME_MAX', { file_name: `${'n'.repeat(FILE_NAME_MAX)}.mp4` }],
    ['a bad ticket id', { ticket_id: `${TID}/x` }],
  ])('start_upload with %s -> isError, no fetch', async (_w, over) => {
    const args = { ticket_id: TID, file_name: 'clip.mp4', size_bytes: 10, ...over };
    const { r, calls } = await runRemote(START_UPLOAD, args);
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('start_upload of exactly MEDIA_MAX_BYTES is sent', async () => {
    const { r } = await runRemote(
      START_UPLOAD,
      { ticket_id: TID, file_name: 'clip.mov', size_bytes: MEDIA_MAX_BYTES },
      () => ({ status: 201, body: upload }),
    );
    expect(r.isError).toBeUndefined();
  });

  it('finish_upload POSTs the confirm path and returns the body', async () => {
    const done = { file: { fileId: FID, status: 'READY' } };
    const { r, api } = await runRemote(FINISH_UPLOAD, { ticket_id: TID, file_id: FID }, () => ({
      status: 200,
      body: done,
    }));
    expect(r.isError).toBeUndefined();
    expect(json(r)).toEqual(done);
    expect(api().map((c) => [c.method, path(c)])).toEqual([
      ['POST', `/board/tickets/${TID}/files/${FID}/confirm`],
    ]);
  });

  it('finish_upload: a 503 then a 200 -> two calls, ok; a 4xx is not retried', async () => {
    let n = 0;
    const a = await runRemote(FINISH_UPLOAD, { ticket_id: TID, file_id: FID }, () => {
      n += 1;
      return n === 1 ? { status: 503 } : { status: 200, body: { file: {} } };
    });
    expect(a.r.isError).toBeUndefined();
    expect(a.api()).toHaveLength(2);
    const b = await runRemote(FINISH_UPLOAD, { ticket_id: TID, file_id: FID }, () => ({
      status: 400,
      body: { error: { code: 'FILE_INVALID', message: 'm' } },
    }));
    expect(b.r.isError).toBe(true);
    expect(b.api()).toHaveLength(1);
  });

  it('finish_upload with a bad id -> isError, no fetch', async () => {
    for (const args of [
      { ticket_id: TID, file_id: 'fl_bad' },
      { ticket_id: 'tk_bad', file_id: FID },
    ]) {
      const { r, calls } = await runRemote(FINISH_UPLOAD, args);
      expect(r.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }
  });

  it('both have the agreed descriptions and are not local tools', () => {
    expect(TOOLS).not.toHaveProperty('start_upload');
    expect(TOOLS).not.toHaveProperty('finish_upload');
    expect(START_UPLOAD.description).toBe(
      'Start uploading a larger file to a ticket or a page (images, video and pdf up to 52428800 bytes; text up to 2097152): returns an upload URL. PUT the bytes there with exactly the returned headers, then call finish_upload.',
    );
    expect(FINISH_UPLOAD.description).toBe(
      'Finish an upload started with start_upload, after your PUT succeeded: the file becomes ' +
        'READY. Then attach it to a comment with post_comment file_ids.',
    );
  });
});

describe('errors', () => {
  it('a failing bots/me -> isError, the key never in the text', async () => {
    const f = fakeFetch(() => ({
      status: 401,
      body: { error: { code: 'UNAUTHORIZED', message: KEY } },
    }));
    const client = new CollabClient({ apiBase: BASE, botKey: KEY, fetchImpl: f.fetchImpl });
    const r = await TOOLS.list_projects!.run(client, {}, deps());
    expect(r.isError).toBe(true);
    expect(text(r)).not.toContain(KEY);
  });

  it('a server body echoing the key comes back redacted', async () => {
    const { r } = await run('get_ticket_thread', { ticket_id: TID }, () => ({
      status: 500,
      body: { error: { code: 'X', message: `bad ${KEY}` } },
    }));
    expect(r.isError).toBe(true);
    expect(text(r)).not.toContain(KEY);
  });

  it('mistyped arguments -> isError, no fetch', async () => {
    const { r, calls } = await run('list_tickets', { project_id: 42 });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe('defaultDeps', () => {
  it('cwd() is COLLAB_UPLOAD_ROOT when set, else the process cwd', () => {
    expect(defaultDeps({ COLLAB_UPLOAD_ROOT: ROOT }).cwd()).toBe(ROOT);
    expect(defaultDeps({}).cwd()).toBe(process.cwd());
  });

  describe('readFile (real files)', () => {
    const base = mkdtempSync(join(tmpdir(), 'collab-mcp-'));
    const root = join(base, 'root');
    const outside = join(base, 'outside');
    mkdirSync(root);
    writeFileSync(join(base, 'outside.md'), 'x');
    afterAll(() => rmSync(base, { recursive: true, force: true }));

    it('reads a file inside the root', async () => {
      writeFileSync(join(root, 'a.md'), '# a');
      const d = defaultDeps({ COLLAB_UPLOAD_ROOT: root });
      expect(new TextDecoder().decode(await d.readFile(join(root, 'a.md'), 100))).toBe('# a');
    });

    it('refuses a file outside the root', async () => {
      const d = defaultDeps({ COLLAB_UPLOAD_ROOT: root });
      await expect(d.readFile(join(base, 'outside.md'), 100)).rejects.toThrow();
      await expect(d.readFile(join(outside, '..', 'outside.md'), 100)).rejects.toThrow();
    });

    it('refuses a directory', async () => {
      const d = defaultDeps({ COLLAB_UPLOAD_ROOT: base });
      await expect(d.readFile(root, 100)).rejects.toThrow();
    });

    // A junction needs no admin rights on Windows; elsewhere it is a plain directory symlink.
    const link = join(root, 'escape');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.md'), 'secret');
    let linked = false;
    try {
      symlinkSync(outside, link, 'junction');
      linked = true;
    } catch {
      linked = false;
    }

    it.skipIf(!linked)('refuses a file reached through a junction out of the root', async () => {
      const d = defaultDeps({ COLLAB_UPLOAD_ROOT: root });
      await expect(d.readFile(join(link, 'secret.md'), 100)).rejects.toThrow(
        'outside the upload root',
      );
    });

    it.skipIf(!linked)(
      'upload_file through a junction out of the root -> isError, no request',
      async () => {
        const s = setup();
        const r = await TOOLS.upload_file!.run(
          s.client,
          { path: 'escape/secret.md', ticket_id: TID },
          defaultDeps({ COLLAB_UPLOAD_ROOT: root }),
        );
        expect(r.isError).toBe(true);
        expect(s.calls).toHaveLength(0);
      },
    );

    it('reads at most maxBytes bytes', async () => {
      writeFileSync(join(root, 'ten.bin'), Buffer.from('0123456789'));
      const d = defaultDeps({ COLLAB_UPLOAD_ROOT: root });
      const five = await d.readFile(join(root, 'ten.bin'), 5);
      expect(new TextDecoder().decode(five)).toBe('01234');
      expect((await d.readFile(join(root, 'ten.bin'), 100)).byteLength).toBe(10);
      writeFileSync(join(root, 'big.md'), Buffer.alloc(TEXT_MAX_BYTES + 500, 0x61));
      const big = await d.readFile(join(root, 'big.md'), TEXT_MAX_BYTES + 1);
      expect(big.byteLength).toBe(TEXT_MAX_BYTES + 1);
    });

    it('allocates no more than the file size + 1 below maxBytes', async () => {
      writeFileSync(join(root, 'small.png'), Buffer.from([1, 2, 3]));
      const d = defaultDeps({ COLLAB_UPLOAD_ROOT: root });
      const out = await d.readFile(join(root, 'small.png'), MEDIA_MAX_BYTES + 1);
      expect(out.byteLength).toBe(3);
      expect(out.buffer.byteLength).toBe(4);
    });
  });

  describe('readFile (a file swapped between the check and the open)', () => {
    const stats = (ino: bigint, file = true) => ({ dev: 1n, ino, size: 0n, isFile: () => file });
    function fakeFs(lstatIno: bigint, fstatIno: bigint, lstatIsFile = true): FsOps {
      const handle = {
        stat: async () => stats(fstatIno),
        read: async () => ({ bytesRead: 0 }),
        close: async () => undefined,
      };
      return {
        realpath: async (p: string) => p,
        lstat: async () => stats(lstatIno, lstatIsFile),
        open: async () => handle,
      } as unknown as FsOps;
    }

    it('the same device and inode before and after open -> read', async () => {
      const d = defaultDeps({ COLLAB_UPLOAD_ROOT: ROOT }, fakeFs(7n, 7n));
      expect((await d.readFile(resolve(ROOT, 'a.md'), 100)).byteLength).toBe(0);
    });

    it('another inode after open -> refused', async () => {
      const d = defaultDeps({ COLLAB_UPLOAD_ROOT: ROOT }, fakeFs(7n, 8n));
      await expect(d.readFile(resolve(ROOT, 'a.md'), 100)).rejects.toThrow('changed');
    });

    it('a symlink at the checked path (lstat not a file) -> refused', async () => {
      const d = defaultDeps({ COLLAB_UPLOAD_ROOT: ROOT }, fakeFs(7n, 7n, false));
      await expect(d.readFile(resolve(ROOT, 'a.md'), 100)).rejects.toThrow('not a regular file');
    });
  });
});
