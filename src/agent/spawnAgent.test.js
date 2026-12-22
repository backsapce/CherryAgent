import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import config from '../config/config.js';
import { getAgent, updateAgentConfig } from '../agents/agents.js';
import llm from '../models/llm.js';
import { getEnabledToolSchemas, registry } from './tools.js';
import { runAgentLoop } from './loop.js';
import { compactToolResultForModel } from './toolObservation.js';
import { prepareSandboxToolConfig } from './sandboxToolConfig.js';
import { REMOTE_TOOL_SCHEMAS } from '../../server/agent-runtime.js';

const TEST_USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

const PARENT_PROFILE = 'profile-parent';
const CHILD_PROFILE = 'profile-child';

let rootDir;

const originalGetLanguageModel = llm.getLanguageModel;
const originalGetActiveConfig = llm.getActiveConfig;
const originalGetRuntimeConfig = llm.getRuntimeConfig;

beforeEach(async () => {
  rootDir = new TestDirectoryHandle();
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      storage: {
        getDirectory: async () => rootDir,
      },
    },
  });
  await config.init();
});

afterEach(() => {
  llm.getLanguageModel = originalGetLanguageModel;
  llm.getActiveConfig = originalGetActiveConfig;
  llm.getRuntimeConfig = originalGetRuntimeConfig;
});

test('spawn_agent is hidden from delegated runs (depth gating)', () => {
  const depthZero = getEnabledToolSchemas({ agentId: 'agent-a', llmProfileId: PARENT_PROFILE, subAgentDepth: 0 });
  assert.ok(depthZero.some((tool) => tool.name === 'spawn_agent'));

  const depthOne = getEnabledToolSchemas({ agentId: 'agent-a', llmProfileId: PARENT_PROFILE, subAgentDepth: 1 });
  assert.ok(!depthOne.some((tool) => tool.name === 'spawn_agent'));
});

test('runtime tool catalogs match except browser-only storage tools', () => {
  const browser = registry.getSchemas();
  const sandbox = new Map(REMOTE_TOOL_SCHEMAS.map((tool) => [tool.name, tool]));
  assert.deepEqual(browser.filter(({ name }) => !sandbox.has(name)).map(({ name }) => name).sort(), [
    'display_browser_image', 'list_browser_files', 'memory', 'read_browser_file', 'write_browser_file',
  ]);
  for (const [name, schema] of sandbox) {
    const other = browser.find((tool) => tool.name === name);
    assert.deepEqual(other?.parameters, schema.parameters, name);
  }
});

