// One watcher tick, per bot: read the inbox (paging on, decision 19), group the items by ticket,
// read each ticket's thread, then either start a local run (`AUTO_RUN`) or notify the person: one
// notification per ticket with new events, one summary when a tick has more than
// `NOTIFY_MAX_PER_TICK` (decision 6, no ack; each event is notified once). A run's events are acked
// only after it ends (exit, failure, timeout or could not start), never when `stop()` kills it;
// a failed run is reported back (decision 15): `PATCH … NEEDS_HUMAN / RUN_FAILED` when the bot is
// the assignee, else one comment keyed `watch:{eventId}:fail` (in the thread the run was called to).
//
// The events of the workspace (0.2.0):
// - an item on a page that is no ticket has no label that allows a run: the person is notified;
// - `STATUS_CHANGED` means stop: unless the ticket is still open and the bot's own, its run is ended
//   without a failure report, and what came before is no longer work;
// - `TURN_LIMIT` starts a run that may only let the ticket go on, or leave it;
// - `FYI` is news: acked where runs are allowed, otherwise left unread for the bot's own session.

import type { CollabClient } from '../client.js';
import { isEntityId, shownDisplayId } from '../ids.js';
import {
  commentsPath,
  inboxAckPath,
  inboxPath,
  pageCommentsPath,
  threadPath,
  ticketPath,
} from '../routes.js';
import {
  apiErrorCode,
  inboxItems,
  threadView,
  type BotMe,
  type InboxItem,
  type ThreadView,
} from '../shapes.js';
import type { WatchBot, WatchConfig } from './config.js';
import { redacting } from './host.js';
import { childEnv, resolveCommand, type runChild } from './proc.js';
import { buildRunPrompt, TURN_LIMIT, type RunTrigger } from './prompt.js';
import type { NotifiedState } from './state.js';
import { pickWorkDir } from './workdir.js';

/** Inbox pages read per bot per tick (25 items each). */
export const INBOX_MAX_PAGES = 10;
/** `POST …/inbox/ack` takes 1–25 ids. */
const ACK_BATCH = 25;
const AUTO_RUN = 'AUTO_RUN';
const NOTICE = 'STATUS_CHANGED';
const OPEN: readonly string[] = ['OPEN', 'IN_PROGRESS'];
/** Ack attempts on a network error or a 5xx, and the waits between them (as the client's). */
const ACK_ATTEMPTS = 3;
const ACK_RETRY_DELAYS_MS = [500, 1500] as const;
/** More notifications than this in one tick become one summary. */
export const NOTIFY_MAX_PER_TICK = 10;

export type WatcherDeps = {
  clientFor(bot: WatchBot): CollabClient;
  run: typeof runChild;
  notify(title: string, body: string): void;
  state: NotifiedState;
  now(): number;
  /**
   * One line per event; `console.error` when absent. Every bot key and every URL query string is
   * redacted first.
   */
  log?: (line: string) => void;
  /** The base environment for children; `process.env` when absent. */
  env?: NodeJS.ProcessEnv;
  /** Waits between ack retries; a real timer when absent. */
  sleep?: (ms: number) => Promise<void>;
};

export type Watcher = {
  tick(): Promise<void>;
  /** Aborts running children (their events stay un-acked) and waits for them to settle. */
  stop(): Promise<void>;
  /** Resolves when no run is in flight. */
  idle(): Promise<void>;
};

export const notifyText = (displayId: string): string => `#${displayId} 有人 @ 你，需要你手動處理`;

export const PAGE_NOTIFY_TEXT = '有人在頁面上 @ 你，需要你手動處理';

export const FILL_NOTIFY_TEXT = '有人請你的 Bot 填表格裡的欄位，需要你手動處理';
const isFill = (i: InboxItem): boolean => i.reason === 'FILL';

/** How many display ids the summary names. */
const SUMMARY_NAMED = 3;

/** What a page is called in the summary; `null` in `pending`. */
const PAGE = '頁面';

