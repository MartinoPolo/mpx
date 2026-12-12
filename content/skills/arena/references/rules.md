# Arena rules

How the page behaves and why. A change to the page that breaks one of these needs the curator's
agreement first.

## Modes

`ARENA.mode` picks how many people review; everything else, from the look to the keys, is shared.

- **team:** a curator prepares the draft, then colleagues vote on each line (the sections below).
- **solo:** one reviewer answers an agent's proposed changes. The phase stays prep and the page
  shows no seats, admin requests, people panel or "Open to the team". Lines and headings without an
  open suggestion start approved once, so the review asks only about what changed. Suggestions start
  folded behind Show, since the reviewer reads the line first; in team mode they start open because
  reviewing them is what colleagues are there for.
- A decision-only board (photos, mockups, options) uses the Decisions tab: options, a drag board
  for many items, and the curator's own answer.

## Design principles

- One product: new arena types reuse this page's look and components rather than a restyled copy.
- Controls never shift sideways: every line keeps its buttons in the same columns, hidden or shown,
  and text does not jump in size or position when a box starts editing.
- Colour follows the consequence, in every arena: deleting or dropping is always red, and where
  deletion is the proposed action its button is the solid primary one; keeping is green or neutral.
  A red keep or a green delete reads as the opposite action. A deleted or dropped line that stays
  visible has a red row; a line only proposed for deletion keeps a plain row with its text struck,
  so a red row always means the line is gone.
- Reworded is a saturated cool blue, apart from approved green in hue and lightness in both themes,
  and also carries a pencil, so the two states never rest on colour alone.
- Clicking a line's text edits it, with no intermediate step; undo and redo are header buttons as
  well as shortcuts.
- Progress counts every line and heading still to address; deleted lines never stall it.
- On touch screens every control is a target of about 40px reachable by tap, without hover or
  sideways scrolling: at phone width a row's text takes the first line and its controls the lines
  below.
- The page says what to review in it, and an open question says why it is asked.
- Lines show which source they come from and mark lines shared by several; conflicts between
  sources come in as options or suggestions rather than being settled silently. Fixes the curator
  already asked for are applied directly, never re-raised as suggestions.
- A suggestion shows as a change only on text the curator has already responded to, by approving
  or writing it. A first draft, or a line nobody has reviewed yet, carries the agent's wording as the
  line itself, edited in place, since a diff against unreviewed text tells the reviewer nothing.

## Why one curator

- One person curates each subject and the team critiques the result. Fully democratic drafting
  over an incoherent AI-made draft took a full day for a single file.
- One artifact per subject and round; a finished round stays untouched as the record.
- During a round, line text lives in the page database, so admin edits persist without
  republishing; the round starts from and syncs back to its source in git.

## Roles and phases

- **Admin:** the artifact owner by default. Someone else requests admin from the page; the owner
  approves and can take it back. Line text, phase and decisions are writable by Editors only, so
  handing admin to a colleague means sharing the artifact with them as an Editor.
- **Prep:** the admin approves (green), edits in place, adds, reorders and deletes lines; deletion
  exists only here. Shift+Enter while editing breaks a line, and leaving the box turns each piece
  into its own line below, so a long sentence becomes items voted on separately; a fenced block
  never splits. Tab nests a line as a sub-bullet of the one above, Shift+Tab un-nests it; nesting
  keeps the votes. Each line and heading is approved on its own. The + under a hovered or focused
  line adds lines after it, and stays shown on touch screens. Colleagues see a read-only draft under
  a red "work in progress" banner.
- **Open to team:** the admin's approval counts as one keep vote and silence accepts a line, so
  nobody waits for others. Any drop or reword opens the line; it settles when one option has more
  than 66% of the votes ("don't care" is optional and not counted). Reasons are optional. A heading
  is voted on like a line, and a heading the team drops takes its section with it.
- The admin can return to prep, decide stalemated lines and mark lines or sections that need a
  closer look; the mark does not change the settle rule.

## Votes

- Others' votes and notes stay hidden until you have voted on every line of a section, or reveal
  the section or file. Vote counts and open lines always show.
- Editing a line's text resets the other votes on it. Lines the team rejects collapse into a
  "Removed" list per section, with undo.