test('sandbox roster sends profiles only for the current agent and same sandbox delegates', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { href: 'https://app.example/' } } });
  try {
    await config.set('agentsList', [
      { id: 'agent-current', name: 'Current' },
      { id: 'agent-same', name: 'Same', runtimeMode: 'sandbox', sandboxUrl: 'https://sandbox.example/agent', llmProfileId: CHILD_PROFILE },
      { id: 'agent-other', name: 'Other', runtimeMode: 'sandbox', sandboxUrl: 'https://elsewhere.example', llmProfileId: 'private-other' },
      { id: 'agent-browser', name: 'Browser', runtimeMode: 'browser', sandboxUrl: 'https://sandbox.example', llmProfileId: 'private-browser' },
    ]);
    llm.getActiveConfig = () => ({ configured: true });
    const requestedProfiles = [];
    llm.getRuntimeConfig = (profile) => {
      requestedProfiles.push(profile);
      return { provider: 'openai', model: 'custom-child', apiKey: 'child-key' };
    };
    const options = {
      agentId: 'agent-current', sandboxUrl: 'https://sandbox.example', llmProfileId: PARENT_PROFILE,
    };
    const enabled = await prepareSandboxToolConfig(options);
    assert.deepEqual(enabled.delegates.map(({ id }) => id), ['agent-current', 'agent-same']);
    assert.deepEqual(requestedProfiles, [CHILD_PROFILE]);
    await config.set('tools.disabled', ['spawn_agent']);
    assert.deepEqual(await prepareSandboxToolConfig(options), { delegates: [], disabledTools: ['spawn_agent'] });
    assert.deepEqual(requestedProfiles, [CHILD_PROFILE]);
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('agent effort persists across reloads and resets on changing the default profile', async () => {
  await config.set('agentsList', [
    { id: 'agent-a', llmProfileId: PARENT_PROFILE },
    { id: 'agent-b', llmProfileId: PARENT_PROFILE, reasoningEffort: 'invalid' },
  ]);
  await updateAgentConfig('agent-a', { reasoningEffort: 'high' });
  await updateAgentConfig('agent-a', { runtimeMode: 'sandbox' });
  await config.init();
  assert.equal((await getAgent('agent-a')).reasoningEffort, 'high');
  assert.equal((await getAgent('agent-b')).reasoningEffort, null);
  await updateAgentConfig('agent-a', { llmProfileId: CHILD_PROFILE });
  assert.equal((await getAgent('agent-a')).reasoningEffort, null);
});

test('agents sharing a sandbox profile keep separate effort settings and inherit profile or global defaults', async (t) => {
  const sandboxUrl = 'https://sandbox.example';
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { href: 'https://app.example/' } } });
  t.after(async () => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
    await config.set('llm', null);
    await llm.init();
  });
  await config.set('llm', {
    schemaVersion: 2,
    providers: { test: { type: 'openai', apiKey: 'test-key' } },
    llms: {
      [PARENT_PROFILE]: { providerId: 'test', model: 'gpt-5', reasoningEffort: 'medium' },
      [CHILD_PROFILE]: { providerId: 'test', model: 'gpt-5-mini' },
    },
  });
  await llm.init();
  await config.set('reasoning.defaultEffort', 'low');
  const shared = { runtimeMode: 'sandbox', sandboxUrl, llmProfileId: PARENT_PROFILE };
  await config.set('agentsList', [
    { ...shared, id: 'caller', reasoningEffort: 'high' },
    { ...shared, id: 'own', reasoningEffort: 'low' },
    { ...shared, id: 'inherit' },
    { ...shared, id: 'first', llmProfileId: null, reasoningEffort: 'high' },
  ]);
  const caller = await getAgent('caller');
  const { reasoningEffort } = llm.getRuntimeConfig(PARENT_PROFILE, caller);
  assert.equal(reasoningEffort, 'high');
  assert.equal(llm.getRuntimeConfig(CHILD_PROFILE, caller).reasoningEffort, 'low');
  const { delegates } = await prepareSandboxToolConfig({ agentId: caller.id, sandboxUrl, llmProfileId: PARENT_PROFILE, reasoningEffort });
  assert.deepEqual(delegates.map(({ id, modelConfig }) => [id, modelConfig?.reasoningEffort ?? null]), [
    ['caller', null], ['own', 'low'], ['inherit', 'medium'], ['first', null],
  ]);
  assert.equal(llm.getActiveConfig(PARENT_PROFILE).reasoningEffort, 'medium');
});

test('spawn_agent results keep a larger model-context budget than regular tools', () => {
  const long = 'x'.repeat(60_000);
  const compactedDefault = compactToolResultForModel({ name: 'execute_command' }, long, { contextWindow: 200_000 });
  const compactedSpawn = compactToolResultForModel({ name: 'spawn_agent' }, long, { contextWindow: 200_000 });

  assert.ok(compactedDefault.length <= 8_500);
  assert.ok(compactedSpawn.length <= 20_500);
  assert.ok(compactedSpawn.length > compactedDefault.length);
});

test('unknown or ambiguous agent names fail per task without starting a run', async () => {
  await config.set('agentsList', [
    { id: 'agent-aaa111', name: 'dup', createdAt: new Date().toISOString() },
    { id: 'agent-bbb222', name: 'dup', createdAt: new Date().toISOString() },
  ]);
  const ctx = { agentId: 'agent-aaa111', agentName: 'dup', llmProfileId: PARENT_PROFILE, subAgentDepth: 0 };

  const missing = await registry.dispatch('spawn_agent', { task: 'do it', agent_name: 'ghost' }, ctx);
  assert.match(missing, /Delegated agent task for ghost failed: Agent not found: ghost/);

  const ambiguous = await registry.dispatch('spawn_agent', { task: 'do it', agent_name: 'dup' }, ctx);
  assert.match(ambiguous, /Multiple agents are named "dup" \(agent-aaa111, agent-bbb222\)/);
  assert.match(ambiguous, /agent_id/);
});

