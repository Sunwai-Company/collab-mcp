import { describe, expect, it } from 'vitest';
import {
  apiErrorCode,
  botMe,
  fileGet,
  inboxItems,
  threadView,
  uploadTicket,
} from '../src/shapes.js';
import { fixture } from './helpers.js';

// The fixtures are real Phase ② handler responses (tickets/thread, inbox/list,
// files/requestTicket, identity bots/me) captured from the board handler test worlds.

const TID = 'tk_01M6A6FT00X1ZPRN2BA9AY7CFX';

/** A deep copy of a fixture with `edit` applied (the edits reach into nested fields freely). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;
const edited = (name: string, edit: (b: Loose) => void): unknown => {
  const b = structuredClone(fixture(name)) as Loose;
  edit(b);
  return b;
};

describe('threadView', () => {
  it('decodes the thread of an AUTO_RUN ticket assigned to codex, with a RunPolicy', () => {
    expect(threadView(fixture('thread'))).toEqual({
      ticketId: TID,
      displayId: 'API-1',
      title: 'Fix the build',
      status: 'IN_PROGRESS',
      assigneeId: 'bt_codex',
      labels: ['AUTO_RUN'],
      version: 4,
      runPolicy: { paths: ['C:/repo/api'], allowPush: false },
      maxTurns: null,
    });
  });

  it("reads the project's maxTurns; absent -> null", () => {
    expect(threadView(edited('thread', (b) => (b.project.maxTurns = 6))).maxTurns).toBe(6);
    expect(threadView(fixture('thread')).maxTurns).toBeNull();
  });

  it('rejects a maxTurns that is not a positive integer', () => {
    for (const v of ['6', 0, -1, 2.5, null]) {
      const b = edited('thread', (x) => (x.project.maxTurns = v));
      expect(() => threadView(b), String(v)).toThrow('unexpected thread shape');
    }
  });

  it('no assignee and no RunPolicy -> null for both', () => {
    expect(threadView(fixture('thread-plain'))).toMatchObject({
      ticketId: TID,
      status: 'OPEN',
      assigneeId: null,
      labels: [],
      version: 3,
      runPolicy: null,
    });
  });

  it('copies arrays, so the caller cannot change the body through the view', () => {
    const body = fixture('thread') as { ticket: { labels: string[] } };
    const v = threadView(body);
    v.labels.push('X');
    v.runPolicy!.paths.push('/tmp');
    expect(body.ticket.labels).toEqual(['AUTO_RUN']);
  });

  it('rejects a body missing version (or with a non-integer one)', () => {
    const bodies = [
      edited('thread', (b) => delete b.ticket.version),
      edited('thread', (b) => (b.ticket.version = '4')),
      edited('thread', (b) => (b.ticket.version = 4.5)),
    ];
    for (const b of bodies) expect(() => threadView(b)).toThrow('unexpected thread shape');
  });

  it('rejects anything else that is not a thread', () => {
    const bodies: unknown[] = [
      null,
      'x',
      [],
      {},
      { error: { code: 'TICKET_NOT_FOUND', message: 'm' } },
      edited('thread', (b) => delete b.project),
      edited('thread', (b) => (b.project.runPolicy = { paths: 'C:/repo', allowPush: false })),
      edited('thread', (b) => (b.project.runPolicy = { paths: ['C:/repo'] })),
      edited('thread', (b) => (b.ticket.assignee = { type: 'BOT' })),
      edited('thread', (b) => (b.ticket.labels = ['AUTO_RUN', 1])),
      edited('thread', (b) => delete b.ticket.displayId),
      edited('thread', (b) => (b.ticket.title = null)),
    ];
    for (const b of bodies) expect(() => threadView(b)).toThrow('unexpected thread shape');
  });
});

describe('inboxItems', () => {
  it('a full page: 25 items newest first, and its cursor', () => {
    const page = inboxItems(fixture('inbox-page'));
    expect(page.items).toHaveLength(25);
    expect(page.cursor).toEqual(expect.any(String));
    expect(page.items[0]).toEqual({
      eventId: 'ev_01M8QEE5CGWQ5H7XVR2JX6FCWX',
      ticketId: TID,
      projectId: 'pj_api',
      reason: 'ASSIGNED',
      messageId: null,
      summary: 'event 26',
      createdAt: '2026-12-01T00:00:26.000Z',
      ticket: { displayId: 'API-1', title: 'Fix the build', status: 'IN_PROGRESS' },
    });
  });

  it('the last page: its items and no cursor key', () => {
    const page = inboxItems(fixture('inbox-last'));
    expect(page.items.map((i) => i.reason)).toEqual(['MENTION', 'ASSIGNED']);
    // a comment-made row: its event id is the comment's message id
    expect(page.items[0]!.eventId).toBe(page.items[0]!.messageId);
    expect(page.items[1]!.messageId).toBeNull();
    expect('cursor' in page).toBe(false);
  });

  it('keeps a messageId and a ticket that is gone (null)', () => {
    const body = edited('inbox-last', (b) => {
      b.items[1].ticket = null;
    });
    const page = inboxItems(body);
    expect(page.items[0]!.messageId).toBe('ms_01M8QEDCZ8FEJ1Z6JNRW44X3S6');
    expect(page.items[0]!.ticket).toEqual({
      displayId: 'API-1',
      title: 'Fix the build',
      status: 'IN_PROGRESS',
    });
    expect(page.items[1]!.ticket).toBeNull();
  });

  it('the item copies the ticket, so changing it does not change the body', () => {
    const body = fixture('inbox-last') as { items: Array<{ ticket: { title: string } }> };
    inboxItems(body).items[0]!.ticket!.title = 'changed';
    expect(body.items[0]!.ticket.title).toBe('Fix the build');
  });

  it('an item on a page has no ticket: its page, thread, block and intent', () => {
    const on = { pageId: 'pg_1', threadId: 'th_1', blockId: 'bk_1', intent: 'ACTION_REQUIRED' };
    const body = edited('inbox-last', (b) => {
      Object.assign(b.items[0], on, { ticketId: 'pg_1', ticket: null });
      Object.assign(b.items[1], { ticketId: null, projectId: null, ticket: null });
    });
    const page = inboxItems(body);
    expect(page.items[0]).toMatchObject({ ...on, ticketId: null });
    expect(page.items[1]).toMatchObject({ ticketId: null, projectId: null });
    expect('pageId' in page.items[1]!).toBe(false);
  });

  it('an empty inbox', () => {
    expect(inboxItems({ items: [] })).toEqual({ items: [] });
  });

  it('rejects a body that is not an inbox page', () => {
    const bodies: unknown[] = [
      null,
      {},
      { items: 'x' },
      { items: [], cursor: 7 },
      edited('inbox-last', (b) => delete b.items[0].eventId),
      edited('inbox-last', (b) => (b.items[1].ticketId = 7)),
      edited('inbox-last', (b) => (b.items[1].pageId = 7)),
      edited('inbox-last', (b) => delete b.items[0].summary),
      edited('inbox-last', (b) => delete b.items[0].messageId),
      edited('inbox-last', (b) => (b.items[0].messageId = 7)),
      edited('inbox-last', (b) => delete b.items[0].ticket),
      edited('inbox-last', (b) => (b.items[0].ticket = { displayId: 'API-1', title: 'x' })),
    ];
    for (const b of bodies) expect(() => inboxItems(b)).toThrow('unexpected inbox shape');
  });
});

describe('uploadTicket', () => {
  it('decodes the 201 { file, upload } body', () => {
    const body = fixture('upload') as { upload: { url: string } };
    expect(uploadTicket(body)).toEqual({
      fileId: 'fl_01M8S4YE2EY0Z50Z5ZF9TTXNSY',
      url: body.upload.url,
      method: 'PUT',
      headers: { 'Content-Type': 'text/markdown', 'x-amz-tagging': 'collab-pending=1' },
    });
  });

  it('rejects a body that is not an upload ticket', () => {
    const bodies: unknown[] = [
      null,
      {},
      edited('upload', (b) => delete b.file),
      edited('upload', (b) => (b.upload.method = 'POST')),
      edited('upload', (b) => (b.upload.headers = { 'Content-Type': 1 })),
      edited('upload', (b) => delete b.upload.url),
    ];
    for (const b of bodies) expect(() => uploadTicket(b)).toThrow('unexpected upload shape');
  });
});

describe('fileGet', () => {
  const file = {
    fileId: 'fl_01M8S4YE2EY0Z50Z5ZF9TTXNSY',
    fileName: 'shot.png',
    contentType: 'image/png',
    sizeBytes: 1000,
    status: 'READY',
  };
  const download = { url: 'https://s3.example.test/d', expiresAt: '2026-12-08T01:00:00.000Z' };
  const view = { url: 'https://s3.example.test/v', expiresAt: '2026-12-08T02:00:00.000Z' };

  it('decodes { file, download, view } and keeps the other file fields', () => {
    expect(fileGet({ file, download, view })).toEqual({ file, download, view });
  });

  it('decodes a text file without view', () => {
    const md = { ...file, fileName: 'a.md', contentType: 'text/markdown' };
    const out = fileGet({ file: md, download });
    expect(out).toEqual({ file: md, download });
    expect(out).not.toHaveProperty('view');
  });

  it('rejects a body without download, or with a bad file or view', () => {
    const bodies: unknown[] = [
      null,
      {},
      { file },
      { file, download: { url: 'x' } },
      { file: { ...file, sizeBytes: '1000' }, download },
      { file: { ...file, contentType: undefined }, download },
      { file, download, view: { expiresAt: 'x' } },
    ];
    for (const b of bodies) expect(() => fileGet(b)).toThrow('unexpected file shape');
  });
});

describe('botMe', () => {
  it('decodes GET /identity/bots/me', () => {
    expect(botMe(fixture('me'))).toEqual({
      botId: 'bt_codex',
      companyId: 'co_1',
      companySlug: 'co-1',
      handle: 'codex',
      name: 'codex',
      kind: 'LOCAL',
      projectIds: ['pj_api'],
    });
  });

  it('keeps a string role and leaves the key out when there is none', () => {
    expect(botMe(fixture('me-role'))).toMatchObject({ role: 'frontend review', name: 'Codex' });
    expect('role' in (botMe(fixture('me')) as object)).toBe(false);
  });

  it('rejects anything else', () => {
    for (const b of [
      null,
      {},
      edited('me', (x) => (x.projectIds = [1])),
      edited('me', (x) => (x.role = 42)),
    ]) {
      expect(() => botMe(b)).toThrow('unexpected bots/me shape');
    }
  });
});

describe('apiErrorCode', () => {
  it('reads { error: { code } }, else null', () => {
    expect(apiErrorCode({ error: { code: 'VERSION_CONFLICT', message: 'm' }, ticket: {} })).toBe(
      'VERSION_CONFLICT',
    );
    for (const b of [null, {}, { error: 'x' }, { error: { code: 1 } }, fixture('me')]) {
      expect(apiErrorCode(b)).toBeNull();
    }
  });
});
