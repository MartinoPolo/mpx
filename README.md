# MPX

Shared skills and project configuration for native Codex, Pi and Claude Code.

## Updating Pi and packages

`pi`, `piw`, and `xpi` share one MPX-managed Pi installation. Personal and work settings remain
separate; `xpi` disables extension discovery, not the account profile.

### Update Pi itself

Pi itself is patched and pinned in MPX. There is **no one-command core updater** for this setup;
`update:pi-extensions` does not update Pi itself.

The recommended approach is to open an agent in MPX from Git Bash:

```bash
cd "$MPX_PROJECTS/mpx"
pi
```

Then ask:

> Update the shared Pi core to the latest release. Keep its companion packages aligned, rebase
> the existing cancellation patch for both SDK and bundled CLI, update the lockfile, and run the
> repository checks. Preserve account settings and unrelated changes.

For a manual update, work from `"$MPX_PROJECTS/mpx"`:

1. Check the latest release with `pnpm view @earendil-works/pi-coding-agent version`.
2. Update the Pi dependency pins in `package.json`; keep Pi companion versions aligned.
3. Rebase the core patch with `pnpm patch` / `pnpm patch-commit`, updating the lockfile and
   patch registration in `pnpm-workspace.yaml`. Preserve both SDK and bundled CLI fixes.
4. Run `pnpm install --frozen-lockfile`, `pnpm run typecheck`, `pnpm build`, and `pnpm test`.
5. Verify `./node_modules/.bin/pi --version`, `mpx launch-preview pi personal`, and
   `mpx launch-preview pi work`, then restart Pi. One core update serves both accounts.

Do not use `pi update`, `xpi update`, `pi update --self`, `pi update --all`, or a global npm
installation to update this shared core: those bypass MPX's dependency and patch workflow.

### Refresh model catalogs

Use the native executable: MPX launchers prepend skill flags that Pi's update subcommand rejects.
Select each account root from `mpx launch-preview pi personal` or `mpx launch-preview pi work`:

```bash
PI_CODING_AGENT_DIR="<accountRoot>" "$MPX_PROJECTS/mpx/node_modules/.bin/pi" update --models
```

A listed model still requires access on that account; refreshing does not grant it.

### Update extensions and packages

Run from any Git Bash directory, regardless of Pi aliases:

```bash
(cd "$MPX_PROJECTS/mpx" && pnpm run update:pi-extensions)
```

This updates personal then work packages, preserving account settings and explicit version pins.
Unpinned packages receive newer releases when this command runs; updates are not scheduled or run
at startup. For checkout-local patched extensions, update their repository dependency pins and
rebase their patches using the same maintenance steps as core. Restart Pi after updating.

## Development

