import { parseDocument } from 'yaml';
import type { AgentMetadata } from './contracts.js';

export const CODEX_MODEL = 'gpt-6.3-astra';

export function astraEffort(name: string, metadata: AgentMetadata): 'high' | 'medium' {
  if (name === 'mpx-executor') return 'medium';
  return ['advanced', 'reviewer', 'frontier'].includes(metadata.modelClass) ? 'high' : 'medium';
}

export function codexAgent(name: string, description: string, metadata: AgentMetadata, body: string): Buffer {
  const fields = {
    name,
    description,
    model: CODEX_MODEL,
    model_reasoning_effort: astraEffort(name, metadata),
    developer_instructions: `Resolve relative references from \`$MPX_PROJECTS/mpx/dist/codex/agents/\`.\n\n${body}`,
  };
  // JSON string escapes are valid TOML basic string escapes, except for an unescaped DEL.
  const lines = Object.entries(fields).map(([key, value]) => `${key} = ${JSON.stringify(value).replaceAll('\x7f', '\\u007f')}`);
  return Buffer.from(`# MPX-owned Codex agent.\n${lines.join('\n')}\n`);
}

export function codexSkillPolicy(authored?: Buffer): Buffer {
  const document = parseDocument(authored?.toString('utf8') ?? '');
  if (document.errors.length) throw document.errors[0];
  document.setIn(['policy', 'allow_implicit_invocation'], false);
  return Buffer.from(document.toString());
}

export function codexInstructions(content: Buffer): Buffer {
  const instructions = content.toString('utf8')
    .replace(/Run Astra models at\s+medium effort or lower\./,
      'Use GPT-6.3 Astra at high effort for creative direction, architecture and review, and medium for routine implementation.')
    .replace('Invoke MPX skills with their native command: `/skill:mpx-<name>` in Pi and `/mpx-<name>` in Claude.',
      'Invoke MPX skills with `$mpx-<name>` in Codex.');
  return Buffer.from(instructions);
}