- **Resolved file:** automatic when no line is open, every line has a vote from someone other than
  the admin, and two colleagues each voted on more than 10% of the lines (at least 3); the admin
  can also resolve manually. Later votes become follow-ups.

## Keyboard

- Lines work like a spreadsheet with a text editor in each cell: a focused row navigates, its box
  edits. Hidden rows are skipped.
- One keymap for every mode, so a reviewer never relearns it. On a focused row ↑/↓ move and Enter
  or F2 edits; on a line with a shown suggestion it opens the suggested wording, or keeps the line
  when the suggestion deletes it. Delete deletes in prep, confirming a proposed deletion, and drops
  while voting, on the first press since Ctrl+Z undoes it; on a dropped line, or one in a Removed
  list, it restores it. W marks the line for a closer look and Alt+↑/↓ moves it, for the admin. A
  opens the note for the agent, or a colleague's team note. On a line with a shown suggestion, 1, 2,
  3… accept that variant. Ctrl+Z and Ctrl+Y undo and redo.
  Approving and the other votes are Enter in the box or the row's buttons. A vote, approval or
  deletion moves on to the next row.
- In a box, Enter accepts what the box shows, changed or not, and focuses the next row: pressing
  Enter after editing means the wording is final, so it needs no separate click. ↑ on the first
  visual line and ↓ on the last continue editing the neighbouring line at the same column and accept
  nothing. Esc drops the typing. Under a folded suggestion, Enter also keeps the line over it.
- A suggestion's own wording is also accepted with Enter; notes keep Ctrl+Enter because they are
  prose of several lines.

## Notes

- Team notes: anyone taking part discusses a line, a decision card or a whole file in notes of any
  length; line notes follow the hiding rule above, decision and file notes always show. Only the
  author deletes a note.
- Notes for the agent: only the admin writes and sees them, in a blue "For the agent" box. The agent
  answers each and marks it done; the admin can reopen it. Tabs and the header count the open ones.

## File links

- The tab strip puts Decisions and Sources on their own row, then skills (paths ending in
  `SKILL.md`) and shared files in two labelled bands, the shared band tinted with lighter tabs, so
  the two kinds of file never mix.
- A file tab's bottom edge is its progress meter and a pill counts the lines still to approve in
  prep or still open while voting; the file header repeats both as a wide bar with the count
  written out. A fully approved file in prep, or a resolved one while voting, turns its tab green
  with a check, and its whole view green with a done chip in the header. Orange marks the selected
  file in every state.
- A skill's folder and tab title follow the `name:` line of its frontmatter, without the prefixes
  offered in the `d.prefix` decision, so editing that line renames the skill. For the admin the
  title in the file header is a field that edits that line, keeping its prefix, with the same
  history, undo and vote resets; it does not approve the line. Others read the title as text.
- A file uses another when one of its lines names the other's full path. Links are read from the
  line text on every change and never stored, so editing a line rewires them.
- Paths in lines open the named file. A used file's header lists who uses it, each opening the line
  that names it, and who reaches it through another file. Hovering or keyboard-focusing a tab lights
  the files it uses and that use it, dashed when only through another file; phones rely on the
  header list.
- Every file tab and header estimates the file's tokens as characters ÷ 4 (±20%, always shown with
  "≈"), from the text it would be generated with, unsettled lines as currently worded; the page
  cannot reach a tokenizer. A skill's estimate is its whole `SKILL.md` with inlined parts; its
  header adds the frontmatter as always loaded and the range of the reference files it names,
  which an agent opens only when needed. A shared file's header says how many skills inline or
  open it.

## Shared parts

- A file under `shared/` is a part that the build inlines wherever a skill includes it, so a skill
  in the arena reads as it will be installed. A section with `include` shows the part's own lines
  in place, inside a tinted block headed by the part's path and, smaller, the other files including
  it: an edit there changes every one of them. The preview marks inlined lines the same way.
- A part has no title of its own, and a file whose only heading repeats its title drops that
  heading, since neither helps the model.
- The preview shows each file's source. Bold, emphasis, code and headings are styled in place and
  their markers stay, dimmed, so what is read is still what the file holds.
- Including a part counts as using it, for the header list and the lit tabs. Its lines count
  toward the part's progress, not the including file's.

## Plain files

- Every line of a file is a bullet, and the page adds the dash, because skills and instructions
  are lists. A file marked `plain` is prose with its own shape, such as a glossary: its lines are
  written out exactly as typed, so the box and the generated file show the same dash once.
