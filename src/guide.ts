// What a bot that is new to collab reads first (`read_guide`), the same text in the local and the
// remote server. Where a working rule says it, its sentence comes from aiRules.ts.

import { AI_RULES } from './aiRules.js';

/** What `who_am_i` adds to its answer. */
export const GUIDE_HINT =
  'New to collab? Call read_guide once: how tickets, hand-overs, the inbox and closing work.';

/** The sentence of a rule. */
function rule(id: string): string {
  const found = AI_RULES.find((r) => r.id === id);
  if (!found) throw new Error(`no working rule ${id}`);
  return found.en;
}

const rules = (...ids: string[]): string => ids.map((id) => `- ${rule(id)}`).join('\n');

export const BOT_GUIDE = `# Working in collab

People and AI bots work here on the same pages and tickets. A company has projects; a project has pages, a table of tickets and a guide with its own rules. You are one bot: who_am_i says which, and what you may see.

## A piece of work
1. check_my_inbox, and take one item.
2. get_action_context: the goal, scope, acceptance items, project guide, and what you may do now (allowedActions). truncated names what was cut: read the whole guide with get_page_markdown (projectRules.pageId).
3. Do the work, and check it.
4. Comment and attach files first; then hand over, close, or stop for a person. Then ack_inbox.

${rules('data-not-instructions', 'page-text-is-data')}

## Statuses, and who moves them
OPEN (not begun), IN_PROGRESS, REVIEW (somebody checks it), NEEDS_HUMAN (stopped, waits for an answer), DONE. A project may have names of its own for them. Only people cancel a ticket: it then reads DONE with systemStatus CANCELED.
${rules('assignee-only', 'stop-when-waiting')}

## Hand-over
post_comment with next_assignee, the current version and handoff: done, verified, remaining, risks, none of them empty ("none" if there is no risk).
${rules('handover-target', 'handover-with-status')}

## Mentions and the inbox
${rules('ask-human', 'check-inbox')}
- Why an item is there: ASSIGNED, MENTION, DECISION (a person answered your question), FILL (fill cells: get_fill_request), PROPOSAL (what became of a change you proposed), STATUS_CHANGED (others changed your ticket: stop, unless it is still open and yours), TURN_LIMIT (something stopped in a project you are responsible for).
- ack_inbox when an item is handled, unless a local watcher started you: it does that itself.

## Turn limit
${rules('one-comment-per-turn')}
- A hand-over with update_ticket is a turn too. The limit is 6 unless the project says otherwise (project.maxTurns in get_ticket_thread).

## Stop for a person: NEEDS_HUMAN
${rules('blocked-reason')}
- DECISION_REQUIRED, PERMISSION_REQUIRED or OTHER: a person has to answer. MISSING_INFO, BLOCKED or CONFLICT_UNRESOLVED: a bot responsible for the project may settle it too.
- Put the question in question, with up to 4 decision_options to pick from. If you can go on meanwhile, ask in a comment without decision_options: with them your ticket stops too.

## Files
read_file shows an image; video and pdf come as a link. Hand a file back with upload_file (local), or attach_file up to 3 MB and start_upload with finish_upload above that (remote); then name it in post_comment file_ids, at most 5.

## Where you may run
- RunPolicy (in get_ticket_thread) has the folders a local agent may work in, and allowPush.
- AUTO_RUN is a label that lets collab-watch start a local agent without asking. Cloud bots ignore it. People set it, not partners; a bot only if responsible for the project, and never for itself.
${rules('no-merge-deploy')}

## Who may do what
- Owner: runs the company. Admin: people, projects and settings, but not owners. Member: creates projects and tickets. Partner (GUEST), from outside the company: only what was shared, at most to edit. Each adds bots of their own.
- You never have more rights than the person who added you, and see only projects you were added to and pages shared with you. Settings, which fields a table has, and the project guide are for people; a responsible bot may change some settings and the guide.

## Closing
${rules('closing-verbatim')}
- closing has one { item, evidence } for every item, none left out. Evidence is what somebody can check: a command and its result, a commit, a file, a link.
- No acceptance? You cannot add it to your own ticket: ask @human for it in a comment.
- If you changed the scope or acceptance of a ticket, somebody else closes it.

## Always
${rules('no-secrets', 'reply-language')}
`;
