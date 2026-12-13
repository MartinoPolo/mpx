import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { projectContent } from '../src/compiler.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const projections = projectContent(root).then(files => new Map(files.map(file => [file.path, file.content.toString()])));

test('native Codex specialists pin Astra and select reasoning by responsibility', async () => {
  const files = await projections;
  for (const [file, content] of files) {
    if (!file.startsWith('dist/codex/agents/') || !file.endsWith('.toml')) continue;
    const fields = Object.fromEntries(content.trimEnd().split('\n').filter(line => !line.startsWith('#')).map(line => {
      const separator = line.indexOf(' = ');
      assert.ok(separator > 0, file);
      return [line.slice(0, separator), JSON.parse(line.slice(separator + 3))];
    }));
    assert.equal(file, `dist/codex/agents/${fields.name}.toml`);
    assert.equal(fields.model, 'gpt-6.3-astra');
    assert.match(fields.model_reasoning_effort, /^(high|medium)$/);
    assert.ok(fields.description && fields.developer_instructions);
    assert.doesNotMatch(fields.developer_instructions, /\{\{(?:MPX_|include:)|\/skill:mpx-/);
  }
  for (const name of ['ui-variant-generator', 'visual-verifier', 'reviewer-code-quality']) {
    assert.match(files.get(`dist/codex/agents/mpx-${name}.toml`)!, /model_reasoning_effort = "high"/);
  }
  assert.match(files.get('dist/codex/agents/mpx-executor.toml')!, /model_reasoning_effort = "medium"/);
  assert.match(files.get('dist/codex/agents/mpx-checker.toml')!, /\.\.\/instructions\/shared\/detect-check-scripts\.mjs/);
  assert.ok(files.has('dist/codex/instructions/shared/detect-check-scripts.mjs'));
});

test('native Codex guidance and skills use their own invocation and evidence surfaces', async () => {
  const files = await projections;
  const instructions = files.get('dist/codex/instructions/shared/AGENTS.md')!;
  assert.match(instructions, /\$mpx-<name>/);
  assert.match(instructions, /GPT-6\.3 Astra at high effort/);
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
  assert.match(files.get('dist/codex/skills/mpx-instructions-arena/SKILL.md')!, /owning Claude account and ArtifactData/);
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
