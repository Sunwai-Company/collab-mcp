import { describe, expect, it } from 'vitest';
import * as routes from '../src/routes.js';

const id = (p: string, c = 'A') => `${p}_01J${c.repeat(23)}`;
const CID = id('co');
const PID = id('pj');
const TID = id('tk');
const FID = id('fl');

describe('routes', () => {
  it('pins the bot routes', () => {
    expect(routes.ME_PATH).toBe('/identity/bots/me');
    expect(routes.MY_WEBHOOK_PATH).toBe('/identity/bots/me/webhook');
    expect(routes.HEARTBEAT_PATH).toBe('/identity/bots/me/heartbeat');
  });

  it('builds every Phase ② path', () => {
    expect(routes.projectsPath(CID)).toBe(`/board/companies/${CID}/projects`);
    expect(routes.ticketsPath(CID, PID)).toBe(`/board/companies/${CID}/projects/${PID}/tickets`);
    expect(routes.ticketPath(TID)).toBe(`/board/tickets/${TID}`);
    expect(routes.threadPath(TID)).toBe(`/board/tickets/${TID}/thread`);
    expect(routes.commentsPath(TID)).toBe(`/board/tickets/${TID}/comments`);
    expect(routes.inboxPath(CID)).toBe(`/board/companies/${CID}/inbox`);
    expect(routes.inboxAckPath(CID)).toBe(`/board/companies/${CID}/inbox/ack`);
    expect(routes.participantsPath(CID, PID)).toBe(
      `/board/companies/${CID}/projects/${PID}/participants`,
    );
    expect(routes.docsPath(CID, PID)).toBe(`/board/companies/${CID}/projects/${PID}/docs`);
    expect(routes.ticketFileContentPath(TID, FID)).toBe(
      `/board/tickets/${TID}/files/${FID}/content`,
    );
    expect(routes.docContentPath(CID, PID, FID)).toBe(
      `/board/companies/${CID}/projects/${PID}/docs/${FID}/content`,
    );
    expect(routes.ticketFilesPath(TID)).toBe(`/board/tickets/${TID}/files`);
    expect(routes.confirmPath(TID, FID)).toBe(`/board/tickets/${TID}/files/${FID}/confirm`);
  });

  it('builds the two file metadata paths and refuses a bad id', () => {
    expect(routes.ticketFilePath(TID, FID)).toBe(`/board/tickets/${TID}/files/${FID}`);
    expect(routes.docPath(CID, PID, FID)).toBe(
      `/board/companies/${CID}/projects/${PID}/docs/${FID}`,
    );
    expect(() => routes.ticketFilePath(TID, 'fl_../x')).toThrow('invalid file id');
    expect(() => routes.ticketFilePath('tk_1', FID)).toThrow('invalid ticket id');
    expect(() => routes.docPath(CID, PID, `${FID}?a=1`)).toThrow('invalid file id');
    expect(() => routes.docPath(CID, 'pj_1', FID)).toThrow('invalid project id');
  });

  it('threadPath builds ?cursor=&order=&filesCursor= with encoded values', () => {
    const cursor = 'eyJQSyI6IlRJQ0tFVCMxIn0=+/&?#';
    const filesCursor = 'a b&c=d';
    expect(routes.threadPath(TID, { cursor, order: 'desc', filesCursor })).toBe(
      `/board/tickets/${TID}/thread?cursor=${encodeURIComponent(cursor)}&order=desc` +
        `&filesCursor=${encodeURIComponent(filesCursor)}`,
    );
    expect(routes.threadPath(TID, { cursor, order: 'desc', filesCursor })).toContain(
      'cursor=eyJQSyI6IlRJQ0tFVCMxIn0%3D%2B%2F%26%3F%23&',
    );
  });

  it('threadPath omits absent (and empty) query values', () => {
    expect(routes.threadPath(TID, {})).toBe(`/board/tickets/${TID}/thread`);
    expect(routes.threadPath(TID, { order: 'asc' })).toBe(`/board/tickets/${TID}/thread?order=asc`);
    expect(routes.threadPath(TID, { filesCursor: 'f' })).toBe(
      `/board/tickets/${TID}/thread?filesCursor=f`,
    );
    expect(routes.threadPath(TID, { cursor: '', filesCursor: undefined })).toBe(
      `/board/tickets/${TID}/thread`,
    );
  });

  it('threadPath rejects an order other than asc / desc', () => {
    expect(() => routes.threadPath(TID, { order: 'sideways' as never })).toThrow(
      'order must be asc or desc',
    );
  });

  it('ticketsPath and inboxPath encode their query values', () => {
    expect(routes.ticketsPath(CID, PID, 'IN_PROGRESS')).toBe(
      `/board/companies/${CID}/projects/${PID}/tickets?status=IN_PROGRESS`,
    );
    expect(routes.ticketsPath(CID, PID, 'a&b=c')).toBe(
      `/board/companies/${CID}/projects/${PID}/tickets?status=a%26b%3Dc`,
    );
    expect(routes.inboxPath(CID, 'x+y/z=')).toBe(
      `/board/companies/${CID}/inbox?cursor=x%2By%2Fz%3D`,
    );
    expect(routes.inboxPath(CID, '')).toBe(`/board/companies/${CID}/inbox`);
  });

  it('inboxPath takes since, encoded, before cursor', () => {
    const since = '2026-12-02T08:00:00.000Z';
    expect(routes.inboxPath(CID, undefined, since)).toBe(
      `/board/companies/${CID}/inbox?since=2026-12-02T08%3A00%3A00.000Z`,
    );
    expect(routes.inboxPath(CID, 'n2', since)).toBe(
      `/board/companies/${CID}/inbox?since=2026-12-02T08%3A00%3A00.000Z&cursor=n2`,
    );
  });

  it('projectsPath, ticketsPath and docsPath take an encoded cursor; tickets also status and limit', () => {
    const cursor = 'eyJ9+/=&';
    const enc = encodeURIComponent(cursor);
    expect(routes.projectsPath(CID, cursor)).toBe(`/board/companies/${CID}/projects?cursor=${enc}`);
    expect(routes.projectsPath(CID, '')).toBe(`/board/companies/${CID}/projects`);
    expect(routes.docsPath(CID, PID, cursor)).toBe(
      `/board/companies/${CID}/projects/${PID}/docs?cursor=${enc}`,
    );
    expect(routes.docsPath(CID, PID, undefined)).toBe(
      `/board/companies/${CID}/projects/${PID}/docs`,
    );
    const tickets = `/board/companies/${CID}/projects/${PID}/tickets`;
    expect(routes.ticketsPath(CID, PID, 'OPEN', { limit: 20, cursor })).toBe(
      `${tickets}?status=OPEN&limit=20&cursor=${enc}`,
    );
    expect(routes.ticketsPath(CID, PID, undefined, { cursor })).toBe(`${tickets}?cursor=${enc}`);
    expect(routes.ticketsPath(CID, PID, undefined, { limit: 100 })).toBe(`${tickets}?limit=100`);
    expect(routes.ticketsPath(CID, PID, undefined, {})).toBe(tickets);
  });

  it('ticketsPath rejects a limit outside 1-100 or not an integer', () => {
    for (const limit of [0, 101, 1.5, -1, Number.NaN]) {
      expect(() => routes.ticketsPath(CID, PID, undefined, { limit }), String(limit)).toThrow(
        'limit must be an integer from 1 to 100',
      );
    }
  });

  it('an invalid id throws and names the id kind, not the value', () => {
    const cases: Array<[() => string, string]> = [
      [() => routes.threadPath('tk_..'), 'invalid ticket id'],
      [() => routes.ticketPath('../companies/x'), 'invalid ticket id'],
      [() => routes.commentsPath(PID), 'invalid ticket id'],
      [() => routes.projectsPath('co_1'), 'invalid company id'],
      [() => routes.ticketsPath(CID, TID), 'invalid project id'],
      [() => routes.docContentPath(CID, PID, '../../x'), 'invalid file id'],
      [() => routes.confirmPath(TID, TID), 'invalid file id'],
      [() => routes.inboxPath(`${CID}/../x`), 'invalid company id'],
    ];
    for (const [build, message] of cases) {
      expect(build).toThrow(message);
      try {
        build();
      } catch (e) {
        expect((e as Error).message).not.toContain('..');
      }
    }
  });
});
