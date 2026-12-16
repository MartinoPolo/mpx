// The daily brief's files under its day folder, shared by the scripts that write and read them.
import { join } from 'node:path';

export const JUDGEMENT_FILE = 'daily-brief.judgement.json';
export const NEWS_FILE = join('sources', 'news.json');
export const NEWS_DIGEST_FILE = join('sources', 'news-digest.json');
export const REPOS_FILE = join('sources', 'repos.json');
export const TRIAGE_FILE = join('sources', 'triage.json');
export const WIFE_FILE = join('sources', 'wife.json');
export const WISHLISTS_FILE = join('sources', 'wishlists.json');
// The triage area's suggestion for each capture id, as the judgement's `notes` takes it.
export const TRIAGE_JUDGEMENT_FILE = join('sources', 'triage-judgement.json');
// The news chapter's lesser stories beside its lead.
export const NEWS_STORY_LIMIT = 2;
