# MPX decisions

Durable choices and their rationale, not implementation status or session history. Repository
conventions belong in `AGENTS.md`; rollout evidence and recovery belong in `migration/`.

## Product boundary

- **Use native harnesses, not replacements.** Pi and Claude Code own authentication, model settings,
  packages, transcripts, and interaction semantics so accounts remain usable without MPX.
- **Keep MPX stateless and Orca operational.** Orca owns worktrees, terminals, server visibility,
  orchestration status, and desktop attention. MPX may emit thin status events, but has no daemon,
  credential router, session or port registry, worktree service, or competing notification writer.
  Orca's setup script may ask `prepare-worktree.mjs` for per-worktree dev ports; the slot is derived
  from sibling worktrees' own port files at setup time and never recorded elsewhere. The Claude
  Stop hook keeps a per-session ledger of open HITL items in the temp directory and mirrors it to
  `questions.md` in the session's folder beside the transcript: both restate what the transcript
  already holds and are never an authority.
  The one exception to "no daemon" is a one-shot waiter per Claude session stopped by a usage
  limit: Claude's built-in wait does not start in Remote Control sessions or notification-started
  turns, so the `StopFailure` hook waits for the reset and types a continue prompt through
  `orca terminal send`. It exits after one attempt and keeps only a per-session temp file.
- **Hold heavy jobs back only while the computer is full.** `mpx heavy` has no job cap, never stops a
  running job, and starts the command whenever its own check fails. It counts what programs may still
  reserve besides free memory, because running out of that crashes the computer first. Jobs see each
  other through one temp file per living process, so there is no queue to own.
- **Keep independently chosen utilities independent.** MPX installation and retirement must not
  uninstall user utilities or absorb their state; ownership does not follow functional overlap.
- **Support Git Bash as the Windows shell contract.** Preserve shell identity so native hooks run
  with their configured syntax.

## Content and discovery

- **Author once and compile deterministic projections.** `content/` is canonical; ignored `dist/`
  is reproducible output, avoiding independently maintained harness copies and generated review churn.
- **Start the launcher and Claude hooks from bundles.** Loading each source module separately is slow
  where antivirus scans every open, and hooks run on every prompt and tool call. `bin/run.mjs` falls back
  to source whenever a bundle is missing or older than `src/`, so a pull without a build never runs old code.
- **Build self-contained skill bundles.** Copy dependencies and rewrite links into each bundle;
  use native skill-relative references rather than symlinks or MPX environment expansion internally.
- **Inline essential instructions at compile time.** Explicit includes, including transitive
  dependencies, supply concise behavior to skills and especially agents. Defer optional workflows
  and large references to skill-local files; accept small repeated fragments over runtime deduplication.
- **Share instructions only when reuse justifies indirection.** Require more than two distinct
  consumers and a clear benefit; otherwise inline behavior or retain a private conditional reference.
- **Share one writing standard across creation and auditing.** Keep instruction-design guidance in
  `WRITING_FOR_AGENTS.md`; artifact-specific requirements belong in their creation and audit workflows.
  This keeps the criteria aligned without loading overlapping authoring policies.
- **Keep discovery mechanics with the explorer.** Global agent guidance states only delegation
  essentials; native harnesses supply resource resolution and delegation mechanics. Model and effort
  defaults belong in structured agent metadata and runtime mappings, not repeated policy tables.
- **Ground external APIs in cloned source, then public docs.** No documentation MCP: Context7 went
  unused and was removed, so agents read a matching clone under `MPX_CLONED` first.
- **Use packs for relevance, not security.** Repository selection adds MPX resources through native
  discovery without suppressing native account, package, or project resources or mutating account-wide
  links. An empty selection disables only MPX global packs.
- **Respect project ownership and native precedence.** Project resources may override globals;
  resolve collisions through provenance and explicit comparison, never blanket deletion or disabling.
  Reserve `mpx-` for MPX-owned skills and agents, and use project-owned names for new project skills.
- **Propagate selected packs to subagents.** Parent and child sessions need the same effective
  workflow vocabulary, so MPX offers the selected pack roots to child discovery rather than patching
  the subagent runner.
- **Deliver each instruction once, scoped natively.** Claude imports shared `AGENTS.md` through the
  account `CLAUDE.md`, which also reaches subagents; the SessionStart hook adds only machine roots,
  a restart instruction after compaction, and a warning when the project's packs are not loaded.
  Compaction guidance goes to the summarizer itself (Claude PreCompact stdout, Pi custom
  instructions), after the user's own `/compact` text.
  Guided compaction replaces the archived handoff skill, whose manual `HANDOFF.md` went stale and
  lost workflow state.
  File-specific rules declare Claude `paths` alongside `applyTo`.