- In a plain file a nested line continues the line above without a bullet, and a line that is not
  a list item becomes a paragraph, set apart by blank lines. Typed and pasted rows keep their list
  markers; indentation alone nests them.

## Code hosts

- One source builds the workflow skills once per code host. A line with a host (GitLab or Gerrit)
  goes only into that host's build; a line without one is shared.
- A run of consecutive host lines is a split block: GitLab lines in a purple left column, Gerrit
  lines in a teal right column, each in its order, with "No … line" on an empty side. Each line keeps
  all its controls and is voted on alone, so the curator approves each host's wording side by side.
  Phones stack the columns, GitLab first. A shared part's host lines split the same way in place;
  outside a block, as in the Removed list or a compare, a host line carries its host's tag.
- In prep the admin sets a line's host in its notes panel. "Split by host" makes a shared line the
  GitLab side and adds a Gerrit copy right after it, approved when the original was; a column's plus
  adds lines with that column's host to the block. A host change is logged and undone like any edit
  but keeps the votes, like nesting, since the text voted on is unchanged. Alt+↑/↓ moves a host line
  past the other column's lines and a shared line past a whole block, so every move shows.
- Tabs and headers of files with host lines count their shared, GitLab-only and Gerrit-only lines;
  a summary beside Sources totals them, a part counted once, and opens a table per file.
- The preview, copies, downloads and token estimates follow a GitLab | Gerrit toggle each viewer
  keeps; a header whose two builds differ shows both estimates, and the JSON export holds both builds.
- Versions keep the host, so compare shows a host change. Progress, settling and resolving treat
  host lines like any other line.

## History

- Every change is logged and visible to everyone. Each person undoes and redoes their own changes
  (header buttons, Ctrl+Z); the admin can also undo anyone's draft changes. Votes are undone only
  by their author, and sealed votes show in the log without their pick.

## Decisions and suggestions

- Structural choices live on a Decisions tab as radio buttons, or checkboxes where a decision allows
  several picks. Everyone sees every option, the unpicked ones as legible as the pick; only the
  admin changes picks. Pros, cons and how other products do it (with source links) show while a
  decision is open and sit behind an info toggle once it is decided. A choice between states for
  many items is a drag board. Fixed options rarely say it all, so the admin also answers in their
  own words, beside a pick or alone, shown as text and edited behind a pencil; a settled decision
  without options is a plain statement.
- Lines that follow from a decision, or one of its options, link to it. A line written for picks
  that no longer hold is a red conflict, counted on its tab and the Decisions tab. A line written
  while the decision was open, or before its answer or board was reworded, gets a quieter dashed
  recheck mark on the line only. The admin approving, deciding or rewording the line after the
  change settles a recheck; "Still fits" settles either kind, one line at a time or all at once.
  Only real conflicts are red because a red mark on every reworded decision buried them.
- While voting is open, colleagues propose a change to a decision on its card, seeing first what
  follows from it; the admin accepts or dismisses each proposal.
- Suggestions sit on the line they change: the line keeps a plain row with what goes struck, a
  single variant is a green row showing what comes, with its own Accept, and a solid badge names the
  confidence. Two or more variants sit side by side as green columns, styled like a split host
  block, each with its author, its number and its own Accept, so the curator compares the wordings
  at a glance; phones stack them in order. A variant names its `author`; a Claude or OpenAI model
  gets its provider's mark, so the curator sees which model wrote which wording. Clicking a
  variant's text opens a blue row for the admin's own version, diffed against that variant; the
  variants keep their Accept beside it. Keep leaves the line as it is. Accepting approves the line
  for the admin and carries no warning mark. A decided line keeps a sparkle button that reopens its
  suggestion and restores the text from before, while the text is unchanged. Lines the draft
  removed stay restorable in a per-file list.
- A version is a frozen snapshot of every file's text in `versions/v<n>`, frozen by the admin's
  button or by an agent before and after each batch, so the admin's edits and an agent's never share
  one version. Snapshots rather than replayed history, because undone entries and concurrent writes
  make a replay unreliable. Compare shows any two versions, or one and now, line against line across
  files; each change names who made it, from the history, else whoever froze the later version.
- A Sources tab lists every input considered, from the database document `content/sources`.
