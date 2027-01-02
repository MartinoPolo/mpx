#!/usr/bin/env node
// Names the retro findings the weekly run may build without asking, when the user turned that on in the Alfred control
// center: small ones of personal projects that an agent marked reversible and measurable and that ask the user nothing.
// Anything unread or unknown means none. Each finding named is marked as taken by this week, so reruns of a week never
// take more than MAX_FIXES, and it stays on the list until its outcome is recorded.
// Prints JSON: { allowed, reason, findings: [{ id, project, folder, title, fields, why, evidence }] }.
// Usage: fixable.mjs <absolute week directory>
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { importMorningBrief } from './morning-brief.mjs';
import { reviewInbox } from './review-inbox.mjs';

const { briefItemId } = await importMorningBrief('brief-id.mjs');
const { readCore, readPeriodStart } = await importMorningBrief('period-brief.mjs');

const KIND = 'weekly';
const SMALL_FIXES = 'small-fixes';
const MAX_FIXES = 3;
// As on the page: a finding an agent values lower is not worth a change.
const MINIMUM_VALUE = 30;
const PERSONAL = 'personal';

const [weekDirectory, ...extraArguments] = process.argv.slice(2);
if (!weekDirectory || !isAbsolute(weekDirectory) || extraArguments.length > 0) {
  console.error('Usage: fixable.mjs <absolute week directory>');
  process.exit(1);
}

const none = (reason) => ({ allowed: false, reason, findings: [] });

function isSafe({ kind, assessment }) {
  return kind === 'retro' && assessment?.verdict === 'implement' && assessment.effort === 'small' && assessment.asks === null && !assessment.takesBack
    && assessment.value >= MINIMUM_VALUE && reviewInbox.SAFETY_MARKS.every((mark) => assessment[mark] === true);
}

async function fixable() {
  const run = await readPeriodStart(weekDirectory, KIND);
  const setting = await readCore('/api/weekly-brief/autonomy');
  if (setting.status !== 'read') return none(`the setting was not read (${setting.reason})`);
  if (setting.answer?.autonomy !== SMALL_FIXES) return none('agents build nothing without asking');
  const decided = await readCore(`/api/${KIND}-brief/${encodeURIComponent(run.period)}/decisions`);
  if (decided.status !== 'read' || !Array.isArray(decided.answer?.decisions)) return none(`this week's decisions were not read (${decided.reason ?? 'no list'})`);
  const decidedIds = new Set(decided.answer.decisions.map(({ itemId }) => itemId));

  const pending = (await reviewInbox.findingsOf({ kind: 'retro' })).flatMap(({ project, items }) => items.map((finding) => ({ project, finding, owner: finding.fields?.Owner?.trim() || project })));
  const built = (await reviewInbox.findingsOf({ kind: 'retro', status: 'done' })).flatMap(({ items }) => items).filter((finding) => finding.claimedBy === run.period).length;
  const index = join(weekDirectory, 'sources', 'agreed-points', 'index.json');
  const places = await reviewInbox.projectPlaces(existsSync(index) ? index : undefined, pending.map(({ owner }) => owner));
  const isPersonal = (project) => places.get(project)?.part === PERSONAL;
  const taken = (finding) => finding.claimedBy === run.period;
  const findings = pending
    .filter(({ project, owner, finding }) => isSafe(finding) && isPersonal(project) && isPersonal(owner) && !decidedIds.has(briefItemId('retro', project.toLowerCase(), finding.id)))
    .sort((first, second) => Number(taken(second.finding)) - Number(taken(first.finding)) || second.finding.assessment.value - first.finding.assessment.value)
    .slice(0, Math.max(0, MAX_FIXES - built));
  for (const { project, finding } of findings) await reviewInbox.claimFindings(project, [finding.id], run.period);
  return {
    allowed: true, reason: null,
    findings: findings.map(({ owner, finding: { id, title, fields, assessment } }) => ({ id, project: owner, folder: places.get(owner).folder, title, fields, why: assessment.why, evidence: assessment.evidence })),
  };
}

try {
  console.log(JSON.stringify(await fixable(), null, 1));
} catch (error) {
  console.log(JSON.stringify(none(error.message), null, 1));
}