test('a failed task no longer hides sibling results, and sub-agent usage is aggregated', async () => {
  await config.set('agentsList', [
    { id: 'agent-alpha01', name: 'alpha', createdAt: new Date().toISOString() },
  ]);
  const capturedProfiles = [];
  llm.getLanguageModel = (profileId) => {
    capturedProfiles.push(profileId);
    return createTextModel('sub report');
  };

  const events = [];
  const result = await runAgentLoop({
    ...parentRunOptions('agent-alpha01', 'alpha'),
    languageModel: createSpawningParentModel({
      tasks: [
        { task: 'task one' },
        { task: 'task two', agent_name: 'missing-agent' },
      ],
    }),
    onEvent: (event) => events.push(event),
  });

  const spawnCall = result.toolCalls.find((toolCall) => toolCall.name === 'spawn_agent');
  assert.equal(spawnCall.status, 'completed');
  assert.match(spawnCall.result, /Agent alpha \(agent-alpha01\) completed\./);
  assert.match(spawnCall.result, /sub report/);
  assert.match(spawnCall.result, /Delegated agent task for missing-agent failed: Agent not found: missing-agent/);

  // The surviving task must not be lost behind the failed one.
  assert.ok(spawnCall.result.indexOf('completed.') < spawnCall.result.indexOf('failed:'));

  // Sub-agent tokens are folded into the turn totals: parent made two model
  // calls (2 tokens each) and the sub-agent made one.
  assert.equal(result.usage.turn_prompt_tokens, 3);
  assert.equal(result.usage.turn_completion_tokens, 3);
  assert.equal(result.usage.turn_total_tokens, 6);

  // The caller profile is inherited when the agent has no profile of its own.
  assert.deepEqual(capturedProfiles, [PARENT_PROFILE]);

  // Sub-agent progress is surfaced through the parent's tool-status events.
  assert.ok(events.some((event) => (
    event.type === 'tool-status'
    && event.toolName === 'spawn_agent'
    && /\[alpha\] finished \(1 model calls\)/.test(event.terminalOutput || '')
  )));
});

test('a delegated agent uses its own configured model profile', async () => {
  await config.set('agentsList', [
    { id: 'agent-alpha01', name: 'alpha', createdAt: new Date().toISOString(), llmProfileId: CHILD_PROFILE, reasoningEffort: 'high' },
  ]);
  const capturedProfiles = [];
  llm.getActiveConfig = (profileId) => (profileId === CHILD_PROFILE
    ? { id: CHILD_PROFILE, configured: true, provider: 'anthropic', model: 'claude-test', contextWindow: 12_345 }
    : { id: null, configured: false });
  llm.getLanguageModel = (profileId, agent) => {
    capturedProfiles.push([profileId, agent.reasoningEffort]);
    return createTextModel('sub report');
  };

  const result = await runAgentLoop({
    ...parentRunOptions('agent-alpha01', 'alpha'),
    languageModel: createSpawningParentModel({ task: 'single task' }),
  });

  const spawnCall = result.toolCalls.find((toolCall) => toolCall.name === 'spawn_agent');
  assert.equal(spawnCall.status, 'completed');
  assert.match(spawnCall.result, /Agent alpha \(agent-alpha01\) completed\./);
  assert.deepEqual(capturedProfiles, [[CHILD_PROFILE, 'high']]);
});

