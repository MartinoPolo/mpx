// The calendars and days of a brief's calendar chapter, from the gatherers' calendars and events: the daily brief's
// and the weekly brief's next week. Each gathered calendar goes to work, personal, wife or skip; `assignments` (gatherer
// calendar id to target) replaces the default and `calendarNames` names a target.
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const END_OF_DAY = '24:00';
export const CALENDAR_NAMES = { work: 'Work', personal: 'Personal', wife: 'Wife' };

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const link = (value) => (typeof value === 'string' && URL.canParse(value) ? value : null);

/** `personal` and `work` are the gatherers' data, undefined when not read; problems are appended to `problems`. */
export function calendarSchedule({ personal, work, dates, assignments = {}, calendarNames = {}, problems }) {
  const calendarTargets = new Map();
  const eventsById = new Map();
  // Personal first: the work account's titled copy of a work event replaces the busy block the personal account sees.
  for (const [data, isWorkAccount] of [[personal, false], [work, true]]) {
    for (const calendar of data?.calendars ?? []) {
      const ownTarget = isWorkAccount || calendar.access === 'freeBusy' ? 'work' : calendar.access === 'owner' ? 'personal' : 'skip';
      calendarTargets.set(calendar.id, assignments[calendar.id] ?? ownTarget);
    }
    for (const event of data?.events ?? []) {
      const known = eventsById.get(event.id);
      if (!known || (!text(known.title) && text(event.title))) eventsById.set(event.id, event);
    }
  }
  const days = dates.map((date) => ({ date, allDay: [], events: [] }));
  const shownCalendars = new Set();
  for (const event of eventsById.values()) {
    const calendar = calendarTargets.get(event.calendarId) ?? assignments[event.calendarId] ?? 'skip';
    const calendarDay = days.find((candidate) => candidate.date === event.day);
    if (calendar === 'skip' || !calendarDay) continue;
    if (!Object.hasOwn(CALENDAR_NAMES, calendar)) {
      problems.push(`Calendar ${event.calendarId} is assigned to "${calendar}"; use work, personal, wife or skip.`);
      continue;
    }
    const title = text(event.title) || 'Busy';
    if (event.allDay) {
      calendarDay.allDay.push({ title, calendar, link: link(event.url) });
    } else {
      const eventStart = text(event.start);
      if (!TIME_PATTERN.test(eventStart)) {
        problems.push(`Calendar event "${title}" on ${event.day} has no start time; left out.`);
        continue;
      }
      // An event running past midnight, or ending at it, ends with the day.
      const eventEnd = TIME_PATTERN.test(text(event.end)) && text(event.end) > eventStart ? text(event.end) : END_OF_DAY;
      calendarDay.events.push({ start: eventStart, end: eventEnd, title, calendar, place: text(event.place) || null, link: link(event.url) });
    }
    shownCalendars.add(calendar);
  }
  for (const calendarDay of days) calendarDay.events.sort((left, right) => left.start.localeCompare(right.start));
  const calendars = Object.keys(CALENDAR_NAMES).filter((id) => shownCalendars.has(id))
    .map((id) => ({ id, name: calendarNames[id] ?? CALENDAR_NAMES[id] }));
  return { calendars, days };
}
