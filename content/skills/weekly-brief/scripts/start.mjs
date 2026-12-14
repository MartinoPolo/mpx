#!/usr/bin/env node
// Prints the weekly brief's run as JSON: the week and window the Alfred control center names (`brief:next-window --kind
// weekly`), its folder, next week's calendar days, the seven after the window, and the look-back window of the
// forgotten-work audit: one week while no earlier weekly brief exists, later the window with the day before it. The run
// is kept in the folder's start.json. One run of a week at a time: exit code 3 while another is under way.
// Usage: start.mjs [--day YYYY-MM-DD]
//        start.mjs --done <absolute week directory>
import { importMorningBrief } from './morning-brief.mjs';

const NEXT_WEEK_DAYS = 7;
const FIRST_LOOK_BACK_DAYS = 7;

const { startCommand } = await importMorningBrief('period-brief.mjs');
await startCommand('weekly', { calendarDayCount: NEXT_WEEK_DAYS, firstLookBackDays: FIRST_LOOK_BACK_DAYS, oneRunAtATime: true });
