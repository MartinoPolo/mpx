// The daily brief document's narration as daily-brief.mjs writes it.
import { join } from 'node:path';
import { briefItemId } from './brief-id.mjs';

export const JUDGEMENT_FILE = 'daily-brief.judgement.json';
export const NEWS_FILE = join('sources', 'news.json');
export const NEWS_DIGEST_FILE = join('sources', 'news-digest.json');
export const TRIAGE_FILE = join('sources', 'triage.json');
export const WIFE_FILE = join('sources', 'wife.json');
export const WISHLISTS_FILE = join('sources', 'wishlists.json');
// The triage area's suggestion for each capture id, as the judgement's `notes` takes it.
export const TRIAGE_JUDGEMENT_FILE = join('sources', 'triage-judgement.json');
// The news chapter's lesser stories beside its lead.
export const NEWS_STORY_LIMIT = 2;
// The document's narration is an overview: a chapter keeps its first sentences, the rest is cut.
export const NARRATION_SENTENCE_LIMIT = 2;

export function judgedSentences(judgement, chapterName) {
  return Array.isArray(judgement.narration?.[chapterName]) ? judgement.narration[chapterName] : [];
}

// A chapter's sentences as the judgement writes them; the news chapter speaks the digest's sentence, targeting the
// news items it names, unless the judgement narrates news itself.
export function documentSentences(judgement, newsDigest, chapterName) {
  const judged = judgedSentences(judgement, chapterName);
  const digestNarration = newsDigest?.status === 'ok' ? newsDigest.narration : null;
  if (chapterName !== 'news' || judged.length > 0 || typeof digestNarration?.text !== 'string') return judged;
  const links = Array.isArray(digestNarration.links) ? digestNarration.links : [];
  return [{ text: digestNarration.text, targets: links.map((link) => briefItemId('news', link)) }];
}

const CUT_SENTENCE_LENGTH = 60;

// A chapter's sentences as the document holds them: the first two, each with its text and targets; `problems` names
// the sentences cut.
export function keptNarration(chapterName, sentences, problems) {
  if (sentences.length > NARRATION_SENTENCE_LIMIT) {
    const clip = (sentence) => {
      const sentenceText = typeof sentence?.text === 'string' ? sentence.text.trim() : '';
      return sentenceText.length > CUT_SENTENCE_LENGTH ? `${sentenceText.slice(0, CUT_SENTENCE_LENGTH - 1)}…` : sentenceText;
    };
    const cut = sentences.slice(NARRATION_SENTENCE_LIMIT).map((sentence) => `"${clip(sentence)}"`).join(', ');
    problems.push(`${chapterName} narration has ${sentences.length} sentences; kept the first two, cut ${cut}.`);
  }
  return sentences.slice(0, NARRATION_SENTENCE_LIMIT).map((sentence) => ({ text: sentence?.text, targets: sentence?.targets }));
}