Requirements: Node 22.20 or newer, pnpm, and Git Bash on Windows. Run checks from Git Bash
or put its `bin` first on the test process's PATH. Windows' WSL `bash.exe` loses native paths
and environment variables in the launcher tests. From this repository:

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm build
pnpm test
pnpm status
```

- Edit skills, agents, and instructions in `content/`; runtime code in `src/`; Pi adapters in `extensions/`.
- On Windows, run tests in Git Bash with Git's tools first on PATH. If launched from PowerShell,
  use `(unset PSModulePath; PATH="/usr/bin:/bin:$PATH" pnpm test)` so Windows PowerShell can
  load its own modules in the migration checks.
- Run `pnpm build` after content changes and before launching a harness or running content tests.
  It also bundles the launcher and Claude hooks; after a change in `src/` they run from source, which
  starts slower, until the next build.
  Generated `dist/` files are ignored: never edit or commit them.
- Agent metadata selects a semantic model class; `content/runtime-profiles.json` maps classes to
  harness models and capabilities to tools. Its `mcpServers` map gives Claude agents with a capability their own
  inline MCP servers, which start only while the agent runs (the `browser` capability carries Chrome DevTools).
  Pi specialists target GPT-6.3 Astra. Direction, architecture and criticism use high effort,
  routine execution uses medium. See `src/codex-content.ts` for the role mapping.
- Keep retired content in its `archived/` directory and incomplete skills in `content/skills/drafts/`;
  these are excluded from the build.
- Contributor guidance: [AGENTS.md](AGENTS.md). Design rationale: [DECISIONS.md](DECISIONS.md).

## Daily commands

Run from Git Bash in your project:

| Command | Purpose |
| --- | --- |
| `pi` / `piw` | Start Pi with the personal / work account |
| `cc` / `ccw` | Start Claude Code with the personal / work account |
| `ccd` / `ccwd` | Same, in bypass-permissions mode (`--dangerously-skip-permissions`) |
| `alfred` / `alf` | Start personal Claude Code with connectors in the Alfred assistant home (`C:\_ALFRED`) |
| `mpx resume --list` | List resumable native sessions |
| `mpx status` | Inspect MPX resources and conflicts |
| `mpx sync --preview` | Preview account-resource synchronization |
| `mpx project setup . --preview` | Preview optional project setup |
| `mpx project config <directory>` | Inspect resolved project configuration |
| `mpx heavy [--browser] [--memory-gb <n>] -- <command>` | Run a heavy command at once, or wait while memory is nearly full or, with `--browser`, while the CPU is full and another browser job runs |
| `remove-link <path>...` | Remove a junction or symbolic link and keep its target; Windows PowerShell's `Remove-Item -Recurse` deletes the target's contents |

The account shortcuts require MPX's `bin/` to precede native launchers on `PATH`. Check with
`type -a pi`; use `mpx launch pi personal` to bypass a shadowed `pi` shortcut.
`cc.cmd`, `ccw.cmd` and `piw.cmd` let shell-less Windows launchers, such as Orca's chat view
and commit message generation, start those account shortcuts.
A Claude session started without them, such as an Orca restore through plain `claude`, lacks MPX
skills; its SessionStart hook names the missing packs and the `mpx resume` command that relaunches
it. Orca restores through a Claude launch profile whose directory holds the transcript, so give each
Claude account a profile whose command is its shortcut.
A Claude session in an Orca terminal that stops at a usage limit resumes on its own: the
`StopFailure` hook starts a waiter that sends a continue prompt after the reset, unless the session
already moved on, the prompt holds a draft, or it resumed three times in 24 hours. Outcomes are logged
in `mpx-limit-resume/resume.log` in the temp directory.
Preview sync/setup before allowing writes; preserve unrelated native and project files.
Claude Code sync owns `autoCompactWindow`; change the trigger through
`CLAUDE_AUTO_COMPACT_TRIGGER_TOKENS` in `src/runtime-install.ts`. It also owns the
`MPX delivery policy:` auto-mode rules that allow merges under `MPX_PROJECTS` and block them under
`MPX_WORK`; other `autoMode` entries stay user-owned.
For a narrower sync preview:

```bash
mpx sync --runtime-only --account personal --harness pi --preview
mpx sync --orca-hooks-only --preview
```

Launch warnings require Enter to continue; Ctrl+C or Escape cancels. A work account in a
personal-owned location only displays its warning and launches. Warnings never switch accounts.
Claude launches keep claude.ai connectors off (`ENABLE_CLAUDEAI_MCP_SERVERS=false` unless already
set). A leading `--connectors` loads them for that session, e.g. `ccw --connectors -p "..."`.
`deniedMcpServers` or `disableClaudeAiConnectors: true` in any settings file still blocks them.
On Windows, agents launched through MPX and everything they start run below normal priority, so they use
spare CPU without slowing other apps. Set `MPX_AGENT_PRIORITY=normal` to turn that off.
Launch arguments skip MSYS path conversion, so `ccw "/mpx-skill"` keeps its slash; pass paths as
`C:/...`, not `/c/...`. Pi's shell shim still converts them; use `//skill:name` there.
Use `mpx launch-preview pi personal` to inspect without launching, or `pi --verbose` for expanded
startup details.

