// What became of a finding agents built: reads what a session recorded, and works out its state and its number from the
// measurements, so no agent grades its own change. Two kinds of measure: a number taken before and after (a render time,
// a token count), and a failure's signature, counted over agent sessions and counted again until enough have run.

const PERCENT = 100;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;
const DEFAULT_MINIMUM_SESSIONS = 10;
// An improvement must be this unlikely to be chance.
const CHANCE_LIMIT = 0.05;
// A change that proved nothing for this long is closed without a number.
const MEASURING_DAYS = 28;
const BASELINE_DAYS = 14;
const BETTER = ['lower', 'higher'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MINUS = '−';

export const RESULT_STATES = { kept: 'kept', delivered: 'delivered', early: 'early', reverted: 'reverted', noEffect: 'no-effect' };

export const OUTCOME_HELP = `outcome --project <name> --from <file> records what became of findings. The file holds a list, one entry per finding:

Built and checked:
{ "id": "R-1a2b3c", "did": "what changed, in a few words", "change": "https://…/pull/12 or null",
  "checked": "how an agent that did not make the change checked it", "changedAt": "YYYY-MM-DD, today when left out",
  "measure": null or one of
    { "metric": "render time", "unit": "s", "better": "lower", "variation": 8,
      "before": { "value": 412, "sample": "median of 5 runs" }, "after": { "value": 369, "sample": "median of 5 runs" } }
    { "metric": "sessions where the hook fails", "signature": "the failure's signature", "project": "counted project, or null for all",
      "before": { "sessionsActive": 45, "sessionsWithSignature": 14 }, "minimumSample": 10 } }
  "variation" is how far the number moves by itself, 0 for a count. "before" is null when it was not measured before the
  change; never work it out afterwards. The weekly brief counts a signature again, also over the
  two weeks before the change, and fills its "after".
Taken back: the same with "reverted": true; the measure may be left out.
Not built: { "id": "R-1a2b3c", "left": "why" }, which puts the finding back on the list.
A finding the inbox does not hold yet, such as a failure only the brief named, also needs its "title".

The state and the number shown are worked out from the measure. A change that did not help comes back as a finding to take back.`;

const trimmedText = (value) => (typeof value === 'string' ? value.trim() : '');
const isCount = (value) => Number.isInteger(value) && value >= 0;
const dayNumber = (day) => Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MILLISECONDS);

function readNumberState(state, name, refuse) {
  if (state === undefined || state === null) return null;
  const sample = trimmedText(state.sample);
  if (!Number.isFinite(state.value) || !sample) throw refuse(`"measure.${name}" needs a number "value" and its "sample".`);
  return { value: state.value, sample };
}

/** How many of the active sessions showed a failure, as the app's count answers it. */
export function readSessionCount(state, name, refuse) {
  if (state === undefined || state === null) return null;
  const { sessionsActive, sessionsWithSignature } = state;
  if (!isCount(sessionsActive) || !isCount(sessionsWithSignature) || sessionsWithSignature > sessionsActive) {
    throw refuse(`"${name}" needs "sessionsActive" and "sessionsWithSignature", whole numbers, the second no larger.`);
  }
  return { sessionsActive, sessionsWithSignature };
}

function readMeasure(measure, refuse) {
  if (measure === undefined || measure === null) return null;
  const metric = trimmedText(measure.metric);
  if (!metric) throw refuse('"measure.metric" is missing.');
  const signature = trimmedText(measure.signature);
  if (signature) {
    const before = readSessionCount(measure.before, 'measure.before', refuse);
    if (before && before.sessionsWithSignature === 0) throw refuse('"measure.before" shows no session with the failure, so there is nothing to improve.');
    const minimumSample = measure.minimumSample ?? DEFAULT_MINIMUM_SESSIONS;
    if (!isCount(minimumSample) || minimumSample === 0) throw refuse('"measure.minimumSample" is a whole number of at least 1.');
    return { metric, signature, project: trimmedText(measure.project) || null, before, after: null, minimumSample };
  }
  const unit = trimmedText(measure.unit);
  if (!unit || !BETTER.includes(measure.better)) throw refuse('"measure" needs a "unit" and "better", lower or higher.');
  if (!Number.isFinite(measure.variation) || measure.variation < 0) throw refuse('"measure.variation" is how far the number moves by itself, 0 for a count.');
  return { metric, unit, better: measure.better, variation: measure.variation, before: readNumberState(measure.before, 'before', refuse), after: readNumberState(measure.after, 'after', refuse) };
}

/** One recorded outcome, without its state; an entry that says nothing of its check is refused. */
export function readOutcome(entry, today, refuse) {
  const did = trimmedText(entry.did);
  const checked = trimmedText(entry.checked);
  const change = trimmedText(entry.change) || null;
  const changedAt = entry.changedAt ?? today;
  if (!did) throw refuse('"did" is missing.');
  if (!checked) throw refuse('"checked" is missing: an agent that did not make the change checks it first.');
  if (change !== null && !/^https?:\/\/\S+$/.test(change)) throw refuse('"change" is a web address or null.');
  if (!DAY.test(changedAt) || Number.isNaN(dayNumber(changedAt))) throw refuse('"changedAt" is YYYY-MM-DD.');
  return { did, checked, change, changedAt, ...(entry.reverted === true ? { reverted: true } : {}), measure: readMeasure(entry.measure, refuse) };
}

