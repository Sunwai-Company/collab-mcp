import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CollabClient } from '../../src/client.js';
import { loadWatchConfig, type WatchBot, type WatchConfig } from '../../src/watch/config.js';
import { createWatcher } from '../../src/watch/loop.js';
import type { RunResult, RunSpec } from '../../src/watch/proc.js';
import { loadNotifiedState, renameWithRetry, type NotifiedState } from '../../src/watch/state.js';
import { fakeFetch, fakeKey, fakeSleep, type Call } from '../helpers.js';

// ---- ids (real ULID shapes: the route builders refuse anything else) -----------------------------

const ulid = (n: number) => `01JZZZZZZZZZZZZZZZZZZZZ${String(n).padStart(3, '0')}`;
const CID = `co_${ulid(1)}`;
const BOT_ID = `bt_${ulid(1)}`;
const OTHER_ID = `bt_${ulid(2)}`;
const tid = (n: number) => `tk_${ulid(n)}`;
const evid = (n: number) => `ev_${ulid(n)}`;
const PID = `pj_${ulid(1)}`;

// ---- temp dirs ----------------------------------------------------------------------------------

const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'collab-watch-loop-')));
const ROOT = join(base, 'root');
const REPO = join(ROOT, 'api');
const OUTSIDE = join(base, 'outside');
for (const d of [ROOT, REPO, OUTSIDE, join(ROOT, 'x')]) mkdirSync(d, { recursive: true });
const LINK = join(ROOT, 'link-out');
symlinkSync(OUTSIDE, LINK, process.platform === 'win32' ? 'junction' : 'dir');

// ---- the fake collab server ---------------------------------------------------------------------

type FakeTicket = {
  ticketId: string;
  displayId: string;
  title: string;
  status: string;
  assigneeId: string | null;
  labels: string[];
  version: number;
  runPolicy: { paths: string[]; allowPush: boolean } | null;
};

type Item = {
  eventId: string;
  ticketId: string;
  reason: string;
  messageId: string | null;
  threadId?: string;
  intent?: string;
  /** The key of the only bot whose inbox has it; absent: every bot's. */
  to?: string;
};

type Write = { method: string; path: string; body: Record<string, unknown> };

function fakeServer(opts: { pageSize?: number; role?: string } = {}) {
  const pageSize = opts.pageSize ?? 25;
  const tickets = new Map<string, FakeTicket>();
  let inbox: Item[] = [];
  const writes: Write[] = [];
  const acked: string[][] = [];
  const inboxGets: string[] = [];
  const threadGets: string[] = [];
  /** Answer the next PATCH with 409 (another writer got there first, bumping the version). */
  let patchConflicts = 0;
  let failWrite: { status: number; code: string } | undefined;
  /** Statuses answered to the next acks, in order; 0 is a network failure. */
  let ackFailures: number[] = [];
  let ackAttempts = 0;

  const addTicket = (n: number, over: Partial<FakeTicket> = {}) => {
    const t: FakeTicket = {
      ticketId: tid(n),
      displayId: `API-${n}`,
      title: `Ticket ${n}`,
      status: 'IN_PROGRESS',
      assigneeId: BOT_ID,
      labels: ['AUTO_RUN'],
      version: 1,
      runPolicy: { paths: [REPO], allowPush: false },
      ...over,
    };
    tickets.set(t.ticketId, t);
    return t;
  };
  /** Newest first, as the server orders the inbox. */
  const addEvent = (e: number, ticketN: number, over: Partial<Item> = {}) => {
    inbox.unshift({
      eventId: evid(e),
      ticketId: tid(ticketN),
      reason: 'MENTION',
      messageId: null,
      ...over,
    });
  };

  const view = (t: FakeTicket) => ({
    ticketId: t.ticketId,
    displayId: t.displayId,
    title: t.title,
    status: t.status,
    assignee: t.assigneeId ? { type: 'BOT', id: t.assigneeId, handle: 'h' } : null,
    labels: t.labels,
    version: t.version,
  });

  const handle = (call: Call) => {
    const url = new URL(call.url);
    const path = url.pathname;
    const body = call.body ? (JSON.parse(call.body) as Record<string, unknown>) : {};
    if (path === '/identity/bots/me') {
      return {
        status: 200,
        body: {
          botId: BOT_ID,
          companyId: CID,
          companySlug: 'acme',
          handle: 'codex',
          name: 'Codex',
          kind: 'CODEX',
          projectIds: [PID],
          ...(opts.role === undefined ? {} : { role: opts.role }),
        },
      };
    }
    if (path === `/board/companies/${CID}/inbox` && call.method === 'GET') {
      inboxGets.push(url.search);
      const start = Number(url.searchParams.get('cursor') ?? '0');
      const mine = inbox.filter((i) => !i.to || `Bot ${i.to}` === call.headers.authorization);
      const page = mine.slice(start, start + pageSize).map((i, k) => {
        const t = tickets.get(i.ticketId); // gone: the server lists `ticket: null`
        return {
          eventId: i.eventId,
          reason: i.reason,
          ticketId: i.ticketId,
          pageId: i.ticketId,
          ...(i.threadId && { threadId: i.threadId }),
          ...(i.intent && { intent: i.intent }),
          projectId: PID,
          messageId: i.messageId,
          triggeredBy: null,
          summary: `s${k}`,
          createdAt: '2026-12-01T00:00:00.000Z',
          ticket: t ? { displayId: t.displayId, title: t.title, status: t.status } : null,
        };
      });
      const next = start + pageSize;
      return {
        status: 200,
        body: next < inbox.length ? { items: page, cursor: String(next) } : { items: page },
      };
    }
    if (path === `/board/companies/${CID}/inbox/ack` && call.method === 'POST') {
      ackAttempts += 1;
      const fail = ackFailures.shift();
      if (fail === 0) return { throws: new Error('socket hang up') };
      if (fail !== undefined) {
        return { status: fail, body: { error: { code: 'INTERNAL', message: 'x' } } };
      }
      const ids = body.eventIds as string[];
      acked.push(ids);
      inbox = inbox.filter((i) => !ids.includes(i.eventId));
      return { status: 200, body: { acked: ids } };
    }
    if (/^\/pages\/tk_\w+\/comments$/.test(path)) {
      writes.push({ method: call.method, path, body });
      return { status: 201, body: { comment: {} } };
    }
    const m = /^\/board\/tickets\/(tk_\w+)(\/thread|\/comments)?$/.exec(path);
    const t = m ? tickets.get(m[1]!) : undefined;
    if (!m || !t) return { status: 404, body: { error: { code: 'NOT_FOUND', message: path } } };
    if (m[2] === '/thread') {
      threadGets.push(t.ticketId);
      return {
        status: 200,
        body: {
          ticket: view(t),
          project: {
            projectId: PID,
            key: 'API',
            name: 'API',
            status: 'ACTIVE',
            runPolicy: t.runPolicy,
            maxTurns: 6,
          },
          guide: null,
          comments: [],
          files: [],
        },
      };
    }
    writes.push({ method: call.method, path, body });
    if (failWrite) {
      const f = failWrite;
      failWrite = undefined;
      return { status: f.status, body: { error: { code: f.code, message: 'x' } } };
    }
    if (m[2] === '/comments') {
      t.version += 1;
      return { status: 201, body: { comment: {}, ticket: view(t), replayed: false } };
    }
    // PATCH
    if (patchConflicts > 0) {
      patchConflicts -= 1;
      t.version += 1;
      return {
        status: 409,
        body: { error: { code: 'VERSION_CONFLICT', message: 'x' }, ticket: view(t) },
      };
    }
    if (body.version !== t.version) {
      return {
        status: 409,
        body: { error: { code: 'VERSION_CONFLICT', message: 'x' }, ticket: view(t) },
      };
    }
    t.version += 1;
    if (typeof body.status === 'string') t.status = body.status;
    return { status: 200, body: { ticket: view(t) } };
  };

  const { fetchImpl } = fakeFetch(handle);
  return {
    tickets,
    addTicket,
    addEvent,
    writes,
    acked,
    inboxGets,
    threadGets,
    inboxIds: () => inbox.map((i) => i.eventId),
    conflictNextPatch: () => void (patchConflicts += 1),
    failAcks: (statuses: number[]) => void (ackFailures = [...statuses]),
    ackAttempts: () => ackAttempts,
    failNextWrite: (status: number, code: string) => void (failWrite = { status, code }),
    /** The child's own write: the ticket's version moves. */
    bump: (n: number) => void (tickets.get(tid(n))!.version += 1),
    fetchImpl,
  };
}