## Responses

Claude, Pi and Codex share [response guidance](content/instructions/shared/RESPONSE.md).
Look for 🧭 decisions, ⚠️ limitations and 👀 optional previews. The final `# HITL` section
lists outstanding questions and required actions in full; an update sent while background work
runs lists only what changed. Reply by number. Claude and Codex check the list at the end of a
turn and can request one correction.

## Native Codex

Run from the permanent MPX checkout. The installed links depend on this checkout.

```bash
pnpm build
mpx sync --codex-only --preview
mpx sync --codex-only
mpx status
```

MPX shares skills through `~/.agents/skills` and installs guidance and hooks per enrolled home.
Codex skills describe tasks for native agents. Execution and review use one independent
review across the selected areas. Sync retires MPX specialist links
and preserves local roles. Each profile keeps its own settings, plugins, credentials and memories.
Continue updating Codex and other desktop apps through their normal installers.
Use `$mpx-grill`, `$mpx-hitl` or `$mpx-mockup` in Codex. Project skills stay in the project.
Review new registrations in `/hooks` and start a fresh task. Ordinary `mpx sync` includes enrolled
Codex installations. The adapter preserves unrelated hooks and refuses conflicting files.

Use the system default in Orca to share local history with the desktop app. Map separate native
homes with optional `accounts.personal.codex` and `accounts.work.codex` paths in the user config.
Sign in through the relevant client. MPX never copies credentials or conversations between homes.

Start the packaged CLI in the existing worktree. Use `/statusline` for context and quota fields.
Finish the turn and quit the CLI before continuing in Desktop. To switch back, release the
desktop session and run `codex resume <thread-id>` from the same directory and account.
If another writer owns the task, wait for the release and retry before sending any text.
Isolated Orca terminals can share saved history even when they cannot share live control.

