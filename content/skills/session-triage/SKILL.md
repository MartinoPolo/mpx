---
name: session-triage
description:
  'Clears the Control Center''s backlog of closed, unresolved sessions: marks the finished ones
  resolved, parks what is worth resuming, and brings back what was agreed and never built'
argument-hint: '[project] [<days>d]'
triggers:
  triage sessions; unresolved sessions backlog; clean up HITL; mark finished sessions resolved;
  bring back unresolved sessions
metadata:
  author: MartinoPolo
  version: '0.1'
  category: project-management
  mpx:
    schemaVersion: 1
    skillPacks: [development]
    defaultExposure: name-only
---

# Session triage

A session whose terminal closed with a question or to-do still listed stays "closed, unresolved" on
the Control Center's HITL page until I mark it. Most are finished and a few hold something I agreed
to and never got. Mark the finished ones resolved, keep what still waits for me, and bring the
lost points back, so the page lists only what needs me.

`the invocation input` narrows the run to one project (a repository with all its worktrees) and
sets the scrap age: sessions whose last message is older than `<days>d` (default `60d`) are marked
resolved unread, which is my standing rule. Sessions in Needs you, open or closed within three
days, are my daily list and are never touched.

## Requirements

`node`, `pnpm`, `rg`, and the Control Center running from `$MPX_PROJECTS/alfred-control-center`
(`ALFRED_PORT` when it is not on its default port). The script talks only to that local app and
marks sessions only through it, so every mark shows on the HITL page and Restore takes it back.
The run's files go to the run folder, `$MPX_TEMP/session-triage/<today>/`.

## 1. Collect

```bash
node "<skill-dir>/scripts/session-triage.mjs" collect --out "<run folder>" [--project <name>] [--scrap-days <days>]
```

Give it a ten-minute timeout. It reads the HITL listing, writes `scrap.json` (the sessions past the
scrap age) and, for every other closed unresolved or parked session, a trimmed `sessions/<id>.json`;
digests their transcripts with the app's `brief:agreed-points` into `agreed-points/`; and writes
`batches/<name>.json`, grouped by repository and bounded in size. It prints the batches and the
scrap count. With neither, stop with "nothing to triage"; with scrap alone, do step 2 and report.

Then fetch each batch's repository once (`git -C <repository> fetch --quiet origin`, a one-minute
timeout each), so the reviewers read current default branches and never fetch themselves.

## 2. Scrap the old

```bash
node "<skill-dir>/scripts/session-triage.mjs" apply --run "<run folder>" --scrap
```

This marks the sessions of `scrap.json` resolved and logs each in `applied.json`.

## 3. Review the batches

Give each batch to one advanced-class sub-agent, all in parallel, with
[the review guide](REVIEW.md), its batch file, its batch name, the run folder and one line on what
its repositories are. A reviewer writes `verdicts/<batch name>.json` and nothing else. Run a batch
again when its file is missing or skips a session.

## 4. Settle the uncertain

Read every `uncertain` verdict and every `resolve`, `resolve-and-harvest` or `park` below high
confidence yourself: the session's detail, its digest, the repository. Rewrite the entry in its
verdict file with your decision, confidence and reason. A `resolve-and-harvest` whose doubt is only
about its point is safe to resolve: the harvest keeps the point and the session's resume command.
Check a few high-confidence `resolve` verdicts of each batch against the repository the same way;
when one is wrong, review that batch again. What you cannot settle stays `uncertain` and goes to me
in the report; beyond about twenty of them, check more before asking.

## 5. Apply

```bash
node "<skill-dir>/scripts/session-triage.mjs" apply --run "<run folder>"
```

It marks `resolve` and `resolve-and-harvest` verdicts of high confidence resolved, parks `park`
verdicts, leaves `keep` and `uncertain` alone, and skips a session that went live since the
collection. It prints the counts and the worktrees the app offers to remove, those whose every
session is now resolved. Never remove one here: list in the report those that are linked worktrees
of a repository, and leave out any other folder.

```bash
node "<skill-dir>/scripts/session-triage.mjs" restore --run "<run folder>" [--session <id>]
```

takes the run's marks back, or one session's.

## 6. Harvest

```bash
node "<skill-dir>/scripts/session-triage.mjs" harvest --run "<run folder>"
```

It writes `harvest/<repository>.md`, the points of every verdict by the repository they belong to,
each with its class, the day it was agreed, my quoted words, the evidence, and the session's title,
id and resume command, plus `uncertain.md` and `kept.md`. Read each file: merge points that say
the same thing, and drop one that another repository's file shows built.

Then copy `harvest/`, `kept.md`, `uncertain.md` and `applied.json` to
`$MPX_AI_RETAINED/_SESSION_TRIAGE/<today>/`: the run folder is disposable, the report links the
retained copy, and `restore --run` works from it.

## 7. Report and offer

Show in the reply, in this order:

1. The counts: scrapped, resolved, parked, kept, uncertain, and the sessions per batch.
2. The harvest per repository, `UNBUILT` and `PARTIAL` first, then `WAITING`: each point in one
   plain line with the day and the session's title, linking its harvest file.
3. The kept and parked sessions in one line each.
4. The worktrees that can go, and what was not read.

Ask as numbered questions:

- each `uncertain` session, with what was checked, what would settle it and your recommendation;
- once, where each repository's harvest goes, pickable per repository: a follow-up session, lines
  under `## Inbox` of the project's vault note, Issues through `{{MPX_SKILL_COMMAND}}issue-create`,
  or nothing.

Act only on what I pick. A follow-up session is one per repository, launched through
[Orca]({{MPX_SHARED_INSTRUCTIONS}}/ORCA.md) in that repository's main checkout with the account
its folder requires. Its prompt is a short pointer to a brief file beside the harvest file, which
asks the session to check every point against the repository as it stands now, drop what is built
or superseded, and end with a `# HITL` section asking me what remains, most valuable first. A note
line carries the point, the day it was agreed and the session's title, and no other line of the
note changes.

End with the [result line]({{MPX_SHARED_INSTRUCTIONS}}/RESULT_LINE.md) linking the retained
folder.