test('tasks sharing one workspace run sequentially while distinct workspaces stay parallel', async () => {
  await config.set('agentsList', [
    { id: 'agent-alpha01', name: 'alpha', createdAt: new Date().toISOString() },
    { id: 'agent-beta002', name: 'beta', createdAt: new Date().toISOString() },
  ]);

  const sameWorkspace = await runWithConcurrencyTracking('agent-alpha01', 'alpha', {
    tasks: [{ task: 'task one' }, { task: 'task two' }],
  });
  assert.equal(sameWorkspace.maxActive, 1);
  assert.equal(sameWorkspace.completed, 2);

  const distinctWorkspaces = await runWithConcurrencyTracking('agent-alpha01', 'alpha', {
    tasks: [
      { task: 'task one', agent_name: 'alpha' },
      { task: 'task two', agent_name: 'beta' },
    ],
  });
  assert.equal(distinctWorkspaces.maxActive, 2);
  assert.equal(distinctWorkspaces.completed, 2);
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function runWithConcurrencyTracking(agentId, agentName, spawnInput) {
  let active = 0;
  let maxActive = 0;
  let completed = 0;
  llm.getLanguageModel = () => new MockLanguageModelV3({
    doStream: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      completed += 1;
      return {
        stream: simulateReadableStream({
          chunks: textChunks('sub report'),
          initialDelayInMs: null,
          chunkDelayInMs: null,
        }),
      };
    },
  });

  const result = await runAgentLoop({
    ...parentRunOptions(agentId, agentName),
    languageModel: createSpawningParentModel(spawnInput),
  });
  const spawnCall = result.toolCalls.find((toolCall) => toolCall.name === 'spawn_agent');
  assert.equal(spawnCall.status, 'completed');
  return { maxActive, completed };
}

function parentRunOptions(agentId, agentName) {
  return {
    messages: [{ role: 'user', content: 'delegate work' }],
    maxRounds: 6,
    autoSummarize: false,
    agentId,
    llmProfileId: PARENT_PROFILE,
    provider: 'openai',
    model: 'gpt-4o-test',
    contextWindow: 100_000,
    toolSchemas: getEnabledToolSchemas({ agentId, llmProfileId: PARENT_PROFILE, subAgentDepth: 0 }),
    runtimeContext: {
      workspaceDirName: agentId,
      activeAgent: { id: agentId, name: agentName },
      memorySnapshot: { memory: null, user: null },
      skillsList: '',
      agentIdentity: null,
    },
  };
}

function createSpawningParentModel(spawnInput) {
  let callCount = 0;
  return new MockLanguageModelV3({
    doStream: async () => {
      callCount += 1;
      if (callCount === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start', warnings: [] },
              {
                type: 'tool-call',
                toolCallId: 'call-spawn',
                toolName: 'spawn_agent',
                input: JSON.stringify(spawnInput),
              },
              { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage: TEST_USAGE },
            ],
            initialDelayInMs: null,
            chunkDelayInMs: null,
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: textChunks('delegation finished'),
          initialDelayInMs: null,
          chunkDelayInMs: null,
        }),
      };
    },
  });
}

function createTextModel(text) {
  return new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: textChunks(text),
        initialDelayInMs: null,
        chunkDelayInMs: null,
      }),
    }),
  });
}

function textChunks(text) {
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 'text-1' },
    { type: 'text-delta', id: 'text-1', delta: text },
    { type: 'text-end', id: 'text-1' },
    { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage: TEST_USAGE },
  ];
}

class TestDirectoryHandle {
  kind = 'directory';

  constructor() {
    this.entries = new Map();
  }

  async getDirectoryHandle(name, options = {}) {
    const existing = this.entries.get(name);
    if (existing) {
      if (existing.kind !== 'directory') throw new Error(`${name} is not a directory`);
      return existing;
    }
    if (!options.create) throw new Error(`Directory not found: ${name}`);
    const dir = new TestDirectoryHandle();
    this.entries.set(name, dir);
    return dir;
  }

  async getFileHandle(name, options = {}) {
    const existing = this.entries.get(name);
    if (existing) {
      if (existing.kind !== 'file') throw new Error(`${name} is not a file`);
      return existing;
    }
    if (!options.create) throw new Error(`File not found: ${name}`);
    const file = new TestFileHandle();
    this.entries.set(name, file);
    return file;
  }

  async removeEntry(name) {
    if (!this.entries.delete(name)) throw new Error(`Entry not found: ${name}`);
  }

  async *[Symbol.asyncIterator]() {
    for (const entry of this.entries) {
      yield entry;
    }
  }
}

class TestFileHandle {
  kind = 'file';

  constructor() {
    this.content = '';
  }

  async getFile() {
    return {
      text: async () => this.content,
    };
  }

  async createWritable() {
    const chunks = [];
    return {
      write: async (content) => {
        chunks.push(String(content));
      },
      close: async () => {
        this.content = chunks.join('');
      },
    };
  }
}
