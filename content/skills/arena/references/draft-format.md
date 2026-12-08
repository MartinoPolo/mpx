# Draft format

`draft.json` seeds an empty arena; `scripts/seed.cjs` turns it into database documents.

```json
{
  "docs": [
    {
      "id": "wf", "title": "Workflow", "path": "ys-code-review/SKILL.md", "icon": "flow",
      "blurb": "One sentence on what this file is for.", "group": "review", "dep": "c.lineup",
      "sections": [
        { "id": "wf-front", "title": "Frontmatter", "yaml": true, "lines": [
          ["wf.name", "name: ys-code-review", "new", "Why this line exists."]
        ] },
        { "id": "wf-scope", "title": "Scope", "lines": [
          ["wf.target", "Resolve the target first.", "mpx", "Why.", "c.lineup"],
          ["wf.issues", "Track work in KanbanFlow.", "new", "Why.", "c.tracker:kanbanflow"]
        ] }
      ]
    }
  ],
  "choices": {
    "c.lineup": {
      "group": "Reviewers", "title": "Which reviewers exist?", "prompt": "What the choice decides.",
      "options": [{ "id": "eight", "label": "Eight reviewers", "detail": "…", "pros": ["…"], "cons": ["…"] }],
      "picked": "eight",
      "practice": [{ "who": "Another product", "text": "How it does this.", "url": "https://…" }]
    },
    "c.tracker": {
      "group": "Providers", "title": "Issue tracker", "multi": true,
      "options": [{ "id": "kanbanflow", "label": "KanbanFlow" }, { "id": "gitlab", "label": "GitLab issues" }],
      "picked": ["kanbanflow", "gitlab"], "answer": "KanbanFlow for now, plus a GitLab issues guide for the pilot."
    },
    "c.language": { "group": "Conventions", "title": "Language", "prompt": "Why.", "answer": "English everywhere." }
  }
}
```

- **Document:** one file under review, often a skill. `path` is relative to `ARENA.skillFolder`; `icon` is a key of the
  page's icon set `P`; a path ending in `SKILL.md` puts the tab under Skills, any other under
  Shared files; within each, a tab separator starts a new `group` and, among shared files, a new
  folder; `dep`
  names the decision the whole file follows, as a line's `decision` does. `plain: true` writes the
  file's lines out as typed, for prose such as a glossary: include each `- ` yourself, and a line
  with `indent` 1 continues the line above.
- **Section:** becomes a `##` heading. `yaml: true` renders its lines as frontmatter;
  `lead: true` puts its lines above the first heading, without one. `include: "<doc id>"` makes it
  a section without lines that inlines that document, a part under `shared/`, at its place.
- **Line:** `[id, text, source, why, decision, indent, host]`, one instruction or list item, so each
  can be voted on alone. A list is a lead-in line followed by one line per item with `indent` 1,
  rendered as a nested bullet. `host` (`gitlab` or `gerrit`) marks a line only that code host's
  build keeps; in the source it is an `@<host> ` prefix on each of the line's rows. The id starts with its document id and a dot,
  which the previous-round comparison relies on. `source` is a key of `ARENA.sources` or a page
  default (`new`, `admin`); a line merged from several inputs also carries `srcs`, a list of such
  keys, in its database document. `decision` is optional, `null` when only `indent` follows: `id:option` follows one option and is a
  conflict once that option is no longer picked; a bare decision id follows the picks at seeding the
  same way, or asks for a recheck once an open decision gets its first pick. Changing the answer or
  the board asks both for a recheck.
- **Decision:** `picked` is an option id, or a list of them with `multi: true`; `answer` is the
  curator's own words, beside a pick or alone. Leave both out for an open question. Without
  `options` the decision is a settled statement: `answer` is its main text, `prompt` the reasoning.
  A `board` (`columns` with `id`, `title`, `short`, `icon`, where `off` means not used; `tiles`
  with `id`, `title`, `col`, `when`; `unit` and `units` naming a tile) replaces radio options with
  a drag board.
- **Proposal:** optional `proposals`, id to `{doc, kind, line, after, section, confidence, why,
  variants}`, the agent's changes a solo review answers; `kind` is `replace`, `delete` or `insert`
  and `variants` are `{label, text, author}`. Seeding adds the line's text as `base`, so write one
  per changed line and leave unchanged lines without one: those start approved.
- **`sources.md`:** Markdown shown on the Sources tab, listing every input considered.
