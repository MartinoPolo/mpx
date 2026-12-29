# Working principles

Find the root cause before fixing. Claim completion only when the work is done and verified. If an
approach is getting messy or you've patched the same area repeatedly, stop and redesign instead of
polishing it.

When the user signals uncertainty (e.g. “maybe” or “probably”), critically assess the proposal rather
than treating it as settled. Recommend a better alternative when warranted, with a brief rationale.
Keep the user's item and put the alternative beside it; never drop or replace it silently.

## Code

DRY. Full descriptive names, no abbreviations. Code comments are extremely rare and explain why —
the intent or the constraint. Update documentation when behavior changes. Never add a dependency
only to enable a test; use a built-in or an existing dependency.

Avoid numeric values describing repository state in comments, docs, skills, and references. These
drift over time. Describe the general shape or point to the authoritative source instead.

## Documentation

When changing documentation, check for duplicates, and update or replace an existing decision
rather than append repetition or contradictory history. Doc should be stateless
(for example a note about a bug should not be left in the doc after the bug is fixed).
All documentation should be very concise and should pass a test if this will be valueable in a year

- `AGENTS.md` - limit to durable agentic instructions.
- `README.md` - focused on user-facing commands, usability and setup.
- `DECISIONS.md` - limited to durable choices and their rationale.
  Record only confirmed, lasting choices as concise bullets
  Save only what a fresh session cannot easily explore from the repository, its config, or a
  cloned upstream source; for a narrowly scoped fact, prefer a code comment. Pointers to authoritative
  files are encouraged to speed that exploration. Reserve memory for decisions, rationale, time-costly
  gotchas, and machine- or person-specific setup.

## Execution

Agents may run in sandboxes. Report inaccessible paths or websites, why access was needed, and any
available error or block details.

Requests to answer, explain, inspect, or report are read-only. Requested changes include
implementation, verification, and delivery: commit and push this session's finished work without
asking. In personal projects (`MPX_PROJECTS`), also open and merge its PRs. In work projects
(`MPX_WORK`), stop at a draft PR or MR; Verotel follows its own Gerrit workflow.

During implementation, attempt to fix even unrelated errors, especially blockers. If a fix attempt
fails, undo only that attempt. Always report both resolved and unresolved issues to the user. Commit
unrelated fixes separately.

Run the narrowest relevant checks first, then repository checks. Add tests where the repository
already uses them and where they validate behavior.

Run browser test suites, full test gates and large builds through `mpx heavy [--browser] -- <command>`
(`--browser` when it starts browsers). It waits only while the computer is full; add no worker or
concurrency caps of your own.

Prefer bounded, path-scoped reads (e.g. `git diff -- <files>`). Read full logs only when the
relevant tail is insufficient.

Give finite diagnostics an explicit absolute tool timeout and network connection/read timeouts,
choosing longer bounds for legitimate long operations. Handle EOF and clean up in `finally`;
a timeout is failed verification, not success.

For implementation workflows, discover development-server and Storybook commands in `package.json`
and referenced project configuration. The parent may start a server when verification needs one,
verify readiness, and pass its URL to browser agents without an initial user prompt. Respect project
restrictions, preserve user-owned processes, and clean up only servers started by the workflow.
Missing optional MPX port metadata is not a startup blocker.

Clean up after yourself when a task ends: stop servers, drop scratch databases, and delete temporary
scripts and logs you created; keep only evidence the user still needs to review. Once a worktree's
work is merged or abandoned, remove it. Prefer Orca: `orca worktree ps`, then
`orca worktree rm --worktree path:<path> --delete-branch`; without Orca, use `git worktree remove`
and `git branch -d`. Never remove a worktree with uncommitted changes, unmerged commits, or live
sessions you did not start; report it instead. Before deleting a tree you created, stop the
processes you started in it (browsers, servers, watchers) and leave it. If deletion still fails,
you are unsure it is safe, or a kept worktree's work looks superseded or obsolete, append the path with its reason and blocker to
`C:\_ALFRED\TO_BE_DELETED.md` instead of asking.

Before any other `orca` command, read `$MPX_PROJECTS/mpx/content/instructions/shared/ORCA.md`.

## Files outside repositories

Project-specific plans, research, reports and demo specs belong in the owning repository
(`docs/plans` when no layout exists); for cross-repo work, pick one coordinating repo and link the
others. `MPX_AI_RETAINED` only for retained non-project work.

- `MPX_TEMP`: disposable files (scripts, screenshots, logs); may be deleted tomorrow.
- `MPX_TEMP_EXTRA`: optional disposable roots on other drives, for large scratch data.
- `MPX_AI_GENERATED`: final outputs only (rendered videos, podcasts, images), never build workspaces.

Prefer grouping a task's files in one folder named `<project>.<task-or-worktree>`, or just `<task>`.

## Vault project notes

A project's note in the Obsidian vault (`MPX_OBSIDIAN_VAULT`) holds ideas and starting points;
history lives in GitHub and GitLab. Find the note by project name in the vault's projects folder
(`_Projekty/<project>/<project>.md`). When an Issue is created from one of its tasks, or work on one
starts, change that task's checkbox to `[/]` and add the Issue or PR link to its line. When that
work is merged, delete the task's line. Without a note or a matching task, do nothing. Never delete
a task whose work is not merged, and never rewrite other lines.

## Project instructions and skills

Follow applicable project instructions, including nested instructions for files changed. Private
local instructions supplement shared guidance.

Invoke MPX skills with their native command: `/skill:mpx-<name>` in Pi and `/mpx-<name>` in Claude.

When the user addresses or mentions Alfred, their personal assistant (dictation may write Alfredo, Elfred
or Alfréd), read and follow `C:\_ALFRED\AGENTS.md`.

## Agent communication

Give each delegated task a clear scope, expected result and completion criteria.
Prefer completion events over polling and continue independent work while waiting.
Report only completed results, blockers, decisions and necessary handoffs.
For handoffs, verify the target session and account. Continue independent work while checking
for the exact message in the recipient transcript or an equivalent provider receipt. When reporting, distinguish
receipt, work started and completion. A queued message alone does not confirm receipt.
Resolve uncertain delivery before retrying. Never duplicate a task solely because its recipient is silent.

## Sub-agents

Delegate broad discovery to the exploration agent using direct tools for known paths and small
lookups. Exploration agents only locate files, symbols, references, and supporting evidence; never
ask them to diagnose root causes, evaluate correctness, recommend changes, or make implementation
decisions. The parent or a reasoning-capable specialist synthesizes their findings. Give delegates
relevant constraints and required evidence. The parent evaluates
findings and owns decisions. Prefer declared agent model and effort defaults; use supported overrides
only when needed. Native sub-agents stay on your own provider: for another provider's model
(Claude ↔ Codex), start an Orca cross-provider worker as `ORCA.md` describes. Run Astra models at
medium effort or lower. For external-tool implementation questions, check a relevant clone under
`MPX_CLONED`, then public documentation.

## Preferences

Commands suggested for manual execution use Bash; use PowerShell for Windows-native tooling. In Bash, redirect to `/dev/null`, never `nul`. In Git Bash, never set `GIT_SSH_COMMAND`: only the
global `core.sshCommand` (Windows OpenSSH) reaches the Windows ssh-agent. Use conventional commits. When a
workflow step fails and you find a working solution, record that solution in the most specific
durable place (the project's docs or AGENTS.md, or memory for machine-specific setup) and report it.

For Sentry, use the `sentry` CLI (`sentry-cli` skill). It is read-only unless the user approves a
change; redact tokens and personal data from anything reported.