- **Split UI guidance into a path-scoped rule and a values skill.** A short global rule states
  principles whenever UI files are touched, because quick edits rarely invoke a skill; the
  model-invoked skill holds values and patterns, and project tokens own the numbers. Design-stage
  skills point to that skill rather than restating values.

## Execution and delivery

- **Keep analysis and acceptance with main.** One bounded executor owns implementation and meaningful
  test design; a separate advanced simplifier makes a scoped behavior-preserving pass. Fresh repair
  executors inspect current files rather than inherit stale implementation context. Main evaluates
  check/review findings directly; CI investigation belongs to the bounded repair rather than a
  mandatory analysis stage.
- **Verify stable source.** Formatting may write and finishes before parallel checks/review. Project
  check overrides precede deterministic discovery; unresolved discovery goes to the checker.
- **Separate shipping from repair.** One standard-class shipper owns delivery; main evaluates failures
  and authorizes repairs under a shared attempt budget that survives continuation.
- **Make delivery intent explicit.** Finished work is committed and pushed without asking. The
  project path, not the account, decides the rest: personal projects (`MPX_PROJECTS`) merge
  autonomously once verified; work projects (`MPX_WORK`) stop at a draft PR/MR and never merge;
  Verotel keeps its own Gerrit workflow. `pr` publishes a draft for human-controlled readiness.
  Post-merge base updates are manual so checkout-availability prompts cannot block completed delivery.
- **Treat tests as evidence of requirements.** New acceptance criteria take priority over obsolete
  tests. `--no-tdd` excludes test creation during implementation, not existing verification.
  Content tests cover compiler transformations, metadata, paths, and executable behavior—not authored
  instruction wording or prose snapshots, which must remain freely editable.
- **Separate visual acceptance from persisted E2E coverage.** Visual changes receive a one-time
  raw-Playwright check against the latest requirements and a user-facing screenshot gallery. One
  standard-class verifier captures and inspects evidence to avoid duplicate context and handoffs;
  escalate only ambiguous visual reasoning. Passing E2E tests does not establish visual acceptance.
  Representative final screenshots are attached to the Issue and PR as evidence, never committed.
- **Look back through a model-free digest and judge only the candidates.** `retro` and
  `forgotten-work` read session history only through the Alfred control center's
  `brief:retro-signals` and `brief:agreed-points`, which own transcript parsing. Explorers list
  points and their traces; the session's own model judges only what has no certain trace.
- **Three skills answer three questions about past sessions, and one review inbox holds their
  findings.** `retro` finds recurring friction in the agents' environment. `session-triage`
  (Unfinished work) finds the questions, tasks and promises closed sessions still list.
  `forgotten-work` compares commitments with delivered evidence, also after a session looks
  resolved. Each hands its findings to `$MPX_AI_RETAINED/review-inbox/` through `review-inbox.mjs`,
  which keeps a decision across runs, keeps the reports and records the audit's checkpoints and
  gaps; a session is audited again once a finding that names it is done. Nothing is filed, fixed, resumed or launched before the user decides that finding or
  approves the batch: a retro's repair sessions are fresh, one per owning repository; unfinished
  sessions resume per repository with their original account and harness.
- **The weekly brief shows the review inbox and writes its decisions back.** At generation the
  forgotten-work audit runs for the look-back window, then `weekly-brief.mjs` lists the inbox's
  pending findings in the Agents chapter's three lists without a model. A decision the app has
  processed for a finding is recorded in the inbox at the next build, so the brief, a voice review
  and the skills share one state. Only a retro finding the inbox recommends carries a suggested
  choice.
- **A fix nobody asked for is merged by a script, not by an agent's judgement.** When the user lets
  the weekly run build small fixes alone, `small-fix.mjs` measures before and after with one command
  and is the only way such a fix is merged. `small-fix-rules.mjs` lists the files it may change, the
  reading and counting parts of the agents' own tools. Instructions, settings, interface text, costs, other projects and work wait
  for the user, and every finding taken counts toward the weekly limit, built or not.
