# A decision inbox for walks

## Victoria

Use the [Victoria instructions](victoria.md) in a pinned local MPX chat or a Dot with
its own connection to the computer. Open [Voice](https://learn.chatgpt.com/docs/features/voice)
in that chat. Keep Alfred's personal assistant and work accounts separate.

Run from the permanent MPX checkout before walking and on resume. The first call
returns a short index. The second loads questions for one session.

```bash
node src/voice-inbox.ts mpx videoLab alfred-control-center
node src/voice-inbox.ts --session "$session_id" mpx videoLab alfred-control-center
```

The command reads open questions for personal accounts in the named checkouts and
their registered Git worktrees. It skips parked items, to-dos, replies and unmapped
accounts. It makes no model calls or writes. Report partial coverage if Orca is offline
or a detail read fails. Never interpret a failed refresh as an empty queue.

Keep a short checkpoint in the same chat with the current session, question IDs and
revisions, draft answers, parked and visual items, and delivery status. On resume,
check for replies before repeating anything. Continue at the first unanswered question
and add new blockers. Check the original chat before switching between Dot and Codex
when the checkpoint is unavailable. Neither client can assume it has the other's drafts.

## Collect and reconcile

1. Use Alfred's existing local core at `http://127.0.0.1:4777` on this installation.
   Read `GET /api/live-sessions` for live and recently closed sessions. Filter by requested
   project, account and checkout **before** reading messages. Skip uncertain ownership.
   A system-default home alone doesn't establish personal or work identity.
2. Read `GET /api/hitl/sessions/{sessionId}?include=replied` and look at `groups[].items`.
   Avoid opening the global HITL view as a polling mechanism. It can change seen state
   and initiate triage. Check later replies and superseding work with
   `GET /api/sessions/{sessionId}/messages?turns=20`. For an unstructured question, recover
   the original in the named thread with `$mpx-hitl`. Label gaps in coverage.
3. Rank real blockers by the work they release, then project priority and oldest first.
   Keep independent work running. Leave an item open when skipped. A voice-only review
   can settle a storytelling choice. Put a crop, camera comparison or typography decision
   on the screen list with its clip, timecode and the question it answers.

## Deliver once

Keep the spoken answer against the session UUID, item ID and version seen. On explicit send,
re-read each target. If wording, status, intended recipient or checkout changed, hold that
answer. Group confirmed items by session and use Alfred's existing
`POST /api/sessions/{sessionId}/message` with JSON fields `preamble` and
`answers: [{ itemId, answerText }]`. Leave unrelated instructions out.

Report queued, received and resolved separately. A queued Codex message can outlive its
writer. If delivery is uncertain, open or resume that same UUID in its original account,
then check for the new user message and the updated item. Never send a duplicate to force
a wake-up. Closing the review screen should leave unresolved items available next time.

## Review inbox

The findings of `/mpx-retro`, `/mpx-session-triage` and `/mpx-forgotten-work` wait in the review
inbox, apart from the sessions' own questions. Read them from the same checkout:

```bash
node content/skills/forgotten-work/scripts/review-inbox.mjs list [--project <name>] [--kind retro|unfinished|forgotten]
node content/skills/forgotten-work/scripts/review-inbox.mjs list --project <name> --json
```

The first prints one line per pending finding with its id, what blocks other work first; the
second adds the evidence. Decide one finding at a time. On an explicit decision, save it at once,
so a walk can stop anywhere and the rest stays pending:

```bash
node content/skills/forgotten-work/scripts/review-inbox.mjs decide --project <name> --ids <id> --decision approve|dismiss --action "<what was chosen>"
```

A decision only records the choice. It files nothing and starts nothing: the next run of the
finding's skill, or a session asked to, carries out what was approved.

## Cross-provider work

Use the [supervised Orca flow](../../content/instructions/shared/ORCA.md) for a fresh critic.
Give it a scoped brief with a version, numbered excerpt and requested output. The editing
session checks facts and owns changes. A desktop chat has no implicit Orca terminal handle.
An Orca coordinator can use its own handle with `--from` and read its mailbox with
`--terminal`. In Git Bash, set `MSYS_NO_PATHCONV=1` for a terminal send carrying a slash
command. Otherwise a command such as `/quit` can become a Windows path.

Keep team votes and live Claude arena links with their publishing account. For a solo
review, compare a versioned export in Alfred. Review headings as well as body lines.
Separate proposed text from approved text and check the file revision before applying
each approved change. A standalone HTML export cannot carry Claude's live database.