/** `有 N 張單需要你手動處理：A-1、A-2、A-3…` (the ellipsis only when some are left out). */
export const notifySummaryText = (displayIds: string[]): string => {
  const named = displayIds.slice(0, SUMMARY_NAMED).join('、');
  const more = displayIds.length > SUMMARY_NAMED ? '…' : '';
  const unit = displayIds.includes(PAGE) ? '件事' : '張單';
  return `有 ${displayIds.length} ${unit}需要你手動處理：${named}${more}`;
};

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The thread with a display id that is shown only in its expected shape (`?` otherwise). */
const shownThread = (body: unknown): ThreadView => {
  const t = threadView(body);
  return { ...t, displayId: shownDisplayId(t.displayId) };
};

const errText = (r: { status: number; body: unknown }) =>
  `${r.status} ${apiErrorCode(r.body) ?? 'UNKNOWN'}`;

/** A run in flight: whose it is, how to end it, and whether a notice did. */
type Run = {
  bot: WatchBot;
  abort: AbortController;
  noticed: boolean;
  /** What was unread when it began: a notice among it is no news. */
  known: ReadonlySet<string>;
  done: Promise<void>;
};

/** Is the ticket still this bot's to work on? */
const isLive = (t: ThreadView, me: BotMe): boolean =>
  t.assigneeId === me.botId && OPEN.includes(t.status);

