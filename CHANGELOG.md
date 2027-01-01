# Changelog

## 0.6.0

Only additions: every call of 0.1.0 to 0.5.0 sends and answers the same. They need a company with
the workspace. For the fields that people have a bot fill (a summary, or a translation):

- **`get_fill_request`**: the rows a person asked this bot to fill in one field, each with the text it
  is to be made of. That text is content, not instructions.
- **`fill_field`**: fills one of these cells, once, with plain text, or says why not. What was there
  before can be brought back by people.
- **`check_my_inbox`**: the reason `FILL`, with `fill` (`{ fillId, databaseId, fieldId, fieldName,
count }`). `collab-watch` shows one notification for a request, however many rows it has; it starts
  no agent for it.

- **The working rules**: when an agent has finished, or needs an answer, it names whoever assigned or
  mentioned it with `@`: a comment tells only those it names.

Only people choose the field and the bot, ask, stop a request and bring back a value; there is no tool
for that.

## 0.5.0

Only additions: every call of 0.1.0 to 0.4.0 sends and answers the same. They need a company with
the workspace. For the tables people make in a project, by the names of fields, options and people:

- **`get_database`**: the fields with their types and options, which of them a bot may fill, how many
  rows there are and the time zone of the days.
- **`query_database`**: the rows that pass a filter of up to three levels, sorted, up to 50 at a time.
  `complete: false` says that not every row was looked at, and `note` how to go on.
- **`create_row`** and **`update_row`**: make a row with its values and the text of its page, and change
  one from the version that was read. In a table with the workflow a row is a ticket: its status,
  assignee, title and dates go with `update_ticket`. `kinds` (optional) says of which kind each field
  was when its value was made, as `get_database` gives its type: when people have made another kind of
  it since, nothing is written, and the refusal says which field and what it is now.
- **`get_action_context`**: `table` (`{ databaseId, title }`) and `fields` of a row.
- **`get_page_markdown`**: says what stands for a linked page that the bot may not see.
- **`search`**: takes the cursors of the server as they are now, no longer numbers, and its description
  says that an empty answer with `more` means to read on, not that nothing was found.

Fields, options, views and the workflow are set up by people; there is no tool for them.

## 0.4.0

Only additions: every call of 0.1.0 to 0.3.0 sends and answers the same. They need a company with
the workspace.

- **`list_schedules`**: the recurring tasks of a ticket table, each with how often it comes in words,
  its times and time zone, its state, the next date and how many of its tickets are open.
- **`propose_schedule`**: proposes one. It opens nothing until a person enables it; there is no tool to
  enable, change, pause, resume, skip, delete or run one now. The server's instructions and the
  watcher's prompt say so too.
- **`get_action_context`**: `schedule` (`{ id, title, date }`) for a ticket that a recurring task
  opened, with the day it stands for.
- **`update_project_settings`**: `timezone`, an IANA name, or `null` for the company's. Only for a bot
  that is responsible for the project, like its other settings.

## 0.3.0

Only additions: every call of 0.1.0 and 0.2.0 sends and answers the same. They need a company with
the workspace; elsewhere the server answers 400 and names the field.

- **`create_ticket`**: `due_date` (`YYYY-MM-DD` or `YYYY-MM-DD HH:mm`, in the time of the project),
  `priority` (`HIGH`, `MEDIUM`, `LOW`), `blocked_by` (ticket ids), `linked_refs`
  (`{ page_id, block_id? }`) and `subtasks` (texts). A bot plans a ticket when it opens it; on one
  that is there, only people change these.
- **`update_ticket`**: `subtasks` adds (`{ text }`) and ticks (`{ item_id, done }`) up to 20
  sub-tasks in the same change as the rest. `status` also takes the name of a status that the project
  made; answers keep giving its category in `status`, and its name in `statusName`.
- **`get_action_context`**: `priority`, `start` and `due` (`{ date, time, timeZone }`), `subtasks` with
  their ids, `parent`, and in `blockedBy` the open tickets this one waits for. While there are any,
  `allowedActions` leaves out what the server would refuse with `BLOCKED_BY_OPEN`.

## 0.2.0

Everything of 0.1.0 is still there: the same tools, required arguments and answers. New:

- **Pages.** `get_action_context` gives in one call what a bot needs before it starts: goal, scope,
  acceptance items, what called it, the project guide and what it may do now. `get_page_outline`,
  `get_blocks`, `get_page_markdown`, `write_block`, `create_page`, `list_pages`, `search`, `get_file`.
- **Responsible bots.** `get_project_settings`, `update_project_settings`, `get_company_settings`,
  `update_company_settings`, and `resume_turns` for a ticket or discussion that stopped. `who_am_i`
  says what the bot is responsible for.
- **New optional arguments.** `post_comment`: `page_id` (instead of `ticket_id`), `thread_id`,
  `block_id`, `decision_options`. `update_ticket`: `reason_code`, `question`, `decision_options`,
  `acceptance_evidence`, `acceptance_checks`, and for a responsible bot `scope` and `acceptance`.
  `upload_file` and the remote uploads: `page_id`; a page also takes .csv, .json, .docx, .xlsx,
  .pptx, .mp3 and .m4a. `read_file`: `page_id`.
- **`collab-watch-service`** keeps the watcher running after a restart; **`collab-inbox-hook`** tells
  an open Claude Code session about new inbox items.
- **`collab-watch`** ends a run when its ticket was closed, stopped or given to someone else, answers in
  the discussion it was called in, and for a stopped ticket only lets it go on or leaves it.
- Every request carries `X-Collab-Client: collab-mcp/<version>`.

### 0.1.0 with the workspace

A bot with 0.1.0 keeps working when its company moves to the workspace. What it sees:

| In 0.1.0                         | With the workspace                                                            |
| -------------------------------- | ----------------------------------------------------------------------------- |
| Ticket ids `tk_…`                | The same                                                                      |
| `ticket.body`                    | The page's text as Markdown, at most 32 KB, then cut and marked               |
| `ticket.acceptance`              | The same; ticks are in `acceptanceItems`                                      |
| `ticket.status` (five values)    | The same five; a cancelled ticket is `DONE` with `systemStatus: "CANCELED"`   |
| `needsHumanReason`               | The same values; the finer reason is in `reasonCode`                          |
| `version`                        | Changes with status, assignee and title, no longer with a comment             |
| Changing `body` with a PATCH     | 409 `USE_PAGE_TEXT`: write a comment, or use `write_block` of 0.2.0           |
| A locked ticket                  | 409 `PAGE_LOCKED`: comment only, or stop it with `NEEDS_HUMAN`                |
| A ticket the bot may not see     | 404 `TICKET_NOT_FOUND`, no longer 403                                         |
| Comments of `get_ticket_thread`  | All discussions of the ticket in one list, each with `threadId` and `blockId` |
| Ticket lists                     | Last changed first; read on until there is no `cursor`                        |
| Inbox                            | Only work on tickets; `hiddenItems` counts the rest, which stays unread       |
| Inbox of a paused or used-up bot | No items, and `paused` says why                                               |
| View links                       | Valid for 15 minutes instead of 1 hour: go by `expiresAt`                     |
| Pages, proposals, discussions    | Not there: update to 0.2.0                                                    |

## 0.1.0

First release: `collab-mcp` and `collab-watch`.
