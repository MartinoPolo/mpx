#!/usr/bin/env node
// Prints, as JSON, what a repository's history between two days says about its tests: the test files that changed in
// several commits with the lines added and deleted (rewritten, or only growing) and the fix commits that touched no test
// (a bug no test caught), read from one `git log` of the ref. The retro skill judges them; nothing here calls a model or
// changes the repository.
// Usage: test-evidence.mjs <repository folder> <start YYYY-MM-DD> <end YYYY-MM-DD> [<ref>]
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const GIT_TIMEOUT_MILLISECONDS = 60_000;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const RECORD_SEPARATOR = '\x1e';
const FIELD_SEPARATOR = '\x1f';
const CHURN_COMMITS = 3;
const LISTED_LIMIT = 20;
const SUBJECTS_PER_FILE = 5;
const TEST_FILE_PATTERNS = [
  /(^|\/)(tests?|__tests__|e2e|specs?)\//i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /\.stories\.(svelte|[cm]?[jt]sx?)$/i,
  /\.feature$/i,
  /_test\.(go|py|rb)$/i,
  /(^|\/)test_[^/]+\.py$/i,
];
const FIX_SUBJECT = /^fix(\(|:|!)/i;

export const isTestFile = (file) => TEST_FILE_PATTERNS.some((pattern) => pattern.test(file));

/** The commits of `git log --numstat` printed with the record and field separators, newest first. */
export function parseCommits(logText) {
  return logText.split(RECORD_SEPARATOR).filter((record) => record.trim()).map((record) => {
    const [header, ...fileLines] = record.split('\n');
    const [hash, date, subject] = header.split(FIELD_SEPARATOR);
    const files = fileLines.filter((line) => line.trim()).map((line) => {
      const [added, deleted, ...pathParts] = line.split('\t');
      // A binary file's counts are "-".
      return { path: pathParts.join('\t'), added: Number(added) || 0, deleted: Number(deleted) || 0 };
    });
    return { hash, date, subject, files };
  });
}

/** The test files changed in `CHURN_COMMITS` commits or more, and the fix commits without a test file. */
export function testEvidence(commits) {
  const changesByTestFile = new Map();
  const fixesWithoutTests = [];
  let fixesWithTests = 0;
  for (const commit of commits) {
    const testFiles = commit.files.filter((file) => isTestFile(file.path));
    for (const file of testFiles) changesByTestFile.set(file.path, [...(changesByTestFile.get(file.path) ?? []), { ...file, subject: commit.subject }]);
    if (!FIX_SUBJECT.test(commit.subject)) continue;
    if (testFiles.length > 0) fixesWithTests += 1;
    else fixesWithoutTests.push({ hash: commit.hash, date: commit.date, subject: commit.subject });
  }
  const churn = [...changesByTestFile]
    .filter(([, changes]) => changes.length >= CHURN_COMMITS)
    .sort(([firstFile, first], [secondFile, second]) => second.length - first.length || firstFile.localeCompare(secondFile))
    .map(([file, changes]) => ({
      file,
      commits: changes.length,
      added: changes.reduce((sum, change) => sum + change.added, 0),
      deleted: changes.reduce((sum, change) => sum + change.deleted, 0),
      subjects: changes.slice(0, SUBJECTS_PER_FILE).map((change) => change.subject),
    }));
  return {
    commits: commits.length,
    churn: churn.slice(0, LISTED_LIMIT),
    churnOmitted: Math.max(churn.length - LISTED_LIMIT, 0),
    fixesWithTests,
    fixesWithoutTests: fixesWithoutTests.slice(0, LISTED_LIMIT),
    fixesWithoutTestsOmitted: Math.max(fixesWithoutTests.length - LISTED_LIMIT, 0),
  };
}

function git(repository, gitArguments) {
  return execFileSync('git', ['-C', repository, ...gitArguments], { encoding: 'utf8', timeout: GIT_TIMEOUT_MILLISECONDS, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function main([repository, start, end, ref = 'HEAD', ...extraArguments]) {
  if (!repository || !DAY_PATTERN.test(start ?? '') || !DAY_PATTERN.test(end ?? '') || extraArguments.length > 0) {
    console.error('Usage: test-evidence.mjs <repository folder> <start YYYY-MM-DD> <end YYYY-MM-DD> [<ref>]');
    return 1;
  }
  let logText;
  try {
    logText = git(repository, ['log', ref, `--since=${start}T00:00:00`, `--until=${end}T23:59:59`, '--no-merges', '--numstat', '--no-renames', `--format=${RECORD_SEPARATOR}%h${FIELD_SEPARATOR}%ad${FIELD_SEPARATOR}%s`, '--date=short']);
  } catch (error) {
    console.error(`git log ${ref} failed in ${repository}: ${(error.stderr || error.message).trim()}`);
    return 1;
  }
  console.log(JSON.stringify({ repository, ref, start, end, ...testEvidence(parseCommits(logText)) }, null, 1));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