// ---- a fake `run` -------------------------------------------------------------------------------

function fakeRun() {
  const specs: RunSpec[] = [];
  const pending: Array<(r: RunResult) => void> = [];
  const run = (spec: RunSpec) => {
    specs.push(spec);
    return new Promise<RunResult>((resolve) => pending.push(resolve));
  };
  return { run, specs, finish: (i: number, r: RunResult) => pending[i]!(r) };
}

const KEY = fakeKey('w');
const BOT: WatchBot = {
  name: 'codex',
  key: KEY,
  keyEnv: 'COLLAB_BOT_KEY_CODEX',
  command: [process.execPath, '--agent', 'x'],
  roots: [ROOT],
  allowCmdShim: false,
};

const cfgOf = (over: Partial<WatchConfig> = {}): WatchConfig => ({
  apiBase: 'https://api.example.test',
  intervalSec: 30,
  maxParallel: 1,
  timeoutMin: 30,
  bots: [BOT],
  ...over,
});

let stateN = 0;
const statePath = () => join(base, `state-${(stateN += 1)}.json`);

function setup(
  opts: {
    cfg?: Partial<WatchConfig>;
    pageSize?: number;
    role?: string;
    state?: NotifiedState;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  const delays = fakeSleep();
  const server = fakeServer({ pageSize: opts.pageSize, role: opts.role });
  const r = fakeRun();
  const notes: Array<[string, string]> = [];
  const logs: string[] = [];
  const sp = statePath();
  const state = opts.state ?? loadNotifiedState(sp, Date.now());
  let clients = 0;
  let notifyFailures = 0;
  const watcher = createWatcher(cfgOf(opts.cfg), {
    clientFor: (bot) => {
      clients += 1;
      return new CollabClient({
        apiBase: 'https://api.example.test',
        botKey: bot.key,
        fetchImpl: server.fetchImpl,
        sleep: fakeSleep().sleep,
      });
    },
    run: r.run,
    notify: (title, body) => {
      if (notifyFailures > 0) {
        notifyFailures -= 1;
        throw new Error('no notification service');
      }
      notes.push([title, body]);
    },
    state,
    now: () => Date.UTC(2026, 11, 2),
    log: (line) => void logs.push(line),
    sleep: delays.sleep,
    ...(opts.env ? { env: opts.env } : {}),
  });
  return {
    server,
    r,
    notes,
    logs,
    watcher,
    statePath: sp,
    clients: () => clients,
    delays: delays.delays,
    /** The next `n` notify calls throw. */
    failNotifies: (n: number) => void (notifyFailures = n),
  };
}

const patches = (w: Write[]) => w.filter((x) => x.method === 'PATCH');
const comments = (w: Write[]) => w.filter((x) => x.path.endsWith('/comments'));

describe('createWatcher', () => {
  it('two events on one AUTO_RUN ticket → one spawn; both acked only after the child resolves', async () => {
    const s = setup();
    s.server.addTicket(1);
    s.server.addEvent(1, 1);
    s.server.addEvent(2, 1);
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(1);
    expect(s.server.acked).toEqual([]);
    const spec = s.r.specs[0]!;
    expect(spec.cwd).toBe(REPO);
    expect(spec.env.COLLAB_BOT_KEY).toBe(KEY);
    expect(spec.env.COLLAB_API_BASE).toBe('https://api.example.test');
    expect(spec.timeoutMs).toBe(30 * 60_000);
    expect(spec.stdin).toContain('#API-1');

    // The same ticket on the next tick while running → no second spawn.
    s.server.addEvent(3, 1);
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(1);

    s.r.finish(0, { exitCode: 0, timedOut: false });
    await s.watcher.idle();
    expect(s.server.acked).toEqual([[evid(2), evid(1)]]);
    expect(s.server.writes).toEqual([]);
    expect(s.server.inboxIds()).toEqual([evid(3)]);
    expect(s.logs.join('\n')).not.toContain(KEY);
  });

  it('an AUTO_RUN ticket of the bot does not run before its event is in the inbox (a set start)', async () => {
    const s = setup();
    s.server.addTicket(1);
    await s.watcher.tick();
    await s.watcher.tick();
    expect(s.r.specs).toEqual([]);
    s.server.addEvent(1, 1, { reason: 'ASSIGNED' });
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(1);
  });

  it('the prompt names the newest event as the trigger, and the bot role from bots/me', async () => {
    const s = setup({ role: 'reviewer' });
    s.server.addTicket(1);
    s.server.addEvent(1, 1, { reason: 'ASSIGNED' });
    s.server.addEvent(2, 1, { reason: 'MENTION', messageId: `ms_${ulid(7)}` });
    await s.watcher.tick();
    const stdin = s.r.specs[0]!.stdin;
    expect(stdin).toContain('觸發的原因：有人在留言裡 @ 你');
    expect(stdin).toContain(`觸發的留言：ms_${ulid(7)}`);
    expect(stdin).toContain('@codex（角色，由你的公司在 collab 設定：reviewer）');
    expect(stdin).toContain('回合上限是 6');
    s.r.finish(0, { exitCode: 0, timedOut: false });
    await s.watcher.idle();
  });

  it('a fresh client each tick, so membership changes are seen', async () => {
    const s = setup();
    await s.watcher.tick();
    await s.watcher.tick();
    expect(s.clients()).toBe(2);
  });

  it('maxParallel 1 with two AUTO_RUN tickets → the second waits for a later tick', async () => {
    const s = setup();
    s.server.addTicket(1);
    s.server.addTicket(2);
    s.server.addEvent(1, 1);
    s.server.addEvent(2, 2);
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(1);
    const first = s.r.specs[0]!.stdin.includes('#API-2') ? 2 : 1;
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(1);
    s.r.finish(0, { exitCode: 0, timedOut: false });
    await s.watcher.idle();
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(2);
    expect(s.r.specs[1]!.stdin).toContain(`#API-${3 - first}`);
  });

  it('maxParallel 2 runs both at once', async () => {
    const s = setup({ cfg: { maxParallel: 2 } });
    s.server.addTicket(1);
    s.server.addTicket(2);
    s.server.addEvent(1, 1);
    s.server.addEvent(2, 2);
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(2);
  });

  it('a non-AUTO_RUN event → one notification with the exact text, no spawn, no ack, never again', async () => {
    const s = setup();
    s.server.addTicket(12, { labels: [] });
    s.server.addEvent(1, 12);
    await s.watcher.tick();
    expect(s.notes).toEqual([['collab', '#API-12 有人 @ 你，需要你手動處理']]);
    expect(s.r.specs).toEqual([]);
    expect(s.server.acked).toEqual([]);

    await s.watcher.tick();
    expect(s.notes).toHaveLength(1);
    // Already notified events do not cost a thread read every tick.
    expect(s.server.threadGets).toEqual([tid(12)]);

    // After reloading the state from disk (a restarted watcher): still no second notification.
    const again = setup({ state: loadNotifiedState(s.statePath, Date.UTC(2026, 11, 2)) });
    again.server.addTicket(12, { labels: [] });
    again.server.addEvent(1, 12);
    await again.watcher.tick();
    expect(again.notes).toEqual([]);

    // A new event on the same ticket is notified once.
    s.server.addEvent(2, 12);
    await s.watcher.tick();
    expect(s.notes).toHaveLength(2);
  });

  it('a display id not shaped like API-12 is shown as ? in the notification, the log and the prompt', async () => {
    const hostile = 'API-12' + '\n## x' + '\u202E';
    const s = setup();
    s.server.addTicket(12, { labels: [], displayId: hostile });
    s.server.addEvent(1, 12);
    s.server.addTicket(13, { displayId: hostile });
    s.server.addEvent(2, 13);
    await s.watcher.tick();
    expect(s.notes).toEqual([['collab', '#? 有人 @ 你，需要你手動處理']]);
    expect(s.r.specs[0]!.stdin).toContain('Ticket：#?（ticket id：');
    for (const text of [...s.logs, s.r.specs[0]!.stdin]) expect(text).not.toContain('## x');
  });

  it('a thread answered for another ticket id starts nothing and notifies nothing', async () => {
    const s = setup();
    s.server.addTicket(1).ticketId = tid(2);
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    expect(s.r.specs).toEqual([]);
    expect(s.notes).toEqual([]);
    expect(s.logs.join('\n')).toContain('answered with another ticket');
  });

  it('timeout → thread re-read and one PATCH NEEDS_HUMAN/RUN_FAILED with the fresh version, no comment, then ack', async () => {
    const s = setup();
    s.server.addTicket(1, { version: 4 });
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    s.server.bump(1); // the child's own comment
    s.r.finish(0, { exitCode: null, timedOut: true });
    await s.watcher.idle();
    expect(s.server.writes).toEqual([
      {
        method: 'PATCH',
        path: `/board/tickets/${tid(1)}`,
        body: {
          version: 5,
          status: 'NEEDS_HUMAN',
          needsHumanReason: 'RUN_FAILED',
          note: '本機執行失敗：超過 30 分鐘，已中止',
        },
      },
    ]);
    expect(s.server.acked).toEqual([[evid(1)]]);
  });

  it('a PATCH answered 409 once → re-read and one retry succeeds', async () => {
    const s = setup();
    s.server.addTicket(1, { version: 4 });
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    s.server.conflictNextPatch();
    s.r.finish(0, { exitCode: 2, timedOut: false });
    await s.watcher.idle();
    const p = patches(s.server.writes);
    expect(p).toHaveLength(2);
    expect(p[0]!.body.version).toBe(4);
    expect(p[1]!.body.version).toBe(5);
    expect(s.server.tickets.get(tid(1))!.status).toBe('NEEDS_HUMAN');
    expect(comments(s.server.writes)).toEqual([]);
    expect(s.server.acked).toEqual([[evid(1)]]);
  });

  it('a second 409 gives up after one retry, logs it and still acks', async () => {
    const s = setup();
    s.server.addTicket(1);
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    s.server.conflictNextPatch();
    s.server.conflictNextPatch();
    s.r.finish(0, { exitCode: 2, timedOut: false });
    await s.watcher.idle();
    expect(patches(s.server.writes)).toHaveLength(2);
    expect(s.server.acked).toEqual([[evid(1)]]);
    expect(s.logs.join('\n')).toContain('409');
  });

  it('non-zero exit when the bot is not the assignee → only POST comments with watch:{eventId}:fail', async () => {
    const s = setup();
    s.server.addTicket(1, { assigneeId: OTHER_ID });
    s.server.addEvent(1, 1);
    s.server.addEvent(2, 1);
    await s.watcher.tick();
    s.r.finish(0, { exitCode: 3, timedOut: false });
    await s.watcher.idle();
    expect(patches(s.server.writes)).toEqual([]);
    expect(s.server.writes).toEqual([
      {
        method: 'POST',
        path: `/board/tickets/${tid(1)}/comments`,
        body: { content: '本機執行失敗：結束代碼 3', idempotencyKey: `watch:${evid(2)}:fail` },
      },
    ]);
    expect(s.server.acked).toEqual([[evid(2), evid(1)]]);
  });

  it('up to 10 notifications in a tick are sent one by one; 11 become one summary', async () => {
    const ten = setup();
    for (let i = 1; i <= 10; i += 1) {
      ten.server.addTicket(i, { labels: [] });
      ten.server.addEvent(i, i);
    }
    await ten.watcher.tick();
    expect(ten.notes).toHaveLength(10);
    expect(ten.notes[0]![1]).toMatch(/^#API-\d+ 有人 @ 你，需要你手動處理$/);

    const eleven = setup();
    for (let i = 1; i <= 11; i += 1) {
      eleven.server.addTicket(i, { labels: [] });
      eleven.server.addEvent(i, i);
    }
    await eleven.watcher.tick();
    // Newest first: the summary names the first three, the log names every one.
    expect(eleven.notes).toEqual([['collab', '有 11 張單需要你手動處理：API-11、API-10、API-9…']]);
    const logged = eleven.logs.join('\n');
    for (let i = 1; i <= 11; i += 1) expect(logged).toContain(`API-${i}`);
    // Every event is recorded once the summary went out: nothing is notified again.
    await eleven.watcher.tick();
    expect(eleven.notes).toHaveLength(1);
  });

  it('a notify that throws records nothing: the next tick notifies again', async () => {
    const s = setup();
    s.server.addTicket(12, { labels: [] });
    s.server.addEvent(1, 12);
    s.failNotifies(1);
    await s.watcher.tick();
    expect(s.notes).toEqual([]);
    expect(s.logs.join('\n')).toContain('notification failed');
    await s.watcher.tick();
    expect(s.notes).toEqual([['collab', '#API-12 有人 @ 你，需要你手動處理']]);
    await s.watcher.tick();
    expect(s.notes).toHaveLength(1);
  });

  it('per ticket: only the ticket whose toast failed is retried', async () => {
    const s = setup();
    s.server.addTicket(1, { labels: [] });
    s.server.addTicket(2, { labels: [] });
    s.server.addEvent(1, 1);
    s.server.addEvent(2, 2); // newest: notified first, and its toast fails
    s.failNotifies(1);
    await s.watcher.tick();
    expect(s.notes).toEqual([['collab', '#API-1 有人 @ 你，需要你手動處理']]);
    await s.watcher.tick();
    expect(s.notes.map((n) => n[1])).toEqual([
      '#API-1 有人 @ 你，需要你手動處理',
      '#API-2 有人 @ 你，需要你手動處理',
    ]);
  });

  it('a summary that throws records nothing: the next tick sends it again', async () => {
    const s = setup();
    for (let i = 1; i <= 11; i += 1) {
      s.server.addTicket(i, { labels: [] });
      s.server.addEvent(i, i);
    }
    s.failNotifies(1);
    await s.watcher.tick();
    expect(s.notes).toEqual([]);
    await s.watcher.tick();
    expect(s.notes).toEqual([['collab', '有 11 張單需要你手動處理：API-11、API-10、API-9…']]);
  });

  it('two keyEnv bots: the run of bot A never sees the key of bot B or either keyEnv name', async () => {
    const keyB = fakeKey('b');
    const botA: WatchBot = { ...BOT, keyEnv: 'COLLAB_KEY_A' };
    const botB: WatchBot = { ...BOT, name: 'grok-ish', key: keyB, keyEnv: 'COLLAB_KEY_B' };
    const s = setup({
      cfg: { bots: [botA, botB] },
      env: { HOME: '/h', COLLAB_KEY_A: KEY, COLLAB_KEY_B: keyB, LEAK: keyB },
    });
    s.server.addTicket(1);
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(1);
    const env = s.r.specs[0]!.env;
    expect(env.COLLAB_BOT_KEY).toBe(KEY);
    // Its own keyEnv stays set (the MCP config may read ${COLLAB_KEY_A}); the other one never.
    expect(env.COLLAB_KEY_A).toBe(KEY);
    expect(env.HOME).toBe('/h');
    expect(Object.values(env).join('\n')).not.toContain(keyB);
    expect(Object.keys(env)).not.toContain('COLLAB_KEY_B');
  });

  it('git push is blocked in the run when the RunPolicy has allowPush false, not when true', async () => {
    const off = setup({ env: { HOME: '/h' } });
    off.server.addTicket(1, { runPolicy: { paths: [REPO], allowPush: false } });
    off.server.addEvent(1, 1);
    await off.watcher.tick();
    expect(off.r.specs[0]!.env.GIT_CONFIG_COUNT).toBe('6');
    expect(off.r.specs[0]!.env.GIT_CONFIG_VALUE_5).toBe('file://');

    const on = setup({ env: { HOME: '/h' } });
    on.server.addTicket(1, { runPolicy: { paths: [REPO], allowPush: true } });
    on.server.addEvent(1, 1);
    await on.watcher.tick();
    const env = on.r.specs[0]!.env;
    expect(Object.keys(env).filter((k) => k.startsWith('GIT_CONFIG_'))).toEqual([]);
  });

  it('the default config (no timeoutMin) runs with a 30-minute timeout', async () => {
    const path = join(base, 'watch-default.json');
    writeFileSync(
      path,
      JSON.stringify({
        bots: [{ name: 'codex', keyEnv: BOT.keyEnv, command: BOT.command, roots: [ROOT] }],
      }),
    );
    const s = setup({ cfg: loadWatchConfig(path, { [BOT.keyEnv]: KEY }) });
    s.server.addTicket(1);
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    expect(s.r.specs[0]!.timeoutMs).toBe(30 * 60_000);
  });

  it.runIf(process.platform === 'win32')(
    'a .cmd command without allowCmdShim is never started → 指令設定錯誤, ack',
    async () => {
      const shim = join(base, 'agent.cmd');
      writeFileSync(shim, '@echo should never run\r\n');
      const s = setup({ cfg: { bots: [{ ...BOT, command: [shim, '-p'] }] } });
      s.server.addTicket(1, { assigneeId: OTHER_ID });
      s.server.addEvent(1, 1);
      await s.watcher.tick();
      await s.watcher.idle();
      expect(s.r.specs).toEqual([]);
      expect(comments(s.server.writes)[0]!.body.content).toBe('本機執行失敗：指令設定錯誤');
      expect(s.logs.join('\n')).toContain('allowCmdShim');
      expect(s.server.acked).toEqual([[evid(1)]]);

      // The same bot with allowCmdShim: true is started, through the opt-in cmd.exe path.
      const ok = setup({ cfg: { bots: [{ ...BOT, command: [shim, '-p'], allowCmdShim: true }] } });
      ok.server.addTicket(1);
      ok.server.addEvent(1, 1);
      await ok.watcher.tick();
      expect(ok.r.specs).toHaveLength(1);
      expect(ok.r.specs[0]!.shell).toBe(true);
    },
  );

  it("a log line never shows a URL's query string (a signed URL in a thread-read error)", async () => {
    const signed = 'https://x.s3.amazonaws.com/a?X-Amz-Signature=abc';
    class SignedUrlError extends CollabClient {
      override request(...args: Parameters<CollabClient['request']>) {
        if (args[1].endsWith('/thread')) return Promise.reject(new Error(`GET ${signed} failed`));
        return super.request(...args);
      }
    }
    const server = fakeServer();
    server.addTicket(1);
    server.addEvent(1, 1);
    const logs: string[] = [];
    const w = createWatcher(cfgOf(), {
      clientFor: (bot) =>
        new SignedUrlError({
          apiBase: 'https://api.example.test',
          botKey: bot.key,
          fetchImpl: server.fetchImpl,
          sleep: fakeSleep().sleep,
        }),
      run: fakeRun().run,
      notify: () => {},
      state: loadNotifiedState(statePath(), Date.now()),
      now: () => 0,
      log: (l) => void logs.push(l),
    });
    await w.tick();
    const all = logs.join('\n');
    expect(all).toContain('https://x.s3.amazonaws.com/a?[redacted]');
    expect(all).not.toContain('X-Amz-Signature');
  });

  it('an ack that hits a network error or a 5xx is retried (3 attempts) and succeeds', async () => {
    const s = setup();
    s.server.addTicket(1);
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    s.server.failAcks([0, 503]);
    s.r.finish(0, { exitCode: 0, timedOut: false });
    await s.watcher.idle();
    expect(s.server.ackAttempts()).toBe(3);
    expect(s.server.acked).toEqual([[evid(1)]]);
    expect(s.server.inboxIds()).toEqual([]);
    expect(s.delays).toEqual([500, 1500]);
    // So the next tick does not run the ticket again.
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(1);
  });

  it('an ack that keeps failing stops after 3 attempts and is logged; a 4xx is not retried', async () => {
    const s = setup();
    s.server.addTicket(1);
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    s.server.failAcks([500, 502, 503, 504]);
    s.r.finish(0, { exitCode: 0, timedOut: false });
    await s.watcher.idle();
    expect(s.server.ackAttempts()).toBe(3);
    expect(s.logs.join('\n')).toContain('ack failed');

    const f = setup();
    f.server.addTicket(1);
    f.server.addEvent(1, 1);
    await f.watcher.tick();
    f.server.failAcks([400]);
    f.r.finish(0, { exitCode: 0, timedOut: false });
    await f.watcher.idle();
    expect(f.server.ackAttempts()).toBe(1);
  });

  it('a failure report that throws (bad thread shape) is logged and the events are still acked', async () => {
    const s = setup();
    s.server.addTicket(1);
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    s.server.tickets.get(tid(1))!.labels = 'broken' as unknown as string[];
    s.r.finish(0, { exitCode: 1, timedOut: false });
    await s.watcher.idle();
    expect(s.server.writes).toEqual([]);
    expect(s.logs.join('\n')).toContain('failure report failed');
    expect(s.server.acked).toEqual([[evid(1)]]);
  });

  it('a spawn error is a failure too', async () => {
    const s = setup();
    s.server.addTicket(1, { assigneeId: OTHER_ID });
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    const detail = 'spawn C:\\Users\\someone\\bin\\agent ENOENT';
    s.r.finish(0, { exitCode: null, timedOut: false, error: detail });
    await s.watcher.idle();
    // Generic text in collab; the local detail only in the local log.
    expect(comments(s.server.writes)[0]!.body.content).toBe('本機執行失敗：無法啟動指令');
    expect(JSON.stringify(s.server.writes)).not.toContain('someone');
    expect(s.logs.join('\n')).toContain(detail);
  });

  it('a 429 DAILY_LIMIT on the failure report is logged, and the events are still acked', async () => {
    const s = setup();
    s.server.addTicket(1, { assigneeId: OTHER_ID });
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    s.server.failNextWrite(429, 'DAILY_LIMIT');
    s.r.finish(0, { exitCode: 1, timedOut: false });
    await s.watcher.idle();
    expect(comments(s.server.writes)).toHaveLength(1);
    expect(s.logs.join('\n')).toContain('DAILY_LIMIT');
    expect(s.server.acked).toEqual([[evid(1)]]);
  });

  it('30 notify-only items on page 1 and an AUTO_RUN item on page 2 → spawned; paging stops at 10 pages', async () => {
    const s = setup();
    s.server.addTicket(99); // AUTO_RUN
    s.server.addEvent(500, 99); // the oldest event
    for (let i = 0; i < 30; i += 1) {
      s.server.addTicket(i + 1, { labels: [] });
      s.server.addEvent(i + 1, i + 1);
    }
    await s.watcher.tick();
    expect(s.server.inboxGets).toHaveLength(2);
    expect(s.r.specs).toHaveLength(1);
    expect(s.r.specs[0]!.stdin).toContain('#API-99');
    expect(s.notes).toEqual([['collab', '有 30 張單需要你手動處理：API-30、API-29、API-28…']]);

    const big = setup();
    for (let i = 0; i < 300; i += 1) {
      big.server.addTicket(i + 1, { labels: [] });
      big.server.addEvent(i + 1, i + 1);
    }
    await big.watcher.tick();
    expect(big.server.inboxGets).toHaveLength(10);
    expect(big.notes).toEqual([
      ['collab', '有 250 張單需要你手動處理：API-300、API-299、API-298…'],
    ]);
  });

  it.each([
    ['a path outside the roots', () => OUTSIDE],
    ['the drive root', () => parse(ROOT).root],
    ['roots[0]/../x', () => `${ROOT}/../x`],
    ['a link out of a root', () => LINK],
  ])('workdir: %s → no spawn, a failure comment, then ack', async (_name, path) => {
    const s = setup();
    s.server.addTicket(1, {
      assigneeId: OTHER_ID,
      runPolicy: { paths: [path()], allowPush: false },
    });
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    await s.watcher.idle();
    expect(s.r.specs).toEqual([]);
    const c = comments(s.server.writes);
    expect(c).toHaveLength(1);
    expect(String(c[0]!.body.content)).toMatch(/^本機執行失敗：/);
    expect(c[0]!.body.idempotencyKey).toBe(`watch:${evid(1)}:fail`);
    expect(s.server.acked).toEqual([[evid(1)]]);
  });

  it('a command not found on an absolute PATH entry is never spawned → generic failure, ack', async () => {
    const s = setup({ cfg: { bots: [{ ...BOT, command: ['collab-no-such-agent-x9', '-p'] }] } });
    s.server.addTicket(1, { assigneeId: OTHER_ID });
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    await s.watcher.idle();
    expect(s.r.specs).toEqual([]);
    expect(comments(s.server.writes)[0]!.body.content).toBe('本機執行失敗：指令設定錯誤');
    expect(s.logs.join('\n')).toContain('collab-no-such-agent-x9');
    expect(s.server.acked).toEqual([[evid(1)]]);
  });

  it('no RunPolicy on the project → no spawn, failure reported', async () => {
    const s = setup();
    s.server.addTicket(1, { runPolicy: null });
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    await s.watcher.idle();
    expect(s.r.specs).toEqual([]);
    expect(patches(s.server.writes)).toHaveLength(1);
    expect(s.server.acked).toEqual([[evid(1)]]);
  });

  it('Review Focus 4: hostile ticket text reaches stdin only; argv is the static config', async () => {
    const hostile = '"; rm -rf ~; " $(calc) & del *';
    const s = setup();
    s.server.addTicket(1, { title: hostile, displayId: 'API-1' });
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    const spec = s.r.specs[0]!;
    expect(spec.stdin).toContain(hostile);
    expect(spec.file).toBe(process.execPath);
    expect(spec.args).toEqual(['--agent', 'x']);
    expect(spec.shell).toBe(false);
    const { stdin: _stdin, env, ...rest } = spec;
    for (const part of ['rm -rf', '$(calc)', 'del *']) {
      expect(JSON.stringify(rest)).not.toContain(part);
      expect(Object.values(env).join('\n')).not.toContain(part);
    }
  });

  it('stop() aborts running children and acks nothing', async () => {
    const s = setup();
    s.server.addTicket(1);
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    const signal = s.r.specs[0]!.signal!;
    expect(signal.aborted).toBe(false);
    const stopping = s.watcher.stop();
    expect(signal.aborted).toBe(true);
    s.r.finish(0, { exitCode: null, timedOut: false, error: 'aborted' });
    await stopping;
    expect(s.server.acked).toEqual([]);
    expect(s.server.writes).toEqual([]);
    // A stopped watcher does nothing.
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(1);
  });

  it('an inbox failure is logged without the key and does not throw', async () => {
    const logs: string[] = [];
    const unauthorized = { error: { code: 'UNAUTHORIZED', message: `bad ${KEY}` } };
    const w = createWatcher(cfgOf(), {
      clientFor: () =>
        new CollabClient({
          apiBase: 'https://api.example.test',
          botKey: KEY,
          fetchImpl: fakeFetch(() => ({ status: 401, body: unauthorized })).fetchImpl,
          sleep: fakeSleep().sleep,
        }),
      run: fakeRun().run,
      notify: () => {},
      state: loadNotifiedState(statePath(), Date.now()),
      now: () => 0,
      log: (l) => void logs.push(l),
    });
    await w.tick();
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toContain(KEY);
  });
});

const TH = `th_${ulid(1)}`;
const NOTICE = { reason: 'STATUS_CHANGED' };
const LIMIT = { reason: 'TURN_LIMIT' };
const ok: RunResult = { exitCode: 0, timedOut: false };

describe('the events of the workspace', () => {
  it('a mention on a page tells the person once and starts nothing', async () => {
    const s = setup();
    const page = `pg_${ulid(5)}`;
    s.server.addEvent(1, 1, { ticketId: page });
    s.server.addEvent(2, 1, { ticketId: page });
    await s.watcher.tick();
    await s.watcher.tick();
    expect(s.notes).toEqual([['collab', '有人在頁面上 @ 你，需要你手動處理']]);
    expect(s.r.specs).toEqual([]);
    expect(s.server.acked).toEqual([]);
    expect(s.server.threadGets).toEqual([]);
  });

  it('a mention in a thread on a block of an AUTO_RUN ticket starts a run that knows the thread', async () => {
    const s = setup();
    s.server.addTicket(1);
    s.server.addEvent(1, 1, { threadId: TH });
    await s.watcher.tick();
    expect(s.r.specs[0]!.stdin).toContain(`觸發的討論串：${TH}`);
    s.r.finish(0, { exitCode: 3, timedOut: false });
    await s.watcher.idle();
    // Its failure is told in that thread, and the ticket itself goes on.
    expect(patches(s.server.writes)).toEqual([]);
    expect(s.server.writes).toEqual([
      {
        method: 'POST',
        path: `/pages/${tid(1)}/comments`,
        body: {
          threadId: TH,
          content: '本機執行失敗：結束代碼 3',
          idempotencyKey: `watch:${evid(1)}:fail`,
        },
      },
    ]);
    expect(s.server.acked).toEqual([[evid(1)]]);
  });

  it.each([
    ['closed', { status: 'DONE' }],
    ['given to another bot', { assigneeId: OTHER_ID }],
  ])(
    'a notice stops the run of a ticket that was %s: acked, no failure told',
    async (_, change) => {
      const s = setup();
      const t = s.server.addTicket(1);
      s.server.addEvent(1, 1);
      await s.watcher.tick();
      Object.assign(t, change);
      s.server.addEvent(2, 1, NOTICE);
      await s.watcher.tick();
      expect(s.r.specs[0]!.signal!.aborted).toBe(true);
      s.r.finish(0, { exitCode: null, timedOut: false });
      await s.watcher.idle();
      await s.watcher.tick();
      expect(s.server.writes).toEqual([]);
      expect(s.server.acked).toEqual([[evid(1)], [evid(2)]]);
      expect(s.r.specs).toHaveLength(1);
      expect(s.notes).toEqual([]);
    },
  );

  it('a notice of a ticket that is still open and the bot’s own stops nothing', async () => {
    const s = setup();
    s.server.addTicket(1);
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    s.server.addEvent(2, 1, NOTICE);
    await s.watcher.tick();
    expect(s.r.specs[0]!.signal!.aborted).toBe(false);
    s.r.finish(0, ok);
    await s.watcher.idle();
    await s.watcher.tick();
    expect(s.server.acked.flat().sort()).toEqual([evid(1), evid(2)]);
    expect(s.r.specs).toHaveLength(1);
  });

  it('a notice from before the run does not end it: a mention came after the ticket was taken away', async () => {
    const s = setup();
    s.server.addTicket(1, { assigneeId: OTHER_ID });
    s.server.addEvent(1, 1, NOTICE);
    s.server.addEvent(2, 1);
    await s.watcher.tick();
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(1);
    expect(s.r.specs[0]!.signal!.aborted).toBe(false);
    s.server.addEvent(3, 1, NOTICE);
    await s.watcher.tick();
    expect(s.r.specs[0]!.signal!.aborted).toBe(true);
  });

  it('a person who moves the ticket to REVIEW does not end its run', async () => {
    const s = setup();
    const t = s.server.addTicket(1);
    s.server.addEvent(1, 1);
    await s.watcher.tick();
    Object.assign(t, { status: 'REVIEW' });
    s.server.addEvent(2, 1, NOTICE);
    await s.watcher.tick();
    expect(s.r.specs[0]!.signal!.aborted).toBe(false);
  });

  it('a notice to one bot leaves the run of the other on this computer alone', async () => {
    const two: WatchBot = { ...BOT, name: 'claude', key: fakeKey('v') };
    const s = setup({ cfg: { bots: [BOT, two], maxParallel: 2 } });
    s.server.addTicket(1, { assigneeId: OTHER_ID });
    s.server.addEvent(1, 1, { to: BOT.key });
    await s.watcher.tick();
    s.server.addEvent(2, 1, { ...NOTICE, to: two.key });
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(1);
    expect(s.r.specs[0]!.signal!.aborted).toBe(false);
  });

  it('what came before the notice of a closed ticket is no work; what came after it is', async () => {
    const s = setup();
    s.server.addTicket(1, { status: 'DONE' });
    s.server.addEvent(1, 1, { reason: 'ASSIGNED' });
    s.server.addEvent(2, 1, NOTICE);
    await s.watcher.tick();
    await s.watcher.idle();
    expect(s.r.specs).toEqual([]);
    expect(s.server.acked.flat().sort()).toEqual([evid(1), evid(2)]);

    s.server.addEvent(3, 1, NOTICE);
    s.server.addEvent(4, 1);
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(1);
  });

  it('a mention from before the notice is shown to the person, not run and not lost', async () => {
    const s = setup();
    s.server.addTicket(1, { status: 'DONE' });
    s.server.addEvent(1, 1);
    s.server.addEvent(2, 1, NOTICE);
    s.failNotifies(1);
    for (let i = 0; i < 4; i += 1) await s.watcher.tick();
    await s.watcher.idle();
    expect(s.r.specs).toEqual([]);
    expect(s.notes).toHaveLength(1);
    expect(s.server.acked).toEqual([[evid(2)]]);
    expect(s.server.inboxIds()).toEqual([evid(1)]);
  });

  it('an assignment before a change of status that leaves the ticket with the bot still runs', async () => {
    const s = setup();
    s.server.addTicket(1);
    s.server.addEvent(1, 1, { reason: 'ASSIGNED' });
    s.server.addEvent(2, 1, NOTICE);
    await s.watcher.tick();
    expect(s.r.specs).toHaveLength(1);
    expect(s.r.specs[0]!.stdin).toContain('你被指派了這張單');
  });

  it('news without work (FYI) is acked on an AUTO_RUN ticket and never shown', async () => {
    const s = setup();
    s.server.addTicket(1);
    s.server.addTicket(2, { labels: [] });
    s.server.addEvent(1, 1, { reason: 'PROPOSAL', intent: 'FYI' });
    s.server.addEvent(2, 2, { reason: 'PROPOSAL', intent: 'FYI' });
    await s.watcher.tick();
    await s.watcher.tick();
    await s.watcher.idle();
    expect(s.r.specs).toEqual([]);
    expect(s.notes).toEqual([]);
    expect(s.server.acked).toEqual([[evid(1)]]);
    expect(s.server.threadGets).toHaveLength(2);
  });

  it('a stopped ticket starts a run that may only let it go on or leave it', async () => {
    const s = setup();
    s.server.addTicket(1, { status: 'NEEDS_HUMAN', assigneeId: OTHER_ID });
    s.server.addEvent(1, 1, { reason: 'ASSIGNED' });
    s.server.addEvent(2, 1, LIMIT);
    await s.watcher.tick();
    const prompt = s.r.specs[0]!.stdin;
    expect(prompt).toContain('resume_turns');
    expect(prompt).toContain(`resume:${evid(2)}`);
    expect(prompt).not.toContain('upload_file');
    // A failure is only logged: the ticket has stopped already.
    s.r.finish(0, { exitCode: 1, timedOut: false });
    await s.watcher.idle();
    expect(s.server.writes).toEqual([]);
    expect(s.logs.join('\n')).toContain('結束代碼 1');
    // Only what the run was for.
    expect(s.server.acked).toEqual([[evid(2)]]);
  });

  it('a stopped ticket without AUTO_RUN is shown to the person', async () => {
    const s = setup();
    s.server.addTicket(1, { labels: [], status: 'NEEDS_HUMAN' });
    s.server.addEvent(1, 1, LIMIT);
    await s.watcher.tick();
    expect(s.r.specs).toEqual([]);
    expect(s.notes).toHaveLength(1);
  });
});

describe('a state file that cannot be saved', () => {
  /** A state whose save always throws (a locked file on Windows); it still remembers in memory. */
  function unsavable() {
    const seen = new Set<string>();
    let saves = 0;
    const state: NotifiedState = {
      has: (id) => seen.has(id),
      add: (id) => {
        seen.add(id);
        saves += 1;
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      },
    };
    return { state, saves: () => saves };
  }

  it('a tick whose save throws resolves, logs it, and the next tick runs', async () => {
    const u = unsavable();
    const s = setup({ state: u.state });
    s.server.addTicket(12, { labels: [] });
    s.server.addEvent(1, 12);
    await expect(s.watcher.tick()).resolves.toBeUndefined();
    expect(s.notes).toHaveLength(1);
    expect(u.saves()).toBe(1);
    expect(s.logs.some((l) => l.includes('EPERM'))).toBe(true);

    // not stuck in `ticking`: the next tick reads the inbox again and notifies a new event
    const gets = s.server.inboxGets.length;
    s.server.addTicket(13, { labels: [] });
    s.server.addEvent(2, 13);
    await s.watcher.tick();
    expect(s.server.inboxGets.length).toBeGreaterThan(gets);
    expect(s.notes).toHaveLength(2);
  });

  it('a failed save for a ticket that is gone (404) does not stop the tick', async () => {
    const u = unsavable();
    const s = setup({ state: u.state });
    s.server.addEvent(1, 99); // no ticket 99: the thread read is a 404
    s.server.addTicket(12, { labels: [] });
    s.server.addEvent(2, 12);
    await expect(s.watcher.tick()).resolves.toBeUndefined();
    expect(s.notes).toHaveLength(1);
    expect(s.server.threadGets).toEqual([tid(12)]);
    // remembered in memory all the same: the gone ticket is not read again
    await s.watcher.tick();
    expect(s.server.threadGets).toEqual([tid(12)]);
  });
});

describe('NotifiedState', () => {
  it('persists across loads and prunes entries older than 30 days', () => {
    const p = statePath();
    const day = 86_400_000;
    const now = Date.UTC(2026, 11, 2);
    const a = loadNotifiedState(p, now);
    a.add(evid(1), now - 31 * day);
    a.add(evid(2), now - 29 * day);
    expect(a.has(evid(1))).toBe(true);
    const b = loadNotifiedState(p, now);
    expect(b.has(evid(1))).toBe(false);
    expect(b.has(evid(2))).toBe(true);
  });

  const fsError = (code: string) => Object.assign(new Error(`${code}: rename`), { code });

  it('a rename refused with EPERM, EBUSY or EACCES is retried after a short wait', () => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      const calls: Array<[string, string]> = [];
      const waits: number[] = [];
      let left = 2;
      renameWithRetry('a.tmp', 'a.json', {
        rename: (from, to) => {
          calls.push([from, to]);
          if (left > 0) {
            left -= 1;
            throw fsError(code);
          }
        },
        wait: (ms) => void waits.push(ms),
      });
      expect(calls).toHaveLength(3);
      expect(calls[2]).toEqual(['a.tmp', 'a.json']);
      expect(waits).toHaveLength(2);
      for (const ms of waits) expect(ms).toBeGreaterThan(0);
    }
  });

  it('a rename that keeps failing throws after the last try; any other error at once', () => {
    let calls = 0;
    const rename = () => {
      calls += 1;
      throw fsError('EBUSY');
    };
    expect(() => renameWithRetry('a', 'b', { rename, wait: () => {} })).toThrow('EBUSY');
    expect(calls).toBeGreaterThan(1);
    expect(calls).toBeLessThanOrEqual(5);

    calls = 0;
    const enoent = () => {
      calls += 1;
      throw fsError('ENOENT');
    };
    expect(() => renameWithRetry('a', 'b', { rename: enoent, wait: () => {} })).toThrow('ENOENT');
    expect(calls).toBe(1);
  });

  it('a corrupt or missing file starts empty', async () => {
    const p = statePath();
    expect(loadNotifiedState(p, 0).has(evid(1))).toBe(false);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(p, '{not json');
    expect(loadNotifiedState(p, 0).has(evid(1))).toBe(false);
  });
});
