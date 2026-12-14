# Reviewing past sessions: retro, unfinished work and forgotten work

The checkpoint of the walking review of 2026-12-14. The lasting choices are in
[DECISIONS.md](../../DECISIONS.md) ("Three skills answer three questions about past sessions");
this file lists what is still to build and is deleted when the last line is done.

## Decided

- **Three skills, old invocations kept.** `/mpx-retro` (recurring friction in the agents'
  environment), `/mpx-session-triage` (Unfinished work: what closed sessions still list) and
  `/mpx-forgotten-work` (commitments against delivered evidence, also after a session looks
  resolved). No team rollout.
- **One review inbox.** Findings wait under `$MPX_AI_RETAINED/review-inbox/` for a decision on each;
  nothing is filed, fixed, resumed or launched before that decision or an approved batch.
- **Session states in the app.** Open, Closed, Resolved and Archived; Parked retires after its
  points are harvested; nothing changes state by age.
- **Weekly brief.** Generated automatically with the audit at generation, the first run seven days,
  the Agents chapter in three tabs.
- **One shared session launcher** with flat provider and account choices and shared usage.

## To build

- [ ] The review inbox in the Control Center, owned by the app and answered through Decision Arenas
      ([#265](https://github.com/MartinoPolo/alfred-control-center/issues/265)):
      [alfred-control-center#272](https://github.com/MartinoPolo/alfred-control-center/issues/272).
      The weekly brief already lists the inbox in the Agents chapter's three tabs and writes a
      processed decision back at its next build. Then an unfinished finding can be approved for a
      resume in the brief, where it offers only Seen today, and the weekly retro's judged findings
      enter the inbox too.
- [ ] The four session states:
      [alfred-control-center#273](https://github.com/MartinoPolo/alfred-control-center/issues/273).
      The HITL list reads them, archives a resolved session on a clean audit and returns one with a
      confirmed omission to Closed, and the parked sessions' points are in the inbox. Still to
      build: the audit's queue of resolved sessions that no audit window reaches, Parked's
      retirement, and the states on the Sessions screen and in the brief. Then `session-triage`
      drops its handling of parked sessions.
- [ ] The weekly brief's coverage. The Orca automation `Weekly brief` runs on Mondays on personal
      Claude. Open: which days a morning run covers, whether a personal run may judge work
      projects' sessions, and the projects one run leaves out, whose sessions no later window
      reaches (the same queue as in #273).
- [ ] The shared session launcher:
      [alfred-control-center#275](https://github.com/MartinoPolo/alfred-control-center/issues/275).
      Every place that starts a session shows one menu of five launchers per repository, with a
      pin, the last start and a refusal where a repository does not allow one, and the core reads
      each subscription's usage (`GET /api/launch-usage`, Pi's from the footer's
      `pi-usage-<account>.json`) with a rule that suggests a launcher with more room. Still to
      build: the usage and the suggestion in the menu, and Orca launch profiles with the native
      Codex work mapping. Then `retro` and `session-triage` start their sessions through it.
- [ ] A `decision-arena` skill hand-over of the inbox, once #265 ships its contract.
