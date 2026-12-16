import { parseDocument } from 'yaml';
import type { AgentMetadata } from './contracts.js';

export const CODEX_MODEL = 'gpt-6.3-astra';

export function astraEffort(name: string, metadata: AgentMetadata): 'high' | 'medium' {
  if (name === 'mpx-executor') return 'medium';
  return ['advanced', 'reviewer', 'frontier'].includes(metadata.modelClass) ? 'high' : 'medium';
}

const tasks = {
  checker: 'a worker running the specified checks',
  executor: 'a worker',
  explorer: 'an explorer',
  'issue-finder': 'an explorer matching the change to its issue',
  shipper: 'a worker handling delivery',
  simplifier: 'a worker simplifying the change',
  'ui-variant-generator': 'a worker producing one UI variant',
  'unresolved-issue-tracker': 'a worker tracking unresolved issues',
  'visual-verifier': 'a worker verifying the rendered UI',
};

export function codexSkillBody(content: Buffer): Buffer {
  let text = content.toString('utf8')
    .replace('runs all seven reviewers', 'covers every review area')
    .replace('runs the first four', 'covers the first four areas')
    .replace('## Reviewer sets', '## Review areas')
    .replace('Spawn the selected reviewers in parallel with', 'Give one independent reviewer the selected areas,')
    .replace('before running the same reviewers and deferred checks', 'before repeating the review and deferred checks')
    .replace('Dispatch independent reviewers in parallel:', 'Request one independent review covering:')
    .replace('add the specialist reviewers listed above', 'include the additional review areas above')
    .replaceAll('the named `mpx-explorer` agent', 'an explorer')
    .replaceAll('named agent `mpx-explorer`', 'an explorer')
    .replaceAll('named `mpx-explorer` agents', 'explorers')
    .replaceAll('`mpx-explorer` children', 'explorers')
    .replaceAll('named `mpx-executor`', 'a worker')
    .replaceAll('fresh `mpx-executor` sessions', 'fresh workers')
    .replaceAll(/`mpx-reviewer-([a-z-]+)`/g, (_, area: string) => area.replaceAll('-', ' '));
  for (const [name, task] of Object.entries(tasks)) {
    const role = '`mpx-' + name + '`';
    text = text.replaceAll('a fresh ' + role, 'a fresh ' + task.replace(/^(an? )/, ''))
      .replaceAll('one ' + role, 'one ' + task.replace(/^(an? )/, ''))
      .replaceAll(role, task);
  }
  return Buffer.from(text.replaceAll(/\bmpx-explorer\b/g, 'an explorer'));
}

export function codexSkillPolicy(authored?: Buffer): Buffer {
  const document = parseDocument(authored?.toString('utf8') ?? '');
  if (document.errors.length) throw document.errors[0];
  document.setIn(['policy', 'allow_implicit_invocation'], false);
  return Buffer.from(document.toString());
}

export function codexInstructions(content: Buffer): Buffer {
  const instructions = content.toString('utf8')
    .replace(/## Sub-agents[\s\S]*?(?=## Preferences)/, '## Sub-agents\n\nKeep ownership and verification with the parent. Use high effort for creative direction, architecture and review, medium for routine work.\n\n')
    .replace('Invoke MPX skills with their native command: `/skill:mpx-<name>` in Pi and `/mpx-<name>` in Claude.',
      'Invoke MPX skills with `$mpx-<name>` in Codex.');
  return Buffer.from(instructions);
}
