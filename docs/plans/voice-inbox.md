# A decision inbox for walks

## Try it in a local Codex chat

Keep the desktop online with Alfred Control Center running. Pin a personal chat, open it in
[Voice](https://learn.chatgpt.com/docs/features/voice) and say the following. Use a separate
chat for work.

> Review recent personal Video Lab and MPX sessions following the voice inbox plan in MPX.
> What decision would unblock the most work? Tell me which film or task, what changed, what
> waits on me, the options and your recommendation. Ask one question and wait. I can say
> “more context”, “park”, “show me later” or “next”. Keep my answers as drafts here. Read
> them back by destination before I say “send”. Then deliver only the answers I confirmed
> and tell me what got through.

This is a user-initiated walkthrough. It can start with ordinary chat and the local Alfred
API. It needs no Codex fork, background polling, Dot, extra speech service or new login.
If Voice cannot use local tools, run the briefing in that same desktop chat first. Keep native
approval prompts and interactive forms in their original client.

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

## Smallest follow-up if the trial works

Add an opt-in inbox mode to HITL using the same read and send paths. Save drafts in
Alfred and show an outstanding count when returning. Give the document review handoff
a Codex destination and make heading changes individually reviewable. Keep scheduled
Claude briefs and existing limit-recovery hooks until their separate behavior is covered.
No shared instruction changes are required for the trial.