export function createWatcher(cfg: WatchConfig, deps: WatcherDeps): Watcher {
  const log = redacting(
    cfg.bots.map((b) => b.key),
    deps.log ?? ((line: string) => console.error(`[collab-watch] ${line}`)),
  );
  const baseEnv = deps.env ?? process.env;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  /** Notifications of the tick in progress; sent together when it ends. */
  let pending: Array<{ displayId: string | null; eventIds: string[]; isFill?: boolean }> = [];
  const running = new Map<string, Run>();
  let stopped = false;
  let ticking = false;

  /**
   * Records `eventIds` as notified. A save that fails (a locked state file) is logged once and
   * never thrown: the events stay remembered in memory, so this watcher does not repeat them;
   * only a restart before the next good save could.
   */
  function remember(eventIds: string[], at: number) {
    let failed: unknown;
    for (const id of eventIds) {
      try {
        deps.state.add(id, at);
      } catch (err) {
        failed ??= err;
      }
    }
    if (failed !== undefined) log(`notified state not saved: ${messageOf(failed)}`);
  }

  async function readInbox(client: CollabClient, cid: string): Promise<InboxItem[]> {
    const items: InboxItem[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < INBOX_MAX_PAGES; page += 1) {
      const r = await client.request('GET', inboxPath(cid, cursor));
      if (!r.ok) throw new Error(`inbox read failed: ${errText(r)}`);
      const p = inboxItems(r.body);
      items.push(...p.items);
      if (p.cursor === undefined) break;
      cursor = p.cursor;
    }
    return items;
  }

  /**
   * Acks in batches. The server's ack is idempotent, so a network error or a 5xx is retried
   * (`ACK_ATTEMPTS` in all): a blip must not make the next tick run the whole ticket again.
   */
  async function ack(client: CollabClient, bot: WatchBot, cid: string, eventIds: string[]) {
    for (let i = 0; i < eventIds.length; i += ACK_BATCH) {
      const batch = eventIds.slice(i, i + ACK_BATCH);
      let r = await client.request('POST', inboxAckPath(cid), { eventIds: batch });
      for (let n = 1; n < ACK_ATTEMPTS && !r.ok && (r.status === 0 || r.status >= 500); n += 1) {
        await sleep(ACK_RETRY_DELAYS_MS[n - 1]!);
        r = await client.request('POST', inboxAckPath(cid), { eventIds: batch });
      }
      if (!r.ok) log(`${bot.name}: ack failed: ${errText(r)}`);
    }
  }

  /** Decision 15: re-read, then PATCH (assignee) or comment (otherwise); one retry on 409. */
  async function reportFailure(
    client: CollabClient,
    bot: WatchBot,
    me: BotMe,
    ticketId: string,
    trigger: RunTrigger & { eventId: string },
    text: string,
  ) {
    const { eventId, threadId } = trigger;
    const failed = { content: text, idempotencyKey: `watch:${eventId}:fail` };
    // Called to a discussion on a part of the ticket: told there, and the ticket goes on.
    if (threadId !== undefined && isEntityId('th', threadId)) {
      const path = pageCommentsPath(ticketId);
      const r = await client.request('POST', path, { threadId, ...failed }, { retrySafe: true });
      log(`${bot.name}: ${r.ok ? 'commented' : `failure report refused: ${errText(r)}`}: ${text}`);
      return;
    }
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const tr = await client.request('GET', threadPath(ticketId));
      if (!tr.ok) {
        log(`${bot.name}: failure report: thread read failed: ${errText(tr)}`);
        return;
      }
      const t = shownThread(tr.body);
      // Only a ticket the bot still holds, and not one already parked or closed, is moved.
      const move = t.assigneeId === me.botId && t.status !== 'NEEDS_HUMAN' && t.status !== 'DONE';
      const r = move
        ? await client.request('PATCH', ticketPath(ticketId), {
            version: t.version,
            status: 'NEEDS_HUMAN',
            needsHumanReason: 'RUN_FAILED',
            note: text,
          })
        : await client.request('POST', commentsPath(ticketId), failed, { retrySafe: true });
      if (r.ok) {
        log(
          `${bot.name}: #${t.displayId}: ${move ? 'moved to NEEDS_HUMAN' : 'commented'}: ${text}`,
        );
        return;
      }
      if (r.status === 409 && attempt === 1) continue;
      if (r.status === 429 && apiErrorCode(r.body) === 'DAILY_LIMIT') {
        log(
          `${bot.name}: #${t.displayId}: failure not reported, daily limit reached (429 DAILY_LIMIT)`,
        );
      } else {
        log(`${bot.name}: #${t.displayId}: failure report refused: ${errText(r)}`);
      }
      return;
    }
  }

  /**
   * `text` goes to collab and is generic (no local path, command or spawn error); `detail` is
   * for the local log only.
   */
  type Failure = { text: string; detail?: string };

  function failureOf(r: Awaited<ReturnType<typeof runChild>>): Failure | null {
    if (r.timedOut) return { text: `超過 ${cfg.timeoutMin} 分鐘，已中止` };
    if (r.error !== undefined) return { text: '無法啟動指令', detail: r.error };
    if (r.exitCode === 0) return null;
    if (r.exitCode === null) return { text: '子程序被中止' };
    return { text: `結束代碼 ${r.exitCode}` };
  }

  async function runOne(
    bot: WatchBot,
    me: BotMe,
    t: ThreadView,
    eventIds: string[],
    trigger: RunTrigger & { eventId: string },
    run: Run,
  ) {
    const policy = t.runPolicy;
    const workDir = pickWorkDir(policy, bot.roots);
    let failure: Failure | null = null;
    if (!policy) {
      failure = { text: '專案沒有設定 RunPolicy，不能在本機執行' };
    } else if (!workDir) {
      failure = { text: 'RunPolicy 的路徑都不在這台機器允許的資料夾（roots）裡' };
    } else {
      let cmd: ReturnType<typeof resolveCommand> | undefined;
      try {
        cmd = resolveCommand(bot.command, process.platform, {
          mustExist: true,
          allowCmdShim: bot.allowCmdShim,
        });
      } catch (err) {
        failure = { text: '指令設定錯誤', detail: messageOf(err) };
      }
      if (cmd) {
        log(`${bot.name}: #${t.displayId}: run started in ${workDir}`);
        const r = await deps.run({
          ...cmd,
          cwd: workDir,
          env: childEnv(baseEnv, bot, cfg, { allowPush: policy.allowPush, workDir }),
          stdin: buildRunPrompt(t, { handle: me.handle, role: me.role }, policy, workDir, trigger),
          timeoutMs: cfg.timeoutMin * 60_000,
          signal: run.abort.signal,
        });
        if (stopped) {
          log(`${bot.name}: #${t.displayId}: stopped; its events stay un-acked`);
          return;
        }
        failure = run.noticed ? null : failureOf(r);
        if (run.noticed)
          log(`${bot.name}: #${t.displayId}: run ended: the ticket is no longer its`);
        else if (failure === null) log(`${bot.name}: #${t.displayId}: run ended: ok`);
      }
    }
    const client = deps.clientFor(bot);
    if (failure !== null) {
      const text = `本機執行失敗：${failure.text}`;
      const detail = failure.detail === undefined ? '' : ` (${failure.detail})`;
      log(`${bot.name}: #${t.displayId}: ${text}${detail}`);
      try {
        // One that only decides whether a stopped ticket goes on leaves it as it was.
        if (trigger.reason !== TURN_LIMIT) {
          await reportFailure(client, bot, me, t.ticketId, trigger, text);
        }
      } catch (err) {
        // Still ack: an unreported failure must not turn into a new run every tick.
        log(`${bot.name}: #${t.displayId}: failure report failed: ${messageOf(err)}`);
      }
    }
    await ack(client, bot, me.companyId, eventIds);
  }

  function start(
    bot: WatchBot,
    me: BotMe,
    t: ThreadView,
    eventIds: string[],
    trigger: RunTrigger & { eventId: string },
    known: ReadonlySet<string>,
  ) {
    const run: Run = {
      bot,
      known,
      abort: new AbortController(),
      noticed: false,
      done: Promise.resolve(),
    };
    // Deferred one microtask, so the entry is in `running` before the run can finish.
    run.done = Promise.resolve()
      .then(() => runOne(bot, me, t, eventIds, trigger, run))
      .catch((err: unknown) => log(`${bot.name}: #${t.displayId}: ${messageOf(err)}`))
      .finally(() => running.delete(t.ticketId));
    running.set(t.ticketId, run);
  }

  /** The run of `ticketId` is going: a notice to its bot may end it. */
  async function heed(
    client: CollabClient,
    me: BotMe,
    ticketId: string,
    run: Run,
    group: InboxItem[],
  ) {
    const notices = group.filter((i) => i.reason === NOTICE && !run.known.has(i.eventId));
    if (notices.length === 0 || run.noticed) return;
    const r = await client.request('GET', threadPath(ticketId));
    // A person who takes it into review does not stop the work on it.
    const now = r.ok ? shownThread(r.body) : null;
    if (now && (isLive(now, me) || (now.assigneeId === me.botId && now.status === 'REVIEW'))) {
      await ack(
        client,
        run.bot,
        me.companyId,
        notices.map((i) => i.eventId),
      );
      return;
    }
    // Gone, closed, stopped or someone else's. When it cannot be read, the next tick asks again.
    if (!r.ok && r.status !== 404 && r.status !== 403) return;
    run.noticed = true;
    run.abort.abort();
  }

  /**
   * The unread items of an `AUTO_RUN` ticket, newest first, by what they ask for: `work` starts a
   * run, `missed` is a question from before the bot was told to stop (for the person), and `over`
   * needs nothing any more.
   */
  function sortOut(group: InboxItem[], live: boolean) {
    const told = live ? -1 : group.findIndex((i) => i.reason === NOTICE);
    const asks = (i: InboxItem) => i.reason !== NOTICE && i.intent !== 'FYI';
    const now = (told === -1 ? group : group.slice(0, told)).filter(asks);
    const before = told === -1 ? [] : group.slice(told).filter(asks);
    const resumes = now[0]?.reason === TURN_LIMIT;
    // A stop that newer work has overtaken is over; work older than the stop waits for its turn.
    const isWork = (i: InboxItem) => (i.reason === TURN_LIMIT) === resumes;
    const work = now.filter(isWork);
    const missed = before.filter((i) => i.reason === 'MENTION');
    const kept = new Set([...work, ...missed, ...(resumes ? now : [])]);
    return { work, missed, over: group.filter((i) => !kept.has(i)) };
  }

  async function handleGroup(
    client: CollabClient,
    bot: WatchBot,
    me: BotMe,
    ticketId: string,
    group: InboxItem[],
  ) {
    const going = running.get(ticketId);
    if (going) {
      if (going.bot === bot) await heed(client, me, ticketId, going, group);
      return;
    }
    const fresh = group.filter((i) => !deps.state.has(i.eventId));
    // Every event here was notified already: no thread read every tick for them.
    if (fresh.length === 0) return;
    const r = await client.request('GET', threadPath(ticketId));
    if (!r.ok) {
      log(`${bot.name}: thread read for an inbox item failed: ${errText(r)}`);
      // A ticket that is gone stays gone: remember its events instead of reading it every tick.
      if (r.status === 404) {
        remember(
          fresh.map((i) => i.eventId),
          deps.now(),
        );
      }
      return;
    }
    const t = shownThread(r.body);
    if (t.ticketId !== ticketId) {
      log(`${bot.name}: thread read for an inbox item answered with another ticket`);
      return;
    }
    if (t.labels.includes(AUTO_RUN)) {
      const { work, missed, over } = sortOut(group, isLive(t, me));
      const untold = missed.filter((i) => !deps.state.has(i.eventId)).map((i) => i.eventId);
      if (untold.length > 0) pending.push({ displayId: t.displayId, eventIds: untold });
      // Until the person was told, the notice stays: without it a mention would look like new work.
      const done = untold.length > 0 ? [] : over.map((i) => i.eventId);
      const [newest] = work;
      if (!newest) {
        await ack(client, bot, me.companyId, done);
      } else if (running.size < cfg.maxParallel && !stopped) {
        const { reason, messageId, threadId, eventId } = newest;
        const trigger = { reason, messageId, eventId, ...(threadId !== undefined && { threadId }) };
        const known = new Set(group.map((i) => i.eventId));
        start(bot, me, t, [...work.map((i) => i.eventId), ...done], trigger, known);
      }
      return;
    }
    notifyOf(t.displayId, fresh);
  }

  /** Tells the person of `fresh`; news alone is only remembered. */
  function notifyOf(displayId: string | null, fresh: InboxItem[]) {
    const eventIds = fresh.map((i) => i.eventId);
    if (fresh.some((i) => i.reason !== NOTICE && i.intent !== 'FYI')) {
      pending.push({ displayId, eventIds, isFill: fresh.every(isFill) });
    } else {
      remember(eventIds, deps.now());
    }
  }

  /**
   * One toast per ticket or page, or one summary naming the first tickets when the tick found more than
   * `NOTIFY_MAX_PER_TICK` (every one is logged). Events are recorded as notified only after their
   * toast went out, so a failed toast is tried again on the next tick.
   */
  function flushNotifications() {
    const due = pending;
    pending = [];
    const send = (body: string, eventIds: string[]) => {
      try {
        deps.notify('collab', body);
      } catch (err) {
        log(`notification failed: ${messageOf(err)}`);
        return;
      }
      remember(eventIds, deps.now());
    };
    if (due.length > NOTIFY_MAX_PER_TICK) {
      const ids = due.map((d) => d.displayId ?? PAGE);
      log(`${ids.length} tickets or pages need a human: ${ids.join(', ')}`);
      send(
        notifySummaryText(ids),
        due.flatMap((d) => d.eventIds),
      );
    } else {
      for (const d of due) {
        const ofPage = d.isFill ? FILL_NOTIFY_TEXT : PAGE_NOTIFY_TEXT;
        send(d.displayId === null ? ofPage : notifyText(d.displayId), d.eventIds);
      }
    }
  }

  async function tickBot(bot: WatchBot) {
    // A new client every tick: `me()` (project membership) is cached per client.
    const client = deps.clientFor(bot);
    const me = await client.me();
    const groups = new Map<string, InboxItem[]>();
    for (const item of await readInbox(client, me.companyId)) {
      const key = item.ticketId ?? item.pageId ?? item.eventId;
      const g = groups.get(key);
      if (g) g.push(item);
      else groups.set(key, [item]);
    }
    for (const [key, group] of groups) {
      if (stopped) return;
      try {
        if (group[0]!.ticketId !== null) {
          await handleGroup(client, bot, me, key, group);
          continue;
        }
        const fresh = group.filter((i) => !deps.state.has(i.eventId));
        if (fresh.length > 0) notifyOf(null, fresh);
      } catch (err) {
        log(`${bot.name}: ${messageOf(err)}`);
      }
    }
  }

  async function idle() {
    while (running.size > 0) {
      await Promise.allSettled([...running.values()].map((r) => r.done));
    }
  }

  return {
    async tick() {
      if (stopped || ticking) return;
      ticking = true;
      try {
        for (const bot of cfg.bots) {
          if (stopped) return;
          try {
            await tickBot(bot);
          } catch (err) {
            log(`${bot.name}: ${messageOf(err)}`);
          }
        }
      } finally {
        try {
          flushNotifications();
        } catch (err) {
          log(`notifications: ${messageOf(err)}`);
        } finally {
          ticking = false;
        }
      }
    },
    async stop() {
      stopped = true;
      for (const run of running.values()) run.abort.abort();
      await idle();
    },
    idle,
  };
}
