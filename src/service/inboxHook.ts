// What a Claude Code hook says about the bot's unread inbox. It names tickets only by display id, reason
// and time, and a page only as one: nothing a person wrote reaches the session through a hook. A session is told of an item
// once (again at a session start), so a stop is never held twice for the same item.

import { shownDisplayId } from '../ids.js';
import type { InboxItem } from '../shapes.js';

export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];
export type HookInput = { event: HookEvent; stopHookActive: boolean };
export type Unread = { handle: string; items: InboxItem[]; more: boolean };

const NAMED = 10;

const line = (i: InboxItem): string => {
  const reason = /^[A-Z_]{1,40}$/.test(i.reason) ? i.reason : '?';
  const at = Number.isNaN(Date.parse(i.createdAt)) ? '?' : new Date(i.createdAt).toISOString();
  const where = i.ticketId === null ? '頁面' : shownDisplayId(i.ticket?.displayId ?? '');
  return `- ${where}（${reason}，${at}）`;
};

function text(u: Unread, items: InboxItem[], fresh: boolean): string {
  const rest = items.length - NAMED;
  return [
    `@${u.handle} 的 collab 收件匣有 ${items.length}${u.more ? '+' : ''} 則${fresh ? '新的' : ''}未讀：`,
    ...items.slice(0, NAMED).map(line),
    ...(rest > 0 ? [`另外 ${rest} 則。`] : []),
    '用 check_my_inbox 讀內容。先回覆指派你或 @ 你的人；處理完的用 ack_inbox 標成已讀。',
  ].join('\n');
}

/** The hook's JSON answer (`null`: say nothing) and the event ids this session now knows. */
export function hookOutput(
  input: HookInput,
  unread: Unread,
  seen: ReadonlySet<string>,
): { output: object | null; seen: string[] } {
  const all = unread.items.map((i) => i.eventId);
  const start = input.event === 'SessionStart';
  const items = start ? unread.items : unread.items.filter((i) => !seen.has(i.eventId));
  if (items.length === 0) return { output: null, seen: all };
  if (input.event === 'Stop') {
    // Not told: the next prompt names them.
    if (input.stopHookActive) return { output: null, seen: all.filter((id) => seen.has(id)) };
    return { output: { decision: 'block', reason: text(unread, items, true) }, seen: all };
  }
  return {
    output: {
      hookSpecificOutput: {
        hookEventName: input.event,
        additionalContext: text(unread, items, !start),
      },
    },
    seen: all,
  };
}
