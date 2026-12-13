---
name: mockup
description: 'Create a working HTML mockup from a request or brief. Generate alternatives when requested.'
metadata:
  author: MartinoPolo
  version: '0.3'
  category: design
  mpx:
    schemaVersion: 1
    skillPacks: [development]
    defaultExposure: explicit-only
---

# Mockup

Make one polished, interactive HTML mockup by default. A leading number requests that many
alternatives. For example, `{{MPX_SKILL_COMMAND}}mockup 3 settings-panel` requests three.

## Find the task

- Use the user's request and any `designs/<component>/DESIGN_BRIEF_<COMPONENT>.md`. For an inline
  request without a brief, record the goal, constraints and states there for later refinement.
- Without a target, use the next brief without variants. `all` selects every such brief.
- Inspect the actual surrounding UI, reusable components, styles, tokens and available
  `designs/DESIGN_SYSTEM.md`. Preserve existing chrome and working conventions. When starting fresh,
  choose a coherent visual direction grounded in the audience and main task.

## Create

Write `designs/<component>/variants/variant-a.html` directly. Keep each variant self-contained,
linking `../../tokens.css` if present. Avoid installing dependencies or changing production code.
Include realistic content and working primary interactions. Make states visibly distinct, retain
keyboard access and focus, and use `{{MPX_SKILL_PREFIX}}ui-motion` for motion.

For alternatives, vary how the user completes the task through layout, hierarchy or interaction.
Keep the requirements and visual language consistent. Assign each `mpx-ui-variant-generator` a
distinct direction and exact `variant-<letter>.html` path. Supply the requirements, surrounding
context, shared style and HTML contract. Use independent native agents where available, or create
the variants directly. Keep existing work unless the user requested revisions to it.

## Verify and present

Open each mockup in an available browser. Inspect desktop and narrow layouts, exercise the main
flow and keyboard navigation, and fix issues before presenting. Report any unverified behavior.
Link each variant with its letter and distinguishing idea. For alternatives, recommend one and
explain the trade-off. Refine the chosen design with
`{{MPX_SKILL_COMMAND}}design-refine <variant-letter> <requirements>`.