- **A scheduled weekly brief is bounded by the skill, not by the scheduler.** `start.mjs` refuses a
  second run of a week while one is under way, and the schedule's precheck (`precheck.mjs`) also
  skips the day a run already wrote its document; a run started by hand is never asked, since it
  replaces the week's document on purpose. A missed week is not rerun: the next window follows the
  latest brief, within the app's longest weekly window. One run audits a bounded number of projects
  and names the rest, and its headless sessions drop API credentials from their environment, so a
  run costs subscription usage only.
- **Work sessions are judged on the work account.** The weekly brief runs on personal Claude, so
  `work-projects.mjs` splits its digests and retro excerpts by the launcher rule (a folder under
  `MPX_WORK` is work) and hands the work part to one headless work Claude session, as the work
  calendar is read. The personal session reads only that session's judged answer; when it fails,
  the brief is written and reports the work projects as a gap.
- **Resolve a session only on verified completion.** `session-triage` marks a closed session
  resolved only through the Alfred control center's HITL routes, so every mark shows on its page
  and Restore takes it back, and only when every known obligation is verified against the default
  branch or settled by the user. Age, a closed terminal and a celebrating reply are no evidence;
  nothing expires by itself and nothing is parked. Needs you is never touched.

## Configuration and accounts

- **Separate account configuration from project metadata.** User configuration owns native roots,
  domain roots, defaults, and executables; repository manifests own project identity and integrations.
- **Determine account ownership independently of manifests.** Recursive account domains identify
  personal and work locations. Mismatches are overridable warnings, and launch warnings require
  acknowledgement before a fullscreen UI can hide them. A work account reaching personal locations
  is the user's deliberate launch, so that warning is displayed without acknowledgement. Agents start
  work-account workers there only when the user asks for it for that task.
- **Keep exceptional project metadata machine-local.** Explicit user overrides may supply missing
  metadata or accept its absence; repository manifests remain authoritative. Avoid parent-manifest
  inheritance because it can route unrelated repositories through the wrong providers.
- **Keep repository and Issue providers independent.** Route each operation through its configured
  provider rather than infer the Issue tracker from the Git host.
- **Use documented machine-root variables for personal paths.** Inject only allowlisted, available
  roots so shared content stays portable.
- **Preserve native profiles in place.** Account sharing is not isolation; installation and recovery
  may change only owned resources, not replace credentials, settings, histories, or unrelated packages.
- **Let Claude own its permission mode.** Orca's Manual option omits bypass flags without overriding
  native mode. Preserve explicit native settings and initialize only an absent default.
- **Fail visibly on invalid routing.** Report missing roots, unavailable packs, model substitution,
  and unknown resume metadata instead of guessing.

## Runtime and safeguards

- **Keep Pi package patches local.** Patches in `patches/` are not offered upstream; rebase them only
  when an update is needed, keeping just what upstream still lacks.
- **Resume native sessions, not imported copies.** Native transcripts are authoritative; restore the
  exact harness, account, working directory, session, model, and recoverable effort. Unknown values
  require an explicit override.
- **Share safeguard policy, not native presentation.** Claude hooks and Pi operations use common
  policy while retaining their native denial and result semantics.
- **Keep formatting project-owned and bounded.** Run only configured, installed formatters on the
  edited file; no downloads, lint autofixes, staging, or rollback of a successful agent edit.
- **Block clear destructive accidents and unsafe Git mutations.** Dangerous-command findings and
  inability to inspect the affected shell command fail closed; this bounded policy is not a sandbox.
- **Block inline scripts only where they delete data.** A script file, the alternative, runs
  uninspected, so `python -c`, `node -e` and interpreter heredocs block only for recursive deletion,
  a spawned destructive command, or destructive SQL through a database API.
- **Enforce the actual package manager independently of MPX configuration.** Resolve command
  directories statically; warn on ambiguous transitions rather than apply a potentially wrong manager.
- **Scan staged additions for high-confidence secrets.** Confirmed findings block even with
  `--no-verify`. A scan that exceeds its size or time limit warns and permits without claiming a
  clean result, since large legitimate commits hit those limits; a git error during the scan, or a
  commit whose repository cannot be resolved, blocks and names the cause, since it is fixable. A
  commit after literal `git add` in the same call is scanned on a copy of the index with that
  staging replayed, and on the current index, since the add can be skipped. Steps that add no content may also precede it; any other
  change blocks, because its result cannot be known in advance. Literal heredocs are data, so a
  heredoc message keeps a commit scannable, unless `cat` or `echo` pipes them into anything but
  `git commit`; a commit the shell parser cannot reach, such as one in a loop, group, wrapper or
  heredoc run as code, blocks. Commands after the last commit cannot change
  what it records and are not required to be inspectable.
