#!/usr/bin/env node
// Names the retro findings the weekly run may build without asking, when the user turned that on in the Alfred control
// center; small-fix-rules.mjs says which ones. Anything unread or unknown means none. Each finding named is marked as
// taken, so no week takes more than MAX_FIXES however often it runs, and it stays on the list until its outcome is
// recorded. small-fix.mjs measures and merges what is built.
// Prints JSON: { allowed, reason, findings: [{ id, project, folder, title, fields, why, evidence }] }.
// Usage: fixable.mjs <absolute week directory>
import { isAbsolute } from 'node:path';
import { reviewInbox } from './review-inbox.mjs';
import { MAX_FIXES, readFixPermission } from './small-fix-rules.mjs';

// A little under a week, so a run that starts earlier than the last one still finds its places free.
const WEEK_MILLISECONDS = 6 * 24 * 60 * 60 * 1000;

const [weekDirectory, ...extraArguments] = process.argv.slice(2);
if (!weekDirectory || !isAbsolute(weekDirectory) || extraArguments.length > 0) {
  console.error('Usage: fixable.mjs <absolute week directory>');
  process.exit(1);
}

const none = (reason) => ({ allowed: false, reason, findings: [] });

async function fixable() {
  const permission = await readFixPermission(weekDirectory);
  if (permission.reason !== null) return none(permission.reason);
  const { period, candidates } = permission;
  const isOfThisRun = ({ claimedBy }) => claimedBy === period;
  const isTaken = (finding) => isOfThisRun(finding) || Date.now() - Date.parse(finding.claimedAt ?? '') < WEEK_MILLISECONDS;
  // Every finding taken counts, whatever became of it, so a fix that failed frees no place.
  const taken = (await reviewInbox.findingsOf({ status: 'all' })).flatMap(({ items }) => items).filter(isTaken).length;
  const begun = candidates.filter(({ finding }) => isOfThisRun(finding));
  // One an earlier run took and did not finish waits for the user instead of a second try.
  const added = candidates.filter(({ finding }) => !finding.claimedBy).slice(0, Math.max(0, MAX_FIXES - taken));
  for (const { project, finding } of added) await reviewInbox.claimFinding(project, finding.id, period);
  return {
    allowed: true, reason: null,
    findings: [...begun, ...added].map(({ owner, folder, finding: { id, title, fields, assessment } }) => ({ id, project: owner, folder, title, fields, why: assessment.why, evidence: assessment.evidence })),
  };
}

try {
  console.log(JSON.stringify(await fixable(), null, 1));
} catch (error) {
  console.log(JSON.stringify(none(error.message), null, 1));
}
