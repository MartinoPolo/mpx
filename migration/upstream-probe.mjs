// Disposable native-session proof that pi-subagents children see the parent's MPX packs and never load
// parent-only Orca extensions. No real account, auth, provider request, installed bootstrap, or account file is touched.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = (relative) => fileURLToPath(new URL(relative, import.meta.url)).replaceAll('\\', '/');
const root = await mkdtemp(join(tmpdir(), 'mpx-subagent-packs-'));
const home = join(root, 'home');
const account = join(root, 'account');
const project = join(root, 'project');
const alphaPack = join(root, 'content-root', 'dist', 'packs', 'alpha', 'pi', 'skills');
const orcaLoads = join(root, 'orca-loads.txt');
const put = async (file, text) => {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
};
const skill = (name) => `---\nname: ${name}\ndescription: Probe ${name}\n---\nBody\n`;
const countOrcaLoads = async () => (await readFile(orcaLoads, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
let session;

try {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PI_CODING_AGENT_DIR = account;
  process.env.PI_OFFLINE = '1';
  process.env.PI_TELEMETRY = '0';
  process.env.MPX_PACK_PATHS = alphaPack;

  await mkdir(project, { recursive: true });
  await put(join(alphaPack, 'mpx-alpha', 'SKILL.md'), skill('mpx-alpha'));
  await put(join(account, 'skills', 'account-native', 'SKILL.md'), skill('account-native'));
  await put(join(account, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
  await put(join(account, 'extensions', 'orca-titlebar-spinner.ts'), `
import { appendFileSync } from 'node:fs';
export default function() { appendFileSync(${JSON.stringify(orcaLoads)}, 'load\\n'); }
`);
  await put(join(account, 'extensions', 'mpx-probe.ts'), `
import { createAssistantMessageEventStream, getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import { registerPackSkillPropagation } from ${JSON.stringify(source('../src/pi-pack-skills.ts'))};
import { runAgent } from ${JSON.stringify(source('../node_modules/@tintinweb/pi-subagents/src/agent-runner.ts'))};
import { registerAgents } from ${JSON.stringify(source('../node_modules/@tintinweb/pi-subagents/src/agent-types.js'))};
registerAgents(new Map([['probe-child', {
  name: 'probe-child', description: 'Probe', builtinToolNames: ['read'], extensions: true, skills: true,
  systemPrompt: '', promptMode: 'replace',
}]]));
const installFixtureStream = (session) => {
  session.agent.streamFunction = ((model, context) => {
    const systemPrompt = getCurrentSystemPrompt(context.messages);
    const text = JSON.stringify({
      alphaCount: systemPrompt.split('<name>mpx-alpha</name>').length - 1,
      accountNative: systemPrompt.includes('<name>account-native</name>'),
    });
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'done', reason: 'stop', message: {
      role: 'assistant', content: [{ type: 'text', text }], api: model.api,
      provider: model.provider, model: model.id,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop', timestamp: Date.now()
    }});
    return stream;
  });
};
export default function(pi) {
  registerPackSkillPropagation(pi);
  pi.registerCommand('mpx-pack-probe', {
    description: 'Run a disposable child',
    handler: async (_args, ctx) => {
      const result = await runAgent(ctx, 'probe-child', 'Inspect native resource context.', { pi, onSessionCreated: installFixtureStream });
      try { pi.events.emit('mpx:pack-probe', JSON.parse(result.responseText)); }
      finally { result.session.dispose(); }
    }
  });
}
`);

  const {
    DefaultResourceLoader,
    ModelRuntime,
    SessionManager,
    SettingsManager,
    createAgentSession,
    createEventBus,
  } = await import('@earendil-works/pi-coding-agent');
  const modelRuntime = await ModelRuntime.create({
    authPath: join(account, 'auth.json'), modelsPath: null,
    modelsStorePath: join(account, 'models-store.json'), allowModelNetwork: false, refreshOnCreate: false,
  });
  modelRuntime.registerProvider('mpx-probe', {
    api: 'openai-completions', apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:1',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1000 }],
  });
  const model = modelRuntime.getModel('mpx-probe', 'fixture');
  assert.ok(model);

  const events = createEventBus();
  let child;
  events.on('mpx:pack-probe', (value) => { child = value; });
  const settings = SettingsManager.create(project, account);
  // The launcher hands the parent its packs as `--skill` paths.
  const loader = new DefaultResourceLoader({
    cwd: project, agentDir: account, settingsManager: settings, eventBus: events,
    additionalSkillPaths: [alphaPack], noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  ({ session } = await createAgentSession({
    cwd: project, agentDir: account, modelRuntime, model, resourceLoader: loader,
    settingsManager: settings, sessionManager: SessionManager.inMemory(project), tools: [],
  }));
  await session.bindExtensions({});
  const parentOrcaLoads = await countOrcaLoads();
  await session.prompt('/mpx-pack-probe');
  assert.ok(child, 'probe event missing');

  const output = { child, parentOrcaLoads, childOrcaLoads: await countOrcaLoads() - parentOrcaLoads, providerRequests: 0 };
  assert.deepEqual(child, { alphaCount: 1, accountNative: true });
  assert.ok(parentOrcaLoads > 0);
  assert.equal(output.childOrcaLoads, 0);
  console.log(JSON.stringify(output, null, 2));
} finally {
  session?.dispose();
  await rm(root, { recursive: true, force: true });
}