- **Keep Fallow opt-in and project-owned.** Before push, a valid failing verdict blocks; missing or
  broken tooling warns and permits. Never download tooling or use an ambient global copy. Staging,
  committing and fetching in the same call leave the audited changes as they are, so they may
  precede the push.
- **Leave verification policy to projects.** Global hooks do not guess or run repository checks,
  PR lookups, or commit-message policy.

## User interface

- **Keep reporting links in native presentation instructions.** Inline link guidance in Pi's
  appended system instructions and Claude's output style, not general agent guidance or a deferred
  shared document.
- **Show the user every open item without the agent repeating it.** Questions and to-dos keep one
  session-wide number until closed, because per-message numbering made answers ambiguous. In Claude
  an item is written in full once; the message that ends a run accounts for the others by title,
  and the Stop hook prints their full wording below it and keeps it in the questions file linked
  from the status line. Full restatements in every message buried the answer, and wake-ups from
  background work buried the questions, so wake-up messages carry no section unless they raise or
  close an item. The hook refuses a final message that drops, renames, or renumbers an open item,
  since instructions alone did not hold. Pi has no such hook and restates items in full. Readers
  such as Alfred Control Center identify an item by session and number and need no marker in the
  text.

- **Route media and option decisions to Decision Arenas.** The `decision-arena` skill lives in the
  Yoursafe skills repository (`skills/personal/martas/decision-arena`), installed globally with
  `npx skills`. It hands sounds, photos, videos and mockups to Alfred Control Center, which owns the
  arena contract and the send path (its DECISIONS.md, "Decision Arenas"); the skill's script writes
  and validates the file so agents never read the schema. Instruction arenas keep line-by-line team
  voting.

- **Prefer native UI and tools.** MPX adds thin presentation and lifecycle data without replacing
  native tool rendering, questions, MCP, web tools, shortcuts, or transcript semantics.
- **Keep status displays compact and operational.** Default the Pi footer to its expanded operational
  summary with collapsed child history; retain a one-line identity, context, and quota mode and put
  optional bounded child details behind expansion.
  Configure upstream agent widgets off so one lifecycle-driven live display owns active agents and
  disappears when idle. Omit unavailable prices, parent cumulative token totals, ports, branch-state
  counts, and shortcut hints. Claude's status line keeps three rows (identity and folder; model,
  effort, context, and compaction count; quota) plus one tasks-panel row while agents run. Its
  renderers own presentation and bounded local caches only: no network, background refreshers,
  merge-request or cost display, or generated editor launchers; locations use native file links.
- **Use native account quota data without reading credential files.** Bounded selected-account
  requests and response headers may update usage; missing data stays explicit and never blocks work.
  The Pi footer republishes each `openai-codex` observation for `personal` and `work` as
  `pi-usage-<account>.json` in the system temp folder (`src/pi-usage-file.ts`), shaped like
  `status.json` quota so other apps read Pi usage without credentials. It holds only the five-hour and
  weekly windows and the observation time, never a token, account id, or session content.
- **Aggregate activity before reporting completion.** A parent waiting for children or follow-up work
  is still working; child completion must not trigger whole-session attention. Orca owns stopped
  notifications, with no separate suppression requirement for manual cancellation.

## Documentation and lifecycle

- **Separate rationale, conventions, and state.** `README.md` explains use, `AGENTS.md` governs
  repository work, this file records lasting choices, and `migration/` holds rollout and recovery.
- **Keep project-document guidance with its workflows.** Setup shares a minimal initialization
  contract for context and decisions; add sections only for substantive content, not placeholders.
  Editing skills carry their own confirmation and preservation boundaries. Avoid a separate strategy
  layer, mandatory decision dates, and arbitrary document-length targets.
- **Keep design-stage contracts with their skills.** Each stage owns its artifact and gate rules;
  HTML-producing stages carry concise rendering requirements and pass them explicitly to delegates.
  This avoids loading unrelated pipeline policy while preserving project style and approval gates.
- **Retire dependencies before artifacts.** Preserve dirty state, histories, and recovery material
  until active consumers are disconnected and restart/recovery checks pass. Publication, archival,
  renaming, and deletion require explicit action rather than installation side effects.
- **Keep one active MPX implementation.** Preserve accepted capabilities when replacing an
  implementation, but do not retain active legacy launchers, fallback runtimes, or discoverable legacy
  resources. Native account data and protected offline recovery artifacts remain separate.
