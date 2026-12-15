---
name: decision-arena
description:
  'Hands the owner sounds, photos, videos, mockups or options to choose among as a Decision Arena
  in Alfred Control Center: writes and validates arena.json, links it in the HITL message, reads
  the answers, replies and adds items by new revisions, and moves files whose deletion the owner
  authorized to the Recycle Bin'
argument-hint: '[what the owner should choose]'
triggers:
  let the owner pick takes, photos, videos or mockups; photo or video triage; compare images;
  decision arena; answer arena notes; arena deletion authorized
metadata:
  author: MartinoPolo
  version: '0.1'
  category: project-management
  mpx:
    schemaVersion: 1
    skillPacks: [development]
    defaultExposure: normal
---

# Decision Arena

When the owner should choose among takes, photos, videos, mockups or options, hand them over as a
Decision Arena instead of listing them in chat. Alfred Control Center owns the arena contract; the
script builds `arena.json` from a short description and runs the app's validator, so never read the
schema or write `arena.json` by hand. It needs `node`, `pnpm` and the app's checkout at
`$MPX_PROJECTS/alfred-control-center`; without them, ask in chat.

## Write the arena

Give the arena a folder of its own. Media paths are absolute or relative to that folder.

```bash
node "<skill-dir>/scripts/arena.mjs" write "<arena folder>" <<'EOF'
{
  "title": "Pick the intro take",
  "kind": "audio",
  "context": "The take opens the launch video.",
  "items": [
    {
      "title": "Intro, take 1",
      "media": "C:/renders/intro-1.wav",
      "options": ["Keep", { "label": "Delete", "deletes": true }],
      "recommendation": { "option": "Keep", "reason": "The cleanest breath." }
    }
  ]
}
EOF
```

- `kind`: `audio`, `photo`, `video`, `comparison` (images side by side) or `options`.
- The arena may add `instructions`; an item may add `id`, `detail` and `requiredNote` (what the
  note with an answer must say). An item without options is answered by a note.
- An option is a label, or `{ "label", "hint", "media", "deletes" }`. `deletes` marks the item's
  own `media` for deletion. A recommendation names its option by label or id.
- Ids come from titles and labels unless given.

It prints the validator's verdict and a `HITL link:` line: put that link unchanged in the HITL
message. On `Invalid`, fix the description and run it again; the previous revision stays.

## Read the answers

Send delivers the new or changed answers to this session with the path of `responses.json`, which
always holds every answer. Act only on what Send delivered; saved answers authorize nothing, and a
recommendation counts only once the owner accepted it. Read the file, or list it with option labels
and note ids:

```bash
node "<skill-dir>/scripts/arena.mjs" responses "<arena folder>"
```

## Update

To answer the owner's questions and commands, or to add, change or remove items, run `write` on the
same folder with only what changes. It keeps the rest and the item ids and raises the revision; the
app offers the update when the owner refreshes.

```json
{
  "replies": [{ "to": "<note id>", "text": "Yes: take 3 is added." }],
  "items": [{ "id": "<item id>", "detail": "Recorded last." }, { "title": "Intro, take 3", "media": "C:/renders/intro-3.wav", "options": ["Keep", "Redo"] }],
  "remove": ["<item id>"]
}
```

A reply finds its item through `responses.json`; when it cannot, add `"item": "<item id>"`, or `""`
for the whole arena. A changed item takes only the given fields: `options` replaces the list and
`null` removes a field.

## Deletion

Marking for deletion never authorizes it. Delete only after the app's "authorizes deleting" message
reaches this session. For each file it lists, pass that file's values from the message:

```bash
node "<skill-dir>/scripts/arena.mjs" recycle "<arena folder>" --item <item id> --path "<path>" --size <bytes> --modified <ISO time> --sha256 <hex>
```

It moves the file to the Recycle Bin only while it is the item's own file, still marked and unchanged
in size, modification time and SHA-256. Report every file it refused and never delete those another
way.