/** The chance of at most `successes` of `trials` when each happens with `probability`. */
export function chanceOfAtMost(successes, trials, probability) {
  if (probability >= 1) return successes >= trials ? 1 : 0;
  let term = (1 - probability) ** trials;
  let sum = term;
  for (let count = 1; count <= successes; count += 1) {
    term *= ((trials - count + 1) / count) * (probability / (1 - probability));
    sum += term;
  }
  return Math.min(1, sum);
}

const perHundred = ({ sessionsActive, sessionsWithSignature }) => Math.round((sessionsWithSignature / sessionsActive) * PERCENT);
const sessionWords = ({ sessionsActive, sessionsWithSignature }) => `${sessionsWithSignature} of ${sessionsActive} sessions`;
const numberWords = ({ value, sample }, unit) => `${value} ${unit}, ${sample}`;
const signed = (number) => `${number < 0 ? MINUS : '+'}${Math.abs(number)}`;

const withoutNumber = (state, metric = null) => ({ state, figure: null, metric, before: null, after: null });

function judgeSessions({ metric, before, after, minimumSample }, isOver) {
  const shown = { before: sessionWords(before), after: after && after.sessionsActive > 0 ? sessionWords(after) : null };
  const active = after?.sessionsActive ?? 0;
  const early = isOver
    ? { ...shown, state: RESULT_STATES.delivered, figure: 'Not clear', metric }
    : { ...shown, state: RESULT_STATES.early, figure: null, metric: active < minimumSample ? `${active} of ${minimumSample} sessions so far` : `${active} sessions, not clear yet` };
  const rateBefore = before.sessionsWithSignature / before.sessionsActive;
  // Even without a single failure, this few sessions could be chance.
  if (active < minimumSample || (1 - rateBefore) ** active >= CHANCE_LIMIT) return early;
  const perHundredMetric = `${metric}, per 100`;
  if (chanceOfAtMost(after.sessionsWithSignature, active, rateBefore) < CHANCE_LIMIT) {
    return { ...shown, state: RESULT_STATES.kept, figure: `${perHundred(before)} → ${perHundred(after)}`, metric: perHundredMetric };
  }
  return after.sessionsWithSignature / active >= rateBefore ? { ...shown, state: RESULT_STATES.noEffect, figure: 'No effect', metric: perHundredMetric } : early;
}

function judgeNumbers({ metric, unit, better, variation, before, after }, isOver) {
  const shown = { before: numberWords(before, unit), after: after && numberWords(after, unit) };
  if (!after) return isOver ? { ...shown, state: RESULT_STATES.delivered, figure: null, metric: 'not measured after' } : { ...shown, state: RESULT_STATES.early, figure: null, metric };
  const difference = after.value - before.value;
  const gain = better === 'lower' ? -difference : difference;
  if (gain <= variation) return { ...shown, state: RESULT_STATES.noEffect, figure: 'No effect', metric };
  const share = before.value === 0 ? null : Math.round((difference / Math.abs(before.value)) * PERCENT);
  return { ...shown, state: RESULT_STATES.kept, figure: share ? `${signed(share)}%` : `${signed(difference)} ${unit}`, metric };
}

/** The state, number and words of an outcome on `today`. Nothing measured before the change means no number. */
export function judgeOutcome({ measure, changedAt, reverted }, today) {
  const judged = judgeMeasure(measure, dayNumber(today) - dayNumber(changedAt) >= MEASURING_DAYS);
  if (!reverted) return judged;
  const isMeasured = judged.state === RESULT_STATES.noEffect;
  return { ...judged, state: RESULT_STATES.reverted, figure: isMeasured ? judged.figure : null, metric: isMeasured ? judged.metric : null };
}

function judgeMeasure(measure, isOver) {
  if (!measure?.before || measure.before.sessionsWithSignature === 0) return withoutNumber(RESULT_STATES.delivered);
  return measure.signature ? judgeSessions(measure, isOver) : judgeNumbers(measure, isOver);
}

const dayAfter = (day, count) => new Date((dayNumber(day) + count) * DAY_MILLISECONDS).toISOString().slice(0, 10);

/**
 * The windows a failure is still to be counted in: `after` from the day after its change to `lastDay`, null when that has
 * not begun or was counted, and `before`, the two weeks before the change, until it was counted once. The baseline is
 * counted again too, or a signature that matches nothing would look like a failure that ended.
 */
export function recountWindows({ measure, changedAt, judged, countedThrough }, lastDay) {
  const start = dayAfter(changedAt, 1);
  if (judged.state !== RESULT_STATES.early || !measure?.signature || (countedThrough ?? '') >= lastDay || start > lastDay) return null;
  return { before: countedThrough ? null : { start: dayAfter(changedAt, -BASELINE_DAYS), end: dayAfter(changedAt, -1) }, after: { start, end: lastDay } };
}

/** What an agent suggests for a change that did not help: the finding returns with it, and the user decides. */
export function takeBackAssessment({ did, change, checked, judged }, assessedAt) {
  return {
    verdict: 'implement', value: 60, effort: 'small',
    why: `The change did not help: ${judged.before} before, ${judged.after} after.`,
    evidence: [`What was done: ${did}`, ...(change ? [`The change: ${change}`] : []), `Checked: ${checked}`],
    expected: null, asks: null, takesBack: true, assessedAt,
  };
}