Check the permissions control in each desktop chat. For unattended work choose **Approve for me**
to route eligible requests to automatic review. A new chat can start with manual approvals even
when another chat uses automatic review. For a single CLI launch, use
`codex --sandbox workspace-write --ask-for-approval on-request -c approvals_reviewer=auto_review`
from the actual checkout. See [permission modes](https://learn.chatgpt.com/docs/permission-modes).

Alfred Control Center collects numbered HITL items. Use `$mpx-hitl` for
unstructured questions in a named thread. Run `node src/voice-inbox.ts mpx videoLab`
for a read-only [walking review](docs/plans/voice-inbox.md) across personal checkouts.
For an independent
review across providers, use a scoped file brief and the supervised worker flow in
[Orca](content/instructions/shared/ORCA.md). Keep live Claude arena updates in the publishing
account. Codex can review a local export without copying account data or taking over a terminal.

## Delivery skills

Use `/skill:mpx-<name>` in Pi or `/mpx-<name>` in Claude Code:

| Skill | Purpose |
| --- | --- |
| `execute` | Implement and verify an Issue; work projects stop at green CI with a draft PR/MR, personal projects continue through merge |
| `commit` | Commit locally |
| `commit-push` | Commit and push |
| `pr` | Create/update a draft PR/MR and monitor CI, including commit and push |
| `ship` | Merge in personal projects; work projects and `--no-auto-merge` stop at green CI |
| `playwright-test` | Standalone visual acceptance for `uncommitted`, `review:<id>`, or a feature description |

For `execute`, inline work commits and pushes without a PR unless project instructions route it
through one. `--no-tdd` skips creating tests,
not running existing tests; `--full-review` adds specialist reviews; `--no-auto-merge` leaves the PR/MR open.
Visual changes in `execute` and `batch-execute` also receive browser verification and a screenshot
gallery, even with `--no-tdd`. Representative screenshots are attached to the Issue and PR;
screenshots and temporary runners are never committed.

## Project configuration

Add `mpxconfig.json` to the repository root (linked worktrees share the main checkout's configuration):

```json
{
  "projectId": "example",
  "repository": { "provider": "gitlab", "remote": "origin" },
  "issues": { "provider": "kanbanflow", "metadata": { "boardId": "example" } },
  "packageManager": "pnpm",
  "packs": ["development"]
}
```

- Only `projectId` is required. Ordinary folders can use `{ "projectId": "personal/assets" }`.
- Repository providers: GitHub, GitLab, Gerrit. Issue providers: GitHub, KanbanFlow. Configure each
  independently when its workflows need it.
- `packs: []` disables MPX global packs, not native project/account resources.
- Optional `fast_checks` and `full_checks` arrays override discovered checks by category, including
  empty arrays. Entries look like `{ "command": "pnpm test", "cwd": "." }`, relative to the repository
  root. Full verification runs both; put only deferred checks in `full_checks`.
- `"connectors": true` makes every Claude launch in the project load claude.ai connectors, for
  places where `--connectors` cannot be passed, such as Orca automations.
- `"connectors": ["https://mcp.slack.com/*", "my_server"]` loads only the listed connectors, through
  Claude's `allowedMcpServers`. Entries are URL patterns (`claude mcp list` shows each connector's URL)
  or names of your own MCP servers. Once any URL pattern is listed, Claude matches remote servers by URL
  only, so list your own HTTP servers by URL pattern too. The project's `.mcp.json` servers and MPX agent servers are allowed
  automatically; plugin-provided MCP servers are unavailable. `--connectors` keeps the list, and a
  project-local Claude settings file can widen it.
- `"disabledSkills": ["mpx-execute", "mpx-grill"]` keeps those skills out of every Claude launch and
  resume in the project, as `skillOverrides` set to `off` merged into any `--settings` you pass. Pi
  launches ignore it. The Claude launch banner names the disabled skills and whether claude.ai
  connectors are on.

### Orca worktree setup

Each repository's Orca setup script runs `node "$MPX_PROJECTS/mpx/scripts/prepare-worktree.mjs"`,
which copies missing `.vscode`, `.cursor`, and `.local` files from the root checkout. To give every
worktree its own dev-server ports, pass the file and each port's root-checkout default:

```bash
node "$MPX_PROJECTS/mpx/scripts/prepare-worktree.mjs" --port-file .env.development.local \
  --port VITE_COMPONENTS_PORT=8100 --port VITE_DOCS_PORT=8101
```

Worktree slot _n_ gets `default + offset + 10n`, so defaults must be less than 10 apart. The lowest
slot not used by any checkout's port file wins; slot 0 stays with the root checkout. Set
`MPX_PORT_OFFSET` per machine, such as 1000 in a sandbox, so forwarded ports never collide with host
ones; `--port-offset` overrides it. A file that already sets one of the ports is left unchanged.

A repository's setup script can also copy gitignored files a worktree needs, such as
yoursafe-components' dev-server certificates (`config/ssh/local/{key,cert}.pem`) from
`$ORCA_ROOT_PATH`. In a sandbox, the root checkout holds a host-issued leaf certificate for
`localhost`, so no CA key enters the VM. Installed Orca and Orca Lab each keep their own copy of
every hook (`repos[]` and `projectHostSetups[]` in `profiles/local-default/orca-data.json`); keep
them identical. Change the running Orca through its `repo.update` RPC, and Orca Lab's file only
while it is closed.

On Windows, ESET quarantines Orca's launcher and `Orca.exe` as `Win64/Kryptik_AGen.ALF`. Only
path-scoped "any detection" exclusions on those exact paths keep them; name-scoped exclusions do
not. Add them before installing or copying a new launcher.

### Machine-local configuration

`$APPDATA/mpx/config.json` holds account roots, account domains, default packs, and local overrides.
A Claude account rooted at the default `~/.claude` launches without `CLAUDE_CONFIG_DIR`, so it
shares `~/.claude.json` and its credential identity with plain `claude`. To avoid committing project metadata, add:

```json
{
  "projectOverrides": [
    { "path": "${MPX_WORK}/example", "config": { "projectId": "example" } },
    { "path": "${MPX_AI_RETAINED}", "omitConfig": true }
  ]
}
```

Use either `config` or `omitConfig: true` (accept missing metadata). An existing `mpxconfig.json`
always takes precedence, even if invalid. Repository overrides cover linked worktrees; folder
overrides cover subfolders but not nested repositories.

For locations usable by either account, add an optional shared domain alongside the existing
`domains.personal` and `domains.work` arrays:

```json
{ "domains": { "personal": ["${MPX_PROJECTS}"], "work": ["${MPX_WORK}"], "shared": ["${MPX_AI_RETAINED}"] } }
```

Shared roots accept absolute paths or approved `MPX_*` expansions. They suppress only ownership
warnings (including for descendants); explicit personal/work ownership of the current path or
main checkout still takes precedence. Shared roots cannot duplicate personal/work roots. To also
accept missing project metadata, use a matching `projectOverrides` entry with `omitConfig: true`
as above; shared domains do not suppress project configuration warnings. Inspect the result with
`mpx project config <directory>`.

Claude loads claude.ai connectors only when launched with `--connectors`, or in a project whose
configuration sets `"connectors"` to `true` or a list.

### Generated outputs

- `MPX_AI_GENERATED`: saved media and the durable tutorial library.
- `MPX_AI_RETAINED`: retained non-project AI work, such as verification, backups, and imports; project plans and reports stay in their repository.
- `MPX_TEMP`: disposable scratch files; Claude launches use it unless `CLAUDE_CODE_TMPDIR` is set.
- `MPX_TEMP_EXTRA`: optional disposable roots on other drives, such as `D:\_temp` for large scratch
  data; separate several with the platform path delimiter (`;` on Windows).

Resolve roots from the environment, not hardcoded paths. After changing Windows user variables,
restart the terminal host so new sessions inherit them; existing processes retain their old values.
Changing a root does not migrate existing files. A shared domain removes MPX ownership warnings,
not native harness permissions or organizational data restrictions.

## Safety and troubleshooting

Pi and Claude Code own authentication, settings, and history; MPX does not copy credentials or
conversations between accounts. Orca owns worktrees, terminals, servers, and desktop notifications.
MPX safeguards prevent accidents; they are not a security sandbox. Forced recursive deletion is
allowed for generated and cache folders, children of the system temp, `MPX_TEMP`, and
`MPX_TEMP_EXTRA`, orphaned worktree leftovers, and `__screenshots__` folders git can restore.
Deletion targets must be literal paths or variables assigned a literal at the start of the command
(in PowerShell, by one earlier `$name = 'literal'`). A recursive deletion is also judged by where the
junctions and symbolic links on its path lead, and blocks when it would delete a link's target contents.
Commands inside `$(...)`, backticks, and
`<(...)` are inspected under the same rules. Inline `node -e`/`-p` and `python -c` scripts run unless
they delete files, spawn processes, or evaluate dynamic code; such work belongs in a script file.
A quoted heredoc (`<<'EOF'`) body is data, but the same rules check it when a shell, interpreter, or
database client reads it. PowerShell `$_` and other automatic variables are values unless invoked.
Every block names a safe alternative.

For agent Bash calls without `timeout`, MPX supplies a 120-second default through Pi's tool-call
hook. Explicit timeouts and native execution/settings remain unchanged; choose a longer timeout
for long operations. This does not guarantee descendant cleanup. See
[scope and limitations](extensions/README.md#agent-bash-timeout-default).

For migration and recovery, see [HANDOFF.md](migration/HANDOFF.md) and
[ACCOUNT_ROLLOUT.md](migration/ACCOUNT_ROLLOUT.md).
