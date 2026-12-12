# Writing instruction files for review

Read when an arena reviews instruction files (`AGENTS.md`, `CLAUDE.md`, skills, rules). Every line is
loaded on every task and voted on alone, so the draft keeps only what earns that.

- One instruction per line. Split a sentence that carries two rules, and an enumeration into a
  lead-in line with one nested line per item.
- Keep a line under about 150 characters; a longer one usually holds two instructions.
- Cut what the model can discover from the repository, its scripts or its READMEs; point to the file
  that holds it instead of restating it.
- Cut default behaviour, duplicates, history and fixes for one-time incidents. Add a rule only for a
  failure likely to recur.
- Say what to do and why, in plain words, without emphasis or capitals. Contradictory lines get
  picked arbitrarily, so merge or remove one.
- Put checks and procedures in the skill or README that runs them; the instruction file names where
  they live.
- Record each cut with its reason (discoverable, default, duplicate, incident, history, moved) in the
  round's notes, so the reviewer can restore a line.
