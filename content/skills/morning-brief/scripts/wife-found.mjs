// The values a request of the wife's chats names, found without a model in Czech or English: an amount with its
// currency, a Czech account number, a variable symbol, a number of copies and a due day. Each is null when not found.
const WEEKDAYS = [
  [0, ['nedele', 'nedeli', 'sunday']],
  [1, ['pondeli', 'pondelka', 'monday']],
  [2, ['utery', 'uterka', 'tuesday']],
  [3, ['streda', 'stredu', 'stredy', 'wednesday']],
  [4, ['ctvrtek', 'ctvrtka', 'thursday']],
  [5, ['patek', 'patku', 'friday']],
  [6, ['sobota', 'sobotu', 'soboty', 'saturday']],
];
const WEEKDAY_NUMBERS = new Map(WEEKDAYS.flatMap(([weekday, names]) => names.map((name) => [name, weekday])));
const RELATIVE_DAYS = new Map([['dnes', 0], ['dneska', 0], ['today', 0], ['zitra', 1], ['tomorrow', 1], ['pozitri', 2]]);
const AMOUNT_AFTER_NUMBER = /(?<![\p{L}\d.,/])(?:\d{1,3}(?:[  .]\d{3})+|\d+)(?:,\d{1,2})?\s?(?:Kč|Kc|CZK|EUR|€|,-)(?![\p{L}\d])/iu;
const AMOUNT_BEFORE_NUMBER = /(?<![\p{L}])(?:€|EUR)\s?\d+(?:[.,]\d{1,2})?(?![\d])/iu;
const ACCOUNT = /(?<![\d/.,-])(?:\d{1,6}-)?\d{5,10}\/\d{4}(?![\d/])/u;
const VARIABLE_SYMBOL = /(?<![\p{L}])(?:vs|v\.\s?s\.|var\.\s?symbol|variabilni\s+symbol|variable\s+symbol)\s*[:.=]?\s*(\d{1,10})(?!\d)/u;
const COPIES_TIMES = /(?<![\d.,x×])(\d{1,3})\s?[x×](?![\p{L}\d]|\s\d)/u;
const COPIES_WORD = /(?<![\d.,])(\d{1,3})\s+(?:kopie|kopii|vytisky|vytisku|copies|copy|prints)(?![\p{L}])/u;
const ISO_DAY = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/u;
const CZECH_DAY = /(?<![\d.])(\d{1,2})\.\s?(\d{1,2})\.(?:\s?(\d{4}))?/u;
const RELATIVE_DAY = new RegExp(`(?<![\\p{L}])(${[...RELATIVE_DAYS.keys()].join('|')})(?![\\p{L}])`, 'u');
const WEEKDAY = new RegExp(`(?<![\\p{L}])(?:do|ve?|na|by|on|until|before|this|next)\\s+(${[...WEEKDAY_NUMBERS.keys()].join('|')})(?![\\p{L}])`, 'u');
// A date without a year more than half a year before the reference day means the next year's.
const PAST_DATE_DAYS = 183;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;

// Lower case without diacritics, so "Úterka" and "uterka" read alike.
export const plainText = (text) => text.normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase();

function dayOf(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

function daysAfter(referenceDay, days) {
  return new Date(Date.parse(`${referenceDay}T00:00:00Z`) + days * DAY_MILLISECONDS).toISOString().slice(0, 10);
}

export function findAmount(text) {
  const matches = [AMOUNT_AFTER_NUMBER.exec(text), AMOUNT_BEFORE_NUMBER.exec(text)].filter(Boolean);
  const first = matches.sort((left, right) => left.index - right.index)[0];
  return first ? first[0].replace(/ /g, ' ').trim() : null;
}

export function findAccount(text) {
  return ACCOUNT.exec(text)?.[0] ?? null;
}

export function findVariableSymbol(text) {
  return VARIABLE_SYMBOL.exec(plainText(text))?.[1] ?? null;
}

export function findCopies(text) {
  const plain = plainText(text);
  const matches = [COPIES_TIMES.exec(plain), COPIES_WORD.exec(plain)].filter(Boolean);
  const first = matches.sort((left, right) => left.index - right.index)[0];
  const copies = first ? Number(first[1]) : 0;
  return copies > 0 ? copies : null;
}

// The first day the text names, read against `referenceDay` (YYYY-MM-DD), the day the message was sent: an ISO day,
// a Czech date such as 5.12. or 5. 12. 2026, today, tomorrow, or a weekday after a preposition (do úterka, ve středu,
// by Friday), which is that weekday's next day after the reference day.
export function findDue(text, referenceDay) {
  const plain = plainText(text);
  const referenceYear = Number(referenceDay.slice(0, 4));
  const readers = [
    [ISO_DAY, (match) => dayOf(Number(match[1]), Number(match[2]), Number(match[3]))],
    [CZECH_DAY, (match) => {
      if (match[3]) return dayOf(Number(match[3]), Number(match[2]), Number(match[1]));
      const thisYear = dayOf(referenceYear, Number(match[2]), Number(match[1]));
      if (!thisYear) return null;
      const daysBefore = (Date.parse(referenceDay) - Date.parse(thisYear)) / DAY_MILLISECONDS;
      return daysBefore > PAST_DATE_DAYS ? dayOf(referenceYear + 1, Number(match[2]), Number(match[1])) : thisYear;
    }],
    [RELATIVE_DAY, (match) => daysAfter(referenceDay, RELATIVE_DAYS.get(match[1]))],
    [WEEKDAY, (match) => {
      const referenceWeekday = new Date(`${referenceDay}T00:00:00Z`).getUTCDay();
      return daysAfter(referenceDay, ((WEEKDAY_NUMBERS.get(match[1]) - referenceWeekday + 7) % 7) || 7);
    }],
  ];
  const found = readers.map(([pattern, read]) => {
    const match = pattern.exec(plain);
    return match ? { index: match.index, day: read(match) } : undefined;
  }).filter((entry) => entry?.day).sort((left, right) => left.index - right.index);
  return found[0]?.day ?? null;
}

export function findValues(text, referenceDay) {
  return {
    amount: findAmount(text),
    account: findAccount(text),
    variableSymbol: findVariableSymbol(text),
    due: findDue(text, referenceDay),
    copies: findCopies(text),
  };
}
