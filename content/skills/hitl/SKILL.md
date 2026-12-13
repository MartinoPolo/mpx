---
name: hitl
description:
  'Re-surfaces everything unresolved that needs the user (questions, to-dos, reviews) from a long
  session in full original context with visual evidence'
argument-hint: '[since <message or time>] [session ID or path]'
triggers:
  surface all open questions; what needs my decision; full questions again
metadata:
  author: MartinoPolo
  version: '1.0'
  category: project-management
  mpx:
    schemaVersion: 1
    skillPacks: [development]
    defaultExposure: name-only
---

# HITL

In long sessions with sub-agents, every relay rephrases and shortens open questions and compaction
shortens them again, so the user returns to terse questions they cannot answer. Produce the
opposite: every open item written so someone who never saw the thread can decide it in seconds,
with its evidence at hand.

## 1. Read the originals

- Source: the current session up to the latest user message; with `since`, from that point; with a
  session ID or path, that session. Read only sessions the user names.
- Read original messages through native thread history or the specified transcript. Page back to
  the requested boundary. A summary can locate evidence but cannot establish what was answered.
  Also read relevant review indexes, question logs, plans and reports.
- For large transcripts, `mpx-explorer` children locate candidates and return verbatim excerpts;
  the parent classifies.

## 2. Collect and reconcile

Collect every question, decision or permission request; step only the user can do; video, image,
Claude artifact, mockup, demo or file offered for review and not yet reviewed; unfulfilled user request; and decision the agent made on
the user's behalf that the user should check. Start from each item's earliest full wording plus
later expansions, never the shortest restatement.

- Drop an item only with evidence: a later answer, rejection or superseding decision. Keep deferred
  items ("later", "show me first") and the open part of partial answers.
- Check to-dos against the current state (files, commits, renders, Issues), not the transcript.
- Re-derive every recommendation from the current state and look at the visual results yourself
  before recommending; a stale or unchecked recommendation is worse than none.

## 3. Prepare visual aid

Every decision that depends on how something looks gets a picture or clip. For a batch of similar
results to check (for example many fixes of one kind), show a few representative examples, the
worst case included, and state how many they stand for; never produce one capture per item.

- Link every unreviewed video, image, artifact and mockup the session offered from each open item
  it informs; one that informs none becomes a review to-do.
- Confirm each file exists and shows the current state. When options compare visually and no single
  comparison exists, compose one, stacked and labelled with the option letters.
- Make evidence readable on a phone. Embed images or clips in the current chat where supported.
  With Claude Remote Control, use SendUserFile for media before linking it. Link pages directly.
  Use large labels, at most 1080 px width and at most three stacked panels. If media is only
  available locally, say so. Never upload private evidence to make a link work.

## 4. Present

Open with 2 to 10 bullets summarizing what the session has done so far, so the user can recall it
before answering. End with `# HITL`. Write every open item in full under `## ❓ Questions` for
decisions and permissions or `## 🛠️ To do` for manual steps and reviews. Omit empty sections.
Each item keeps its session number. Where
earlier rounds reused a number, the later item takes the next unused one. Each item:

```markdown
1. 🛑 **Short title:** the question in at most two lines, readable without the thread.
   Context, only what the decision needs: where (time code, screen, file), what happens now,
   quoted original wording, a plain explanation of unfamiliar terms.
   🖼️ [still.jpg](…) · 🎬 [clip.mp4](…) · 🔶 [artifact](…) · 🎨 [mockup.html](…)

   - **A.** every option in full with its visible consequence and cost.
   - **B.** …

   👉 rec: the pick and its deciding reason.
```

- Every question has a recommendation and every option is written out; never point to a file
  instead of listing the options.
- Evidence icons mark only evidence links: 🖼️ image, 🎬 video, 📄 document, 🔶 Claude artifact,
  🎨 mockup; one evidence line per item, no other new icons.
- Decisions the agent already made go in To do as "check", with the evidence.
- Name items dropped as resolved in the `Closed:` line with the answer that closed each.

Done means every candidate is presented or listed as dropped with evidence, every option is written
out, and every referenced file exists. If the transcript or a file cannot be read,
report the path and error instead of presenting from the summary.
