# Claude status lines

Claude Code status-line renderers, registered by runtime sync as native Node commands pointing at
these `.mts` scripts.

`scripts/status-line.mts` renders three rows:

```
P · session name · #6fdaff6d · project/worktree
Opus 5 (1M) · ◆◆◆◇◇ · 84k ████░░ · 󰘕 3
5h ██░░ 37% 2h · 7d ████ 62% 3d
```

- Row 1: account badge, session name, short session id linked to the transcript, and a folder label
  linked with a native `file:///` URL: `project/worktree` in a linked worktree, else the folder name.
  While questions or to-dos wait for the user, `N waiting` follows, linked to the session's
  `questions.md` (written by the Stop hook, `src/hitl-ledger.ts`).
- Row 2: model, effort gauge, context tokens with a bar measured against the auto-compaction limit
  (color escalates as it fills), and the compaction count once the session has compacted.
- Row 3: 5-hour and weekly quota with two-unit reset countdowns (`1d 23h`), linked to the usage page.

Each render also publishes the same data as `status.json` in the session folder beside the
transcript (`scripts/lib/session-status-file.mts`): account, session name and id, context against
the compaction limit, compaction count with the latest summary, waiting count with the questions
path, and quota with its observation time. Orca's chat footer reads it; the file is rewritten only
when its content changes.

Inside an Orca terminal, the renderer also forwards the raw payload to Orca's status line endpoint
(`scripts/lib/orca-statusline-forward.mts`), at most every 15 seconds and only when it carries
`rate_limits`. Orca installs its own forwarding status line only into an empty slot, so without this
its usage view gets no live Claude limits.

`scripts/subagent-status-line.mts` collapses the tasks panel into one row while sub-agents run
(`● 2 running · 1×Opus 1×Sonnet · 210k tokens · 4m`) and hides the per-agent rows. It keeps no state.

## Constraints

- Render ticks stay cheap and local: one git call and small temp-dir caches, no background
  processes, no credential reads. The only network call is the throttled post to Orca on localhost,
  made after the rows are written and bounded by a short timeout.
- Quota comes from stdin `rate_limits`, falling back to the last-known per-account cache; a cache
  older than 15 minutes shows its age, older than 30 minutes turns the row to a warning, and missing
  data renders as `quota unknown`. A plan without a 5-hour window shows only the weekly one.
- Compaction history is read incrementally from the transcript in bounded chunks per tick.
- `MPX_ACCOUNT` selects the badge; account-scoped state follows `CLAUDE_CONFIG_DIR`.
- Glyphs must exist in plain Cascadia Mono or be Nerd Font Private Use Area icons. Anything else (for
  example `⟳`, `↻`, `✗`) falls back to Segoe UI Emoji and smears double-width over its neighbour, so
  check a new glyph's font cmap before using it.

`statusline-accounts.json` and `statusline-schemes.json` stay beside the package for the theme
loader's relative lookup.
