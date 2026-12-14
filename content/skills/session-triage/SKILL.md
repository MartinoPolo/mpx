---
name: session-triage
description:
  'Unfinished work: finds the questions, tasks and promises that closed sessions still owe, marks
  resolved only the sessions verified complete, and puts what is still owed in the review inbox for
  a decision on each point'
argument-hint: '[project] [<days>d]'
triggers:
  unfinished work; triage sessions; unresolved sessions backlog; clean up HITL; mark finished
  sessions resolved; bring back unresolved sessions; resume unfinished sessions
metadata:
  author: MartinoPolo
  version: '0.2'
  category: project-management
  mpx:
    schemaVersion: 1
    skillPacks: [development]
    defaultExposure: name-only
---

# Unfinished work

A session whose terminal closed with a question, task or promise still listed stays "closed,
unresolved" on the Control Center's HITL page. This is the triage of that known work: mark
resolved only the sessions whose every obligation is verified complete, and put what is still owed
into the review inbox, where I decide each point and approve which sessions resume. Agreed work
that no session lists any more belongs to `{{MPX_SKILL_COMMAND}}forgotten-work`, and friction in
the agents' environment to `{{MPX_SKILL_COMMAND}}retro`.

`the invocation input` narrows the run to one project (a repository with all its worktrees).
Sessions in Needs you, open or closed within three days, are my daily list and are never touched.
A session's age is no evidence and nothing expires by itself. Only when I name a scrap age in the
invocation (`<days>d`) are sessions whose last message is older resolved unread, as my own
dismissal of them.

## Requirements

`node`, `pnpm`, `rg`, and the Control Center running from `$MPX_PROJECTS/alfred-control-center`
(`ALFRED_PORT` when it is not on its default port). The script talks only to that local app and
marks sessions only through it, so every mark shows on the HITL page and Restore takes it back.
The run's files go to the run folder, `$MPX_TEMP/session-triage/<today>/`; the findings go to the
review inbox under `$MPX_AI_RETAINED/review-inbox/`.

## 1. Collect

```bash
node "<skill-dir>/scripts/session-triage.mjs" collect --out "<run folder>" [--project <name>] [--scrap-days <days>]
node "<skill-dir>/scripts/review-inbox.mjs" list --kind unfinished --status all > "<run folder>/inbox.txt"
```

Give the first a ten-minute timeout. It reads the HITL listing and writes, for every closed
unresolved or parked session, a trimmed `sessions/<id>.json`; digests their transcripts with the
app's `brief:agreed-points` into `agreed-points/`; and writes `batches/<name>.json`, grouped by
repository and bounded in size. Pass `--scrap-days` only when I named a scrap age: the sessions
past it then go to `scrap.json` instead. The second lists what the inbox already holds, decided
or not. With no batch and no scrap, stop with "nothing to triage".

Then fetch each batch's repository once (`git -C <repository> fetch --quiet origin`, a one-minute
timeout each), so the reviewers read current default branches and never fetch themselves.

With a scrap age, `node "<skill-dir>/scripts/session-triage.mjs" apply --run "<run folder>" --scrap`
marks the sessions of `scrap.json` resolved and logs each in `applied.json`.

## 2. Review the batches

Give each batch to one advanced-class sub-agent, at most two at a time, with
[the review guide](REVIEW.md), its batch file, its batch name, the run folder, `inbox.txt` and one
line on what its repositories are. A reviewer writes `verdicts/<batch name>.json` and nothing
else. Run a batch again when its file is missing or skips a session.

## 3. Settle the uncertain

Read every `uncertain` verdict and every `resolve` below high confidence yourself: the session's
detail, its digest, the repository. Rewrite the entry in its verdict file with your decision,
confidence and reason. Check a few high-confidence `resolve` verdicts of each batch against the
repository the same way; when one is wrong, review that batch again. What you cannot settle stays
`uncertain` and goes to me in the report; beyond about twenty of them, check more before asking.

## 4. Apply

```bash
node "<skill-dir>/scripts/session-triage.mjs" apply --run "<run folder>"
```

It marks resolved only the `resolve` verdicts of high confidence that list no point, leaves
`outstanding` and `uncertain` sessions as they are, and skips a session that went live since the
collection. It parks nothing: a parked session is reviewed like a closed one and stays parked, and
its points reach the inbox, so the Parked list can be retired later without losing anything. It
prints the counts and the worktrees the app offers to remove, those whose every session is now
resolved. Never remove one here: list in the report those that are linked worktrees of a
repository, and leave out any other folder.

```bash
node "<skill-dir>/scripts/session-triage.mjs" restore --run "<run folder>" [--session <id>]
```

takes the run's marks back, or one session's.

## 5. Harvest into the review inbox

```bash
node "<skill-dir>/scripts/session-triage.mjs" harvest --run "<run folder>"
```

It writes `harvest/<repository>.md`, the points of every verdict by the repository they belong to,
each with its class, the day it was agreed, my quoted words, the evidence, and the session's
title, id and resume command, plus `uncertain.md` and `kept.md`. Read each file: merge points that
say the same thing, and drop one that another repository's file shows built. Then add each file to
the inbox under its project's name:

```bash
node "<skill-dir>/scripts/review-inbox.mjs" add --kind unfinished --project <project> --report "<run folder>/harvest/<repository>.md"
```

It keeps a copy of the file and prints each new finding with its id; a finding it already knew
keeps my earlier decision. Copy `kept.md`, `uncertain.md` and `applied.json` to
`$MPX_AI_RETAINED/_SESSION_TRIAGE/<today>/`: the run folder is disposable, and `restore --run`
works from the retained copy.

## 6. Report and decide

Show in the reply, in this order:

1. The counts: resolved, outstanding, uncertain, scrapped, and the sessions per batch.
2. The new findings per repository with their ids, what blocks other work (`WAITING`) first, then
   `UNBUILT` and `PARTIAL`: each in one plain line with the day and the session's title.
3. The worktrees that can go, and what was not read.

Ask each `uncertain` session as a numbered question, with what was checked, what would settle it
and your recommendation. File nothing for the findings: no note line, no Issue, no session. I
decide each finding on its own, in this reply or any later one: resume its session, do something
else with it, or dismiss it. Record every decision at once, so a review can stop anywhere and
continue from `list --kind unfinished`; a finding I leave undecided stays pending and returns in
the next run:

```bash
node "<skill-dir>/scripts/review-inbox.mjs" decide --project <project> --ids <ids> --decision approve|dismiss --action "<what I chose>"
```

Resume sessions only as a batch I approved. Then, per repository:

- Where approved findings overlap, the same point or the same files, resume only the newest of
  their sessions and give it the others' points.
- Resume each session with its own `Resume` command, through
  [Orca]({{MPX_SHARED_INSTRUCTIONS}}/ORCA.md) in the folder that command names. It carries the
  session's original account and harness: never resume a session under another account or in
  another harness, and when the command fails, report it instead of starting a new session.
- The first message is a short pointer to a brief file beside the harvest file. The brief lists
  the session's approved findings and asks it to check each against the repository as it stands
  now, drop what is built or superseded, and finish the rest.

Report the sessions resumed per repository, and mark a finding `done` when its work is delivered.

End with the [result line]({{MPX_SHARED_INSTRUCTIONS}}/RESULT_LINE.md) linking the retained
folder.
