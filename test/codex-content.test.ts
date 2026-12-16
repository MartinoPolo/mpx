import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { projectContent } from '../src/compiler.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const projections = projectContent(root).then(files => new Map(files.map(file => [file.path, file.content.toString()])));

test('Codex skills describe the task without installing named agents', async () => {
  const files = await projections;
  const roles = [...files.keys()].filter(file => file.startsWith('dist/pi/agents/mpx-')).map(file => file.split('/').pop()!.slice(0, -3));
  assert.ok(roles.length);
  for (const [file, content] of files) {
    assert.ok(!file.startsWith('dist/codex/agents/mpx-'), file);
    if (file.startsWith('dist/codex/skills/') && file.endsWith('.md')) {
      for (const role of roles) assert.ok(!content.includes(role), file + ': ' + role);
    }
  }
  assert.match(files.get('dist/codex/skills/mpx-execute/SKILL.md')!, /Dispatch a worker/);
  for (const skill of ['execute', 'review']) {
    const body = files.get(`dist/codex/skills/mpx-${skill}/SKILL.md`)!;
    assert.match(body, /one independent review/);
    assert.doesNotMatch(body, /reviewers in parallel|specialist reviewers/);
    assert.match(body, /security/);
  }
  assert.match(files.get('dist/packs/development/claude/.claude/skills/mpx-execute/SKILL.md')!, /mpx-executor/);
});

test('native Codex guidance and skills use their own invocation and evidence surfaces', async () => {
  const files = await projections;
  const instructions = files.get('dist/codex/instructions/shared/AGENTS.md')!;
  assert.match(instructions, /\$mpx-<name>/);
  assert.match(instructions, /Keep ownership and verification with the parent/);
  assert.doesNotMatch(instructions, /medium effort or lower|\/skill:mpx-/);
  for (const name of ['hitl', 'grill', 'mockup', 'ship', 'ui-motion']) {
    assert.ok(files.has(`dist/codex/skills/mpx-${name}/SKILL.md`));
  }
  assert.ok(files.has('dist/codex/skills/mpx-ship/references/instructions/shared/PROVIDER_ROUTING.md'));
  const mockup = files.get('dist/codex/skills/mpx-mockup/SKILL.md')!;
  assert.match(mockup, /\$mpx-design-refine/);
  assert.match(mockup, /variant-a\.html/);
  assert.doesNotMatch(mockup, /\/skill:mpx-/);
  for (const skill of ['ship', 'mockup']) {
    const policy = parse(files.get(`dist/codex/skills/mpx-${skill}/agents/openai.yaml`)!);
    assert.equal(policy.policy.allow_implicit_invocation, false);
  }
  assert.ok(!files.has('dist/codex/skills/mpx-hitl/agents/openai.yaml'));
  const hitl = files.get('dist/codex/skills/mpx-hitl/SKILL.md')!;
  assert.match(hitl, /thread history/);
  assert.match(hitl, /## ❓ Questions/);
});

test('native Codex skills exclude Claude-only connectors and foreign model routing', async () => {
  const files = await projections;
  for (const schedule of ['morning', 'weekly', 'monthly']) {
    assert.ok(!files.has(`dist/codex/skills/mpx-${schedule}-brief/SKILL.md`));
  }
  assert.ok(files.has('dist/packs/development/claude/.claude/skills/mpx-morning-brief/SKILL.md'));
  for (const [file, content] of files) {
    if (!/^dist\/codex\/(skills|agents)\/.*\.(md|toml)$/.test(file)) continue;
    assert.doesNotMatch(content, /\/skill:mpx-|openai-codex\/|\b(?:sonnet|haiku|opus|luna|sol)\b/i, file);
  }
});
