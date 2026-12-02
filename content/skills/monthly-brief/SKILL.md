---
name: monthly-brief
description:
  'Builds the monthly brief document the Alfred control center shows: the previous month''s header and
  a short narration of its health, media and projects, whose rows the core serves'
triggers:
  monthly brief; monthly summary
metadata:
  author: MartinoPolo
  version: '0.1'
  category: utility
  mpx:
    schemaVersion: 1
    skillPacks: [development]
    defaultExposure: explicit-only
---

# Monthly brief

Build the monthly brief document for the month before. It holds only narration: the core serves the
month's health episodes, media records and projects beside it without a model. Building it is
read-only. The scripts share the morning-brief skill's code.

## Requirements

Launched through `ccw` (or `cc`); `MPX_AI_RETAINED` absolute; `node`, `pnpm` and the app checkout at
`$MPX_PROJECTS/alfred-control-center`. The core at `http://127.0.0.1:${ALFRED_PORT:-4777}` serves the
month's chapters.

## Run

Keep the turn open until step 3 is done: an Orca automation run closes its terminal as soon as the
agent stops. Bound every command with a timeout.

1. `node "<skill-dir>/scripts/start.mjs"` asks the app for the month and its window
   (`brief:next-window --kind monthly`; never compute them yourself) and prints `period`,
   `periodDirectory` and `window`, keeping them in `<periodDirectory>/start.json`.
2. `node "<skill-dir>/scripts/monthly-brief.mjs" <periodDirectory>` writes `monthly-brief.json`,
   valid without narration, then reads what the core serves for the month (its `media` and `health`
   records, and its `projects`) into `sources/served.json`, rewrites the document with that source's
   state and runs the app's validator. It prints what it read, the problems, the validator and a
   summary line, and keeps the report in `monthly-brief.log`. Exit code 2: the document is invalid
   or was not validated.
3. When the core's chapters were read, write `<periodDirectory>/monthly-brief.judgement.json`:
   `{ "narration": { "health": [...], "media": [...], "projects": [...] } }`, at most two sentences a
   chapter (`text`, `targets`), as [brief narration]({{MPX_SHARED_INSTRUCTIONS}}/BRIEF_NARRATION.md) says,
   from `sources/served.json`; none where nothing is worth saying. Health and media sentences target
   `[]`; projects sentences target Orca's project names exactly as the core lists them. Rerun
   `monthly-brief.mjs` until the document is valid and every problem you can fix is fixed. When the
   core was not reachable, keep the document without narration.

## Deliver

Report whether the core's chapters were read, the validator's verdict, the problems
`monthly-brief.mjs` printed and its last summary line; say so when the document has no narration
because the core was unreachable. End with the
[result line]({{MPX_SHARED_INSTRUCTIONS}}/RESULT_LINE.md) linking `monthly-brief.json`.
