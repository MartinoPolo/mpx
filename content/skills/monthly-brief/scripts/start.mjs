#!/usr/bin/env node
// Prints the monthly brief's run as JSON: the month the Alfred control center names (`brief:next-window --kind
// monthly`), its window and folder, kept in the folder's start.json.
// Usage: start.mjs [--day YYYY-MM-DD]
import { importMorningBrief } from './morning-brief.mjs';

const { startCommand } = await importMorningBrief('period-brief.mjs');
await startCommand('monthly');
