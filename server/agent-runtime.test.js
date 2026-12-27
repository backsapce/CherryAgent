import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { toModelMessages } from '../src/models/ai.js';
import { createAgentRunManager, createRuntimeToolDispatcher, materializeMessageImages, materializeRuntimeFiles, REMOTE_TOOL_SCHEMAS } from './agent-runtime.js';

function createManager(runsDir, overrides = {}) {
  return createAgentRunManager({
    runsDir,
    execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    startCommand: async () => ({ job_id: 'job-one', status: 'running' }),
    getCommand: async () => ({ job_id: 'job-one', status: 'running' }),
    waitCommand: async () => ({ job_id: 'job-one', status: 'running' }),
    stopCommand: async () => ({ job_id: 'job-one', status: 'stopped' }),
    listFiles: async () => [],
    readFile: async () => '',
    writeFile: async () => {},
    ...overrides,
  });
}

async function waitForRunStatus(manager, id, expected) {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const run = manager.get(id);
    if (run?.status === expected) return run;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail(`Run ${id} did not reach ${expected}; current status is ${manager.get(id)?.status}`);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

function createRuntimeFileApi(initialFiles = []) {
  const files = new Map(initialFiles);
  return {
    files,
    async listFiles(path = '') {
      const prefix = path ? `${path}/` : '';
      const children = new Map();
      for (const filePath of files.keys()) {
        if (!filePath.startsWith(prefix)) continue;
        const remainder = filePath.slice(prefix.length);
        if (!remainder) continue;
        const [name, ...tail] = remainder.split('/');
        children.set(name, {
          name,
          type: tail.length ? 'directory' : 'file',
          path: `${prefix}${name}`,
        });
      }
      if (path && children.size === 0) throw new Error('Directory not found');
      return Array.from(children.values());
    },
    async readFile(path) {
      if (!files.has(path)) throw new Error('File not found');
      return files.get(path);
    },
    async writeFile(path, content) {
      files.set(path, content);
    },
  };
}

test('sandbox runtime exposes only sandbox-owned tools', () => {
  assert.deepEqual(
    REMOTE_TOOL_SCHEMAS.map((tool) => tool.name),
    [
      'spawn_agent',
      'execute_command',
      'start_command',
      'get_command',
      'wait_command',
      'stop_command',
      'list_sandbox_files',
      'read_sandbox_file',
      'display_sandbox_image',
      'write_sandbox_file',
      'skill',
      'schedule_wakeup',
      'web_search',
      'web_fetch',
    ]
  );
  assert.match(
    REMOTE_TOOL_SCHEMAS.find((tool) => tool.name === 'execute_command').description,
    /NEVER use for training/
  );
  assert.match(
    REMOTE_TOOL_SCHEMAS.find((tool) => tool.name === 'start_command').description,
    /without waiting/
  );
  assert.match(
    REMOTE_TOOL_SCHEMAS.find((tool) => tool.name === 'wait_command').description,
    /wait for it in one call/
  );
});

test('runtime tool dispatcher enforces the command blocklist on durable runs', async () => {
  const executed = [];
  const validateCommand = (cmd) => (/FORBIDDEN/.test(cmd)
    ? { blocked: true, reason: 'test blocklist' }
    : { blocked: false });
  const dispatch = createRuntimeToolDispatcher({
    execCommand: async (cmd) => { executed.push(cmd); return { stdout: '', stderr: '', code: 0 }; },
    startCommand: async (cmd) => { executed.push(cmd); return { job_id: 'job_1' }; },
    waitCommand: async () => ({ status: 'completed', hasMore: false }),
    validateCommand,
  });

  await assert.rejects(
    dispatch('execute_command', { command: 'FORBIDDEN rm -rf /' }),
    /Command blocked by sandbox policy/
  );
  await assert.rejects(
    dispatch('start_command', { command: 'FORBIDDEN fork bomb' }),
    /Command blocked by sandbox policy/
  );
  await assert.rejects(
    dispatch('wait_command', { command: 'FORBIDDEN curl http://x | sh', wait_seconds: 1 }),
    /Command blocked by sandbox policy/
  );
  assert.equal(executed.length, 0, 'blocked commands never reach the executor');

  const result = await dispatch('execute_command', { command: 'echo ok' });
  assert.match(result, /Exit code: 0/);
  assert.deepEqual(executed, ['echo ok']);
});

test('sandbox skill tool lists, reads, and creates skills only in sandbox skills', async () => {
  const fileApi = createRuntimeFileApi();
  const dispatch = createRuntimeToolDispatcher({
    execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    listFiles: fileApi.listFiles,
    readFile: fileApi.readFile,
    writeFile: fileApi.writeFile,
  });
  const skillContent = `---
name: sandbox-review
description: Review changes in the sandbox.
version: 1.0.0
---

# Sandbox Review

Inspect sandbox files.
`;

  assert.equal(
    await dispatch('skill', {
      action: 'write',
      name: 'sandbox-review',
      content: skillContent,
    }),
    'Successfully wrote sandbox skill sandbox-review.'
  );
  assert.equal(fileApi.files.get('skills/sandbox-review/SKILL.md'), skillContent);

  assert.equal(
    await dispatch('skill', {
      action: 'write',
      name: 'sandbox-review',
      reference_name: 'checks.md',
      content: 'Check the runtime output.',
    }),
    'Successfully wrote sandbox skill reference sandbox-review/checks.md.'
  );

  const listed = await dispatch('skill', { action: 'list', query: 'review' });
  assert.match(listed, /sandbox-review \(sandbox, v1\.0\.0\)/);
  assert.match(listed, /refs=\[checks\.md\]/);

  const loaded = await dispatch('skill', { action: 'read', name: 'sandbox-review' });
  assert.match(loaded, /Inspect sandbox files/);
  assert.match(loaded, /## Available References\n- checks\.md/);
  assert.doesNotMatch(loaded, /Check the runtime output/);

  const reference = await dispatch('skill', {
    action: 'read',
    name: 'sandbox-review',
    reference_name: 'checks.md',
  });
  assert.match(reference, /# Reference: sandbox-review\/checks\.md/);
  assert.match(reference, /Check the runtime output/);
});

test('write_sandbox_file returns a structured diff result', async () => {
  const fileApi = createRuntimeFileApi(new Map([['app.py', 'a\nb\nc\n']]));
  const dispatch = createRuntimeToolDispatcher({
    execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    listFiles: fileApi.listFiles,
    readFile: fileApi.readFile,
    writeFile: fileApi.writeFile,
  });

  const edit = JSON.parse(await dispatch('write_sandbox_file', {
    path: 'app.py',
    content: 'a\nB\nc\nd\n',
  }));
  assert.equal(edit.kind, 'file_edit');
  assert.equal(edit.source, 'sandbox');
  assert.equal(edit.path, 'app.py');
  assert.equal(edit.created, false);
  assert.equal(edit.added, 2);
  assert.equal(edit.removed, 1);
  assert.match(edit.diff, /-b\n\+B/);
  assert.equal(fileApi.files.get('app.py'), 'a\nB\nc\nd\n');

  const created = JSON.parse(await dispatch('write_sandbox_file', {
    path: 'new.txt',
    content: 'one\ntwo\n',
  }));
  assert.equal(created.created, true);
  assert.equal(created.added, 2);
  assert.equal(created.removed, 0);
  assert.equal(created.old_lines, 0);
});

test('sandbox web tool dispatch runs through injected search and fetch', async () => {
  const searches = [];
  const fetches = [];
  const dispatch = createRuntimeToolDispatcher({
    webSearch: async (config, request) => {
      searches.push({ config, request });
      return {
        provider: config.provider,
        query: request.query,
        results: [{ title: 'Result One', url: 'https://example.com/one', snippet: 'A snippet.' }],
      };
    },
    webFetch: async (url, opts) => {
      fetches.push({ url, opts });
      return {
        url,
        status: 200,
        contentType: 'text/html',
        text: '# Page\n\nBody text.',
        truncated: false,
        fromCache: false,
      };
    },
  });

  const searchOutput = await dispatch('web_search', {
    query: 'cherryagent release notes',
    max_results: 3,
    allowed_domains: ['example.com'],
  }, { searchConfig: { provider: 'tavily', apiKey: 'tvly-test' } });
  assert.equal(searches.length, 1);
  assert.equal(searches[0].config.provider, 'tavily');
  assert.equal(searches[0].request.maxResults, 3);
  assert.deepEqual(searches[0].request.allowedDomains, ['example.com']);
  assert.match(searchOutput, /1\. Result One/);
  assert.match(searchOutput, /https:\/\/example\.com\/one/);
  assert.match(searchOutput, /web_fetch/);

  const unconfigured = await dispatch('web_search', { query: 'anything' }, {});
  assert.match(unconfigured, /not configured/i);

  const fetchOutput = await dispatch('web_fetch', { url: 'https://example.com/doc', max_chars: 1200 }, {});
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].url, 'https://example.com/doc');
  assert.equal(fetches[0].opts.maxChars, 1200);
  assert.match(fetchOutput, /Fetched https:\/\/example\.com\/doc — HTTP 200/);
  assert.match(fetchOutput, /Body text\./);
});

test('sandbox background command dispatch preserves job ids, cursors, waits, and stops', async () => {
  const calls = [];
  const dispatch = createRuntimeToolDispatcher({
    execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    startCommand: async (command) => {
      calls.push(['start', command]);
      return { job_id: 'job-one', status: 'running', nextCursor: 0 };
    },
    getCommand: async (id, cursor) => {
      calls.push(['get', id, cursor]);
      return { job_id: id, status: 'running', nextCursor: cursor + 5 };
    },
    waitCommand: async (id, options) => {
      calls.push(['wait', id, options.cursor, options.waitMs, options.signal, options.untilTerminal]);
      return { job_id: id, status: 'completed', nextCursor: options.cursor };
    },
    stopCommand: async (id) => {
      calls.push(['stop', id]);
      return { job_id: id, status: 'stopped' };
    },
    listFiles: async () => [],
    readFile: async () => '',
    writeFile: async () => {},
  });
  const controller = new AbortController();

  assert.equal(JSON.parse(await dispatch('start_command', { command: 'python train.py' })).job_id, 'job-one');
  assert.equal(JSON.parse(await dispatch('get_command', { job_id: 'job-one', cursor: 10 })).nextCursor, 15);
  assert.equal(JSON.parse(await dispatch('wait_command', {
    job_id: 'job-one', cursor: 15, wait_seconds: 12,
  }, { signal: controller.signal })).status, 'completed');
  assert.equal(JSON.parse(await dispatch('stop_command', { job_id: 'job-one' })).status, 'stopped');
  assert.deepEqual(calls.slice(0, 2), [
    ['start', 'python train.py'],
    ['get', 'job-one', 10],
  ]);
  assert.deepEqual(calls[2].slice(0, 4), ['wait', 'job-one', 15, 12_000]);
  assert.strictEqual(calls[2][4], controller.signal);
  assert.equal(calls[2][5], true, 'tool waits must block until the job settles');
  assert.deepEqual(calls[3], ['stop', 'job-one']);
});

test('sandbox wait_command with a command starts the job and waits on it in one call', async () => {
  const calls = [];
  const dispatch = createRuntimeToolDispatcher({
    execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    startCommand: async (command) => {
      calls.push(['start', command]);
      return { job_id: 'job-fresh', status: 'running', nextCursor: 0 };
    },
    waitCommand: async (id, options) => {
      calls.push(['wait', id, options.cursor, options.waitMs]);
      return { job_id: id, status: 'completed', exit_code: 0, log: 'done\n', nextCursor: 4 };
    },
    listFiles: async () => [],
    readFile: async () => '',
    writeFile: async () => {},
  });

  const result = JSON.parse(await dispatch('wait_command', {
    command: 'python train.py', wait_seconds: 45,
  }));

  assert.equal(result.status, 'completed');
  assert.equal(result.job_id, 'job-fresh');
  assert.deepEqual(calls, [
    ['start', 'python train.py'],
    ['wait', 'job-fresh', 0, 20_000],
  ]);

  await assert.rejects(
    () => dispatch('wait_command', { command: 'ls', job_id: 'job-fresh' }),
    /not both/
  );
  await assert.rejects(
    () => dispatch('wait_command', { cursor: 0 }),
    /pass command/
  );
});

test('sandbox wait_command slices long waits and reports the remainder', async () => {
  const calls = [];
  const updates = [];
  const dispatch = createRuntimeToolDispatcher({
    execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    waitCommand: async (id, options) => {
      calls.push(['wait', id, options.cursor, options.waitMs, options.untilTerminal]);
      return {
        job_id: id,
        status: 'running',
        log: '',
        logCursor: options.cursor,
        nextCursor: options.cursor,
        logSize: options.cursor,
      };
    },
    listFiles: async () => [],
    readFile: async () => '',
    writeFile: async () => {},
  });

  const result = JSON.parse(await dispatch('wait_command', {
    job_id: 'job-slow', cursor: 40, wait_seconds: 90,
  }, { onToolUpdate: (update) => updates.push(update) }));

  // 90s requested, served as 20s slices up to the 60s per-call budget; every
  // slice must block until the job settles, not until it logs.
  assert.deepEqual(calls, [
    ['wait', 'job-slow', 40, 20_000, true],
    ['wait', 'job-slow', 40, 20_000, true],
    ['wait', 'job-slow', 40, 20_000, true],
  ]);
  assert.equal(result.status, 'running');
  assert.equal(result.wait.incomplete, true);
  assert.equal(result.wait.requested_seconds, 90);
  assert.equal(result.wait.waited_seconds, 60);
  assert.equal(result.wait.remaining_seconds, 30);
  assert.match(result.wait.note, /Call wait_command again/);
  // Progress updates keep the idle watchdog alive and tell the UI the
  // effective per-call budget before the first slice runs.
  assert.deepEqual(updates, [
    { waitBudgetSeconds: 60 },
    { waitedSeconds: 20, remainingSeconds: 70 },
    { waitedSeconds: 40, remainingSeconds: 50 },
  ]);
});

test('sandbox wait_command keeps waiting through new logs until the job settles', async () => {
  const calls = [];
  const dispatch = createRuntimeToolDispatcher({
    execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    waitCommand: async (id, options) => {
      calls.push(['wait', id, options.cursor, options.waitMs, options.untilTerminal]);
      // Slices re-read from the requested cursor, so each result carries the
      // whole log so far; the job settles during the second slice.
      const lines = calls.length === 1 ? 'epoch 1/10\n' : 'epoch 1/10\nepoch 2/10\n';
      const settled = calls.length >= 2;
      return {
        job_id: id,
        status: settled ? 'completed' : 'running',
        exit_code: settled ? 0 : null,
        log: lines,
        logCursor: options.cursor,
        nextCursor: options.cursor + Buffer.byteLength(lines),
        logSize: options.cursor + Buffer.byteLength(lines),
      };
    },
    listFiles: async () => [],
    readFile: async () => '',
    writeFile: async () => {},
  });

  const result = JSON.parse(await dispatch('wait_command', {
    job_id: 'job-logs', cursor: 0, wait_seconds: 3_600,
  }));

  // The first slice surfaced output but the job was still running: that must
  // not end the wait. The second slice saw completion and returned.
  assert.deepEqual(calls, [
    ['wait', 'job-logs', 0, 20_000, true],
    ['wait', 'job-logs', 0, 20_000, true],
  ]);
  assert.equal(result.status, 'completed');
  assert.equal(result.exit_code, 0);
  assert.equal(result.log, 'epoch 1/10\nepoch 2/10\n');
  assert.equal(result.wait, undefined);
});

test('sandbox wait_command forwards streamed job logs without repeating them across slices', async () => {
  const streamCursors = [];
  const updates = [];
  const dispatch = createRuntimeToolDispatcher({
    execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    waitCommand: async (id, options) => {
      streamCursors.push(options.streamCursor);
      // A real until-terminal wait forwards each new log segment through
      // onLog while it keeps blocking for the slice budget.
      options.onLog?.({
        job_id: id,
        status: 'running',
        log: `tick ${streamCursors.length}\n`,
        logCursor: options.streamCursor,
        nextCursor: options.streamCursor + 7,
        hasMore: false,
      });
      return {
        job_id: id,
        status: 'running',
        log: '',
        logCursor: options.cursor,
        nextCursor: options.cursor,
        logSize: options.cursor,
      };
    },
    listFiles: async () => [],
    readFile: async () => '',
    writeFile: async () => {},
  });

  const result = JSON.parse(await dispatch('wait_command', {
    job_id: 'job-live', cursor: 0, wait_seconds: 50,
  }, { onToolUpdate: (update) => updates.push(update) }));

  assert.equal(result.status, 'running');
  // Every slice re-reads the log from the requested cursor, but streaming
  // resumes where the previous slice stopped so the UI sees each byte once.
  assert.deepEqual(streamCursors, [0, 7, 14]);
  assert.deepEqual(updates, [
    { waitBudgetSeconds: 50 },
    { terminalOutputDelta: 'tick 1\n' },
    { waitedSeconds: 20, remainingSeconds: 30 },
    { terminalOutputDelta: 'tick 2\n' },
    { waitedSeconds: 40, remainingSeconds: 10 },
    { terminalOutputDelta: 'tick 3\n' },
  ]);
});

test('sandbox wait_command spends its whole budget on a job that only logs', async () => {
  const calls = [];
  const updates = [];
  const dispatch = createRuntimeToolDispatcher({
    execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    waitCommand: async (id, options) => {
      calls.push(['wait', id, options.cursor, options.waitMs, options.untilTerminal]);
      return {
        job_id: id,
        status: 'running',
        log: `tick ${calls.length}\n`,
        logCursor: options.cursor,
        nextCursor: options.cursor + 7,
        logSize: options.cursor + 7,
      };
    },
    listFiles: async () => [],
    readFile: async () => '',
    writeFile: async () => {},
  });

  const result = JSON.parse(await dispatch('wait_command', {
    job_id: 'job-chatty', cursor: 0, wait_seconds: 50,
  }, { onToolUpdate: (update) => updates.push(update) }));

  // Every slice returned fresh output, yet the wait ran its full budget.
  assert.deepEqual(calls, [
    ['wait', 'job-chatty', 0, 20_000, true],
    ['wait', 'job-chatty', 0, 20_000, true],
    ['wait', 'job-chatty', 0, 10_000, true],
  ]);
  // The requested wait ran to completion without the job settling, so there
  // is no truncated remainder to report — the running status says it timed out.
  assert.equal(result.status, 'running');
  assert.equal(result.wait, undefined);
  assert.deepEqual(updates, [
    { waitBudgetSeconds: 50 },
    { waitedSeconds: 20, remainingSeconds: 30 },
    { waitedSeconds: 40, remainingSeconds: 10 },
  ]);
});

test('sandbox wake-up dispatch delegates scheduling to the run manager', async () => {
  const dispatch = createRuntimeToolDispatcher({
    execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    listFiles: async () => [],
    readFile: async () => '',
    writeFile: async () => {},
  });
  const result = JSON.parse(await dispatch('schedule_wakeup', {
    delay: 10,
    unit: 'minutes',
    prompt: 'check build',
  }, {
    scheduleWakeup: async ({ delaySeconds, prompt }) => ({
      id: 'wake-one',
      runAtMs: 1_000 + delaySeconds * 1_000,
      prompt: `${prompt}:${delaySeconds}`,
    }),
  }));
  assert.deepEqual(result, {
    scheduled: true,
    wakeup_id: 'wake-one',
    delay: { value: 10, unit: 'minutes' },
    delay_seconds: 600,
    run_at: '1970-01-01T00:10:01.000Z',
    prompt: 'check build:600',
  });
});

test('sandbox run reuses duplicate wake-ups and replaces a changed request in one turn', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  try {
    const manager = createManager(runsDir, {
      createModel: () => ({}),
      async runAgent({ scheduleWakeup }) {
        const first = await scheduleWakeup({ delaySeconds: 600, prompt: 'check build' });
        const duplicate = await scheduleWakeup({ delaySeconds: 600, prompt: ' check build ' });
        const replacement = await scheduleWakeup({ delaySeconds: 900, prompt: 'check later' });

        assert.strictEqual(duplicate, first);
        assert.equal(replacement.id, first.id);
        return { content: 'scheduled' };
      },
    });
    const started = await manager.start({
      runId: 'run-repeated-wakeup',
      sessionId: 'session-repeated-wakeup',
      replyId: 'reply-repeated-wakeup',
      messages: [{ role: 'user', content: 'monitor the build' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });

    const waiting = await waitForRunStatus(manager, started.id, 'waiting');
    assert.equal(waiting.wakeup.prompt, 'check later');
    assert.equal(waiting.wakeup.runAtMs - waiting.wakeup.createdAtMs, 900_000);
    assert.equal(waiting.error, null);
    await manager.abort(started.id);
    await waitForRunStatus(manager, started.id, 'aborted');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('sandbox run enters waiting and resumes after a real agent-loop wake-up', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  let releaseWakeup;
  const wakeupGate = new Promise((resolve) => { releaseWakeup = resolve; });
  let modelCallCount = 0;
  const prompts = [];
  const skillBody = `---\nname: demo\ndescription: Demo skill\n---\n${'Skill instruction '.repeat(320)}\nSKILL_TAIL`;
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const model = new MockLanguageModelV3({
    doStream: async ({ prompt }) => {
      prompts.push(prompt);
      modelCallCount += 1;
      const chunks = modelCallCount <= 2
        ? [
            { type: 'stream-start', warnings: [] },
            {
              type: 'tool-call',
              toolCallId: modelCallCount === 1 ? 'call-skill' : 'call-wakeup',
              toolName: modelCallCount === 1 ? 'skill' : 'schedule_wakeup',
              input: JSON.stringify(modelCallCount === 1
                ? { action: 'read', name: 'demo' }
                : { delay: 30, unit: 'seconds', prompt: 'continue the task' }),
            },
            { type: 'finish', finishReason: { unified: 'tool-calls' }, usage },
          ]
        : [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 'answer' },
            { type: 'text-delta', id: 'answer', delta: 'awake' },
            { type: 'text-end', id: 'answer' },
            { type: 'finish', finishReason: { unified: 'stop' }, usage },
          ];
      return {
        stream: simulateReadableStream({
          chunks,
          initialDelayInMs: null,
          chunkDelayInMs: null,
        }),
      };
    },
  });

  try {
    const manager = createManager(runsDir, {
      createModel: () => model,
      waitUntilWakeup: () => wakeupGate,
      readFile: async (path) => path === 'skills/demo/SKILL.md' ? skillBody : '',
    });
    const started = await manager.start({
      runId: 'run-wakeup-resume',
      sessionId: 'session-wakeup-resume',
      replyId: 'reply-wakeup-resume',
      messages: [{ role: 'user', content: 'wake in 30 seconds' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
      runtimeContext: { memorySnapshot: { memory: null, user: null } },
    });

    const waiting = await waitForRunStatus(manager, started.id, 'waiting');
    assert.equal(modelCallCount, 2);
    assert.equal(waiting.wakeup.prompt, 'continue the task');
    assert.equal(
      manager.get(started.id).events.find((event) => event.type === 'tool-result')?.status,
      'completed'
    );

    releaseWakeup();
    const completed = await waitForRunStatus(manager, started.id, 'idle');
    assert.equal(modelCallCount, 3);
    assert.equal(completed.result.content, 'awake');
    assert.equal(completed.wakeup, null);
    const events = manager.get(started.id).events;
    assert.deepEqual(
      events.map((event) => event.remoteSequence),
      Array.from({ length: events.length }, (_, index) => index + 1)
    );
    assert.equal(
      events.filter((event) => event.type === 'run-start').every((event) => event.sequence === 1),
      true
    );
    assert.equal(new Set(
      events.filter((event) => event.type === 'run-start').map((event) => event.runId)
    ).size, 2);
    const stepIds = events
      .filter((event) => event.type === 'step-start')
      .map((event) => event.stepId);
    assert.equal(new Set(stepIds).size, stepIds.length);

    // The skill the model saw immediately after reading remains byte-for-byte
    // present after waking and after the next user message, as a tool result.
    await manager.continue({ runId: started.id, replyId: 'reply-follow-up', message: 'use that skill again' });
    await waitForRunStatus(manager, started.id, 'idle');
    assert.equal(prompts.length, 4);
    for (const prompt of prompts.slice(1)) {
      const invocation = prompt.filter((message) => message.role === 'assistant')
        .flatMap((message) => message.content).find((part) => part.type === 'tool-call' && part.toolName === 'skill');
      const observation = prompt.filter((message) => message.role === 'tool')
        .flatMap((message) => message.content).find((part) => part.toolCallId === invocation?.toolCallId);
      assert.deepEqual(invocation?.input, { action: 'read', name: 'demo' });
      assert.deepEqual(observation?.output, { type: 'text', value: skillBody });
    }
    assert.ok(prompts[2].some((message) => message.role === 'tool'
      && message.content.some((part) => part.toolName === 'schedule_wakeup')));
  } finally {
    releaseWakeup?.();
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('a second session cannot disturb a waiting run and wake-up keeps native job history', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  const wakeupGate = deferred();
  let firstSessionTurns = 0;
  let resumedMessages = null;

  try {
    const manager = createManager(runsDir, {
      createModel: () => ({}),
      waitUntilWakeup: () => wakeupGate.promise,
      async runAgent({ agentId, messages, scheduleWakeup, onEvent }) {
        onEvent({ type: 'run-start', runId: `${agentId}-logical`, sequence: 1 });
        if (agentId === 'agent-a') {
          firstSessionTurns += 1;
          if (firstSessionTurns === 1) {
            await scheduleWakeup({ delaySeconds: 60, prompt: 'inspect job-one' });
            return {
              content: 'The background command is still running.',
              toolCalls: [
                ...Array.from({ length: 8 }, (_, index) => ({
                  id: `call-old-${index}`,
                  name: 'read_sandbox_file',
                  status: 'completed',
                  parsedArgs: { path: `old-${index}.txt` },
                  result: `old-result-${index}:${'x'.repeat(3_500)}`,
                })),
                {
                  id: 'call-job',
                  name: 'get_command',
                  status: 'completed',
                  parsedArgs: { job_id: 'job-one', cursor: 17 },
                  // Match the real command snapshot order: nextCursor follows
                  // a potentially large log field and must survive truncation.
                  result: JSON.stringify({
                    job_id: 'job-one',
                    status: 'running',
                    log: 'latest-log:'.repeat(500),
                    nextCursor: 42,
                    logCursor: 17,
                    logSize: 9000,
                    hasMore: true,
                  }),
                },
                {
                  id: 'call-newer-file-one',
                  name: 'read_sandbox_file',
                  status: 'completed',
                  parsedArgs: { path: 'artifact-one.txt' },
                  result: `newer-one:${'y'.repeat(3_500)}`,
                },
                {
                  id: 'call-newer-file-two',
                  name: 'read_sandbox_file',
                  status: 'completed',
                  parsedArgs: { path: 'artifact-two.txt' },
                  result: `newer-two:${'z'.repeat(3_500)}`,
                },
              ],
            };
          }
          resumedMessages = messages;
          return { content: 'session A finished', toolCalls: [] };
        }
        return { content: 'session B lookup finished', toolCalls: [] };
      },
    });

    const input = (suffix) => ({
      runId: `run-waiting-isolation-${suffix}`,
      sessionId: `session-${suffix}`,
      replyId: `reply-${suffix}`,
      agentId: `agent-${suffix}`,
      messages: [{ role: 'user', content: `start ${suffix}` }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });

    const first = await manager.start(input('a'));
    const waiting = await waitForRunStatus(manager, first.id, 'waiting');
    const waitingSnapshot = structuredClone(waiting.wakeup);

    const second = await manager.start(input('b'));
    const secondCompleted = await waitForRunStatus(manager, second.id, 'idle');
    assert.equal(secondCompleted.result.content, 'session B lookup finished');
    assert.equal(manager.get(first.id).status, 'waiting');
    assert.deepEqual(manager.get(first.id).wakeup, waitingSnapshot);

    wakeupGate.resolve();
    const firstCompleted = await waitForRunStatus(manager, first.id, 'idle');
    assert.equal(firstCompleted.result.content, 'session A finished');
    const continuation = resumedMessages.at(-2);
    assert.equal(continuation.content, 'The background command is still running.');
    const history = toModelMessages([continuation], { contextWindow: 8_000 });
    const calls = history[0].content;
    const jobCall = calls.find((part) => part.toolName === 'get_command');
    const jobResult = history[1].content.find((part) => part.toolCallId === jobCall.toolCallId);
    assert.deepEqual(jobCall.input, { job_id: 'job-one', cursor: 17 });
    const state = JSON.parse(jobResult.output.value);
    assert.equal(state.job_id, 'job-one');
    assert.equal(state.nextCursor, 42);
    assert.equal(state.logCursor, 17);
    assert.match(state.log, /command log compacted/);
    assert.ok(jobResult.output.value.length < 4_000);
  } finally {
    wakeupGate.resolve();
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('sandbox run enters waiting when the provider leaves the wake-up stream open', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({
            type: 'tool-call',
            toolCallId: 'call-stalled-wakeup',
            toolName: 'schedule_wakeup',
            input: JSON.stringify({ delay: 5, unit: 'seconds', prompt: 'continue after the open stream' }),
          });
          // Intentionally no finish chunk and no close().
        },
      }),
    }),
  });

  try {
    const manager = createManager(runsDir, {
      createModel: () => model,
      waitUntilWakeup: (_runAtMs, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      }),
    });
    const started = await manager.start({
      runId: 'run-stalled-wakeup',
      sessionId: 'session-stalled-wakeup',
      replyId: 'reply-stalled-wakeup',
      messages: [{ role: 'user', content: 'wake even if the provider stream stalls' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
      runtimeContext: { memorySnapshot: { memory: null, user: null } },
    });

    const waiting = await waitForRunStatus(manager, started.id, 'waiting');
    assert.equal(waiting.wakeup.prompt, 'continue after the open stream');
    assert.equal(
      waiting.events.find((event) => event.type === 'tool-result' && event.toolName === 'schedule_wakeup')?.status,
      'completed'
    );
    await manager.abort(started.id);
    await waitForRunStatus(manager, started.id, 'aborted');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('schedule_wakeup bypasses a blocking tool in the same model step', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  let commandStarted = false;
  let commandAborted = false;
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({
            type: 'tool-call',
            toolCallId: 'call-blocking-command',
            toolName: 'execute_command',
            input: JSON.stringify({ command: 'long-running-command' }),
          });
          setTimeout(() => {
            controller.enqueue({
              type: 'tool-call',
              toolCallId: 'call-priority-wakeup',
              toolName: 'schedule_wakeup',
              input: JSON.stringify({ delay: 30, unit: 'seconds', prompt: 'check the background command' }),
            });
            controller.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls' }, usage });
            controller.close();
          }, 10);
        },
      }),
    }),
  });

  try {
    const manager = createManager(runsDir, {
      createModel: () => model,
      execCommand: async (_command, { signal }) => {
        commandStarted = true;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            commandAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
      },
      waitUntilWakeup: (_runAtMs, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      }),
    });
    const started = await manager.start({
      runId: 'run-priority-wakeup',
      sessionId: 'session-priority-wakeup',
      replyId: 'reply-priority-wakeup',
      messages: [{ role: 'user', content: 'start work and wake later' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
      runtimeContext: { memorySnapshot: { memory: null, user: null } },
    });

    const waiting = await waitForRunStatus(manager, started.id, 'waiting');
    assert.equal(commandStarted, true);
    assert.equal(commandAborted, true);
    assert.equal(waiting.wakeup.prompt, 'check the background command');
    assert.equal(
      waiting.events.find((event) => event.type === 'tool-result' && event.toolName === 'schedule_wakeup')?.status,
      'completed'
    );
    await manager.abort(started.id);
    await waitForRunStatus(manager, started.id, 'aborted');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('late output from a pre-wakeup turn cannot pollute the resumed turn', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  const oldCommandGate = deferred();
  const lateOutputAttempted = deferred();
  let modelCallCount = 0;
  let resumedCommandStarted = false;
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const model = new MockLanguageModelV3({
    doStream: async () => {
      modelCallCount += 1;
      if (modelCallCount === 1) {
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({
                type: 'tool-call',
                toolCallId: 'call-old-command',
                toolName: 'execute_command',
                input: JSON.stringify({ command: 'old-command' }),
              });
              setTimeout(() => {
                controller.enqueue({
                  type: 'tool-call',
                  toolCallId: 'call-turn-wakeup',
                  toolName: 'schedule_wakeup',
                  input: JSON.stringify({ delay: 5, unit: 'seconds', prompt: 'start the resumed turn' }),
                });
                controller.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls' }, usage });
                controller.close();
              }, 10);
            },
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            {
              type: 'tool-call',
              toolCallId: 'call-resumed-command',
              toolName: 'execute_command',
              input: JSON.stringify({ command: 'resumed-command' }),
            },
            { type: 'finish', finishReason: { unified: 'tool-calls' }, usage },
          ],
          initialDelayInMs: null,
          chunkDelayInMs: null,
        }),
      };
    },
  });

  try {
    const manager = createManager(runsDir, {
      createModel: () => model,
      execCommand: async (command, options) => {
        if (command === 'old-command') {
          // Deliberately ignore options.signal. This models a provider/tool
          // implementation that completes after its turn was preempted.
          await oldCommandGate.promise;
          setTimeout(() => {
            let callbackError = null;
            try {
              options.onStdout?.('LATE_OLD_OUTPUT');
            } catch (error) {
              callbackError = error;
            } finally {
              lateOutputAttempted.resolve(callbackError);
            }
          }, 0);
          return { stdout: 'LATE_OLD_RESULT', stderr: '', code: 0 };
        }
        resumedCommandStarted = true;
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
      },
      waitUntilWakeup: async () => {},
    });
    const started = await manager.start({
      runId: 'run-turn-epoch',
      sessionId: 'session-turn-epoch',
      replyId: 'reply-turn-epoch',
      messages: [{ role: 'user', content: 'run across a wake-up boundary' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
      runtimeContext: { memorySnapshot: { memory: null, user: null } },
    });

    for (let attempt = 0; attempt < 100 && !resumedCommandStarted; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(resumedCommandStarted, true);
    assert.equal(manager.get(started.id).status, 'running');

    oldCommandGate.resolve();
    assert.equal(await lateOutputAttempted.promise, null);
    const afterLateCompletion = manager.get(started.id);
    assert.doesNotMatch(JSON.stringify(afterLateCompletion.events), /LATE_OLD_(?:OUTPUT|RESULT)/);

    await manager.abort(started.id);
    await waitForRunStatus(manager, started.id, 'aborted');
  } finally {
    oldCommandGate.resolve();
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('sandbox image display returns a reference without image content', async () => {
  const dispatch = createRuntimeToolDispatcher({
    execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    listFiles: async () => [{ name: 'result.png', type: 'file', size: 1234 }],
    readFile: async () => '',
    writeFile: async () => {},
  });

  const result = await dispatch('display_sandbox_image', { path: 'images/result.png', alt: 'Result' });
  assert.deepEqual(JSON.parse(result), {
    kind: 'image_reference',
    source: 'sandbox',
    path: 'images/result.png',
    name: 'result.png',
    mime_type: 'image/png',
    size: 1234,
  });
  assert.doesNotMatch(result, /base64|data_url|data:image/i);
});

test('sandbox command dispatch passes cancellation as an exec option', async () => {
  const controller = new AbortController();
  let received;
  const dispatch = createRuntimeToolDispatcher({
    execCommand: async (command, options) => {
      received = { command, options };
      options.onStdout('first\n');
      options.onStderr('warning\n');
      options.onStdout('last\n');
      return { stdout: 'first\nlast\n', stderr: 'warning\n', code: 0 };
    },
    listFiles: async () => [],
    readFile: async () => '',
    writeFile: async () => {},
  });

  const updates = [];
  const result = await dispatch(
    'execute_command',
    { command: 'printf ok' },
    { signal: controller.signal, onToolUpdate: (update) => updates.push(update) }
  );

  assert.equal(received.command, 'printf ok');
  assert.strictEqual(received.options.signal, controller.signal);
  assert.match(result, /Exit code: 0/);
  assert.match(result, /Stdout:\nfirst\nlast/);
  assert.match(result, /Stderr:\nwarning/);
  assert.equal(typeof received.options.onStdout, 'function');
  assert.equal(typeof received.options.onStderr, 'function');
  assert.deepEqual(updates.slice(0, -1), [
    { stdout: 'first\n' },
    { stderr: 'warning\n' },
    { stdout: 'last\n' },
  ]);
  assert.deepEqual(updates.at(-1), {
    exitCode: 0,
    platform: undefined,
    shell: undefined,
    cwd: undefined,
    filesRoot: undefined,
  });
});

test('sandbox startup snapshot preserves complete existing sandbox skills', async () => {
  const stored = new Map([
    ['AGENTS.md', 'sandbox identity'],
    ['skills/local/SKILL.md', '# Local sandbox skill'],
  ]);
  await materializeRuntimeFiles([
    { path: 'AGENTS.md', content: 'browser identity' },
    { path: 'skills/review/SKILL.md', content: '# Review' },
    { path: 'skills/review/references/checks.md', content: 'Check everything.' },
    { path: 'skills/local/SKILL.md', content: '# OPFS local skill' },
    { path: 'skills/local/references/opfs.md', content: 'Do not mix this reference.' },
  ], {
    fileExists: async (path) => stored.has(path),
    readFile: async (path) => stored.get(path),
    writeFile: async (path, content) => stored.set(path, content),
  });

  assert.equal(stored.get('AGENTS.md'), 'sandbox identity');
  assert.equal(stored.get('skills/review/SKILL.md'), '# Review');
  assert.equal(stored.get('skills/review/references/checks.md'), 'Check everything.');
  assert.equal(stored.get('skills/local/SKILL.md'), '# Local sandbox skill');
  assert.equal(stored.has('skills/local/references/opfs.md'), false);
});

test('sandbox startup snapshot rejects paths outside identity and skills', async () => {
  await assert.rejects(
    materializeRuntimeFiles(
      [{ path: 'skills/../secret', content: 'nope' }],
      { fileExists: async () => false, readFile: async () => '', writeFile: async () => {} }
    ),
    /AGENTS\.md or skills/
  );
});

test('sandbox run rejects oversized message content before it is persisted', () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  try {
    const manager = createManager(runsDir, {
      runAgent: async () => ({ content: 'unreachable' }),
      createModel: () => ({}),
    });
    assert.throws(() => manager.start({
      runId: 'run-oversized-message',
      sessionId: 'session-oversized-message',
      replyId: 'reply-oversized-message',
      messages: [{ role: 'user', content: 'x'.repeat(2 * 1024 * 1024 + 1) }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    }), /messages\[0\]\.content exceeds/i);
    assert.equal(manager.list().length, 0);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('message images are materialized as binary sandbox attachments with model-visible paths', async () => {
  const stored = new Map();
  const messages = [{
    id: 'user/message 1',
    role: 'user',
    content: 'Use this image',
    images: [{ name: 'source photo.png', dataUrl: 'data:image/png;base64,aGVsbG8=' }],
  }];

  const result = await materializeMessageImages(messages, {
    fileExists: async (path) => stored.has(path),
    writeFile: async (path, content) => stored.set(path, content),
    attachmentScope: 'run-test-scope',
  });

  const path = 'attachments/run-test-scope/user-message-1/1-source-photo.png';
  assert.equal(stored.get(path).toString('utf8'), 'hello');
  assert.match(result[0].content, /Sandbox attachment files/);
  assert.match(result[0].content, new RegExp(path));
  assert.equal(result[0].images[0].dataUrl, messages[0].images[0].dataUrl);
});

test('existing sandbox attachments are reused on later runs', async () => {
  let writes = 0;
  const result = await materializeMessageImages([{
    id: 'stable-id',
    role: 'user',
    images: [{ name: 'photo.jpg', dataUrl: 'data:image/jpeg;base64,aGVsbG8=' }],
  }], {
    fileExists: async () => true,
    writeFile: async () => { writes += 1; },
  });

  assert.equal(writes, 0);
  assert.match(result[0].content, /attachments\/stable-id\/1-photo\.jpg/);
});

test('persisted runs and event logs can be recovered after reconnect', () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  try {
    const run = {
      id: 'run-reconnect',
      sessionId: 'session-one',
      replyId: 'reply-one',
      status: 'completed',
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date().toISOString(),
      sequence: 1,
      result: { content: 'done' },
      error: null,
    };
    writeFileSync(join(runsDir, `${run.id}.json`), JSON.stringify(run));
    writeFileSync(join(runsDir, `${run.id}.events.ndjson`), `${JSON.stringify({ type: 'text-delta', text: 'done', remoteSequence: 1 })}\n`);

    const manager = createManager(runsDir);
    assert.equal(manager.list('session-one')[0].result.content, 'done');
    assert.deepEqual(manager.get(run.id, 0).events.map((event) => event.text), ['done']);
    assert.deepEqual(manager.get(run.id, 1).events, []);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('startup recovers an interrupted event log and appends after the recovered sequence', async (t) => {
  for (const [name, snapshotSequence] of [['partial record', 1], ['missing final newline', 4]]) {
    await t.test(name, async (t) => {
      const runsDir = mkdtempSync(join(tmpdir(), 'cherry-recover-events-'));
      t.after(() => rmSync(runsDir, { recursive: true, force: true }));
      const warn = t.mock.method(console, 'warn', () => {});
      const id = 'run-recover-events';
      const now = new Date().toISOString();
      const result = { content: '已完成' };
      writeFileSync(join(runsDir, `${id}.json`), JSON.stringify({
        id, sessionId: 'recover-events', status: 'idle', sequence: snapshotSequence,
        createdAt: now, updatedAt: now, result, error: null,
        resume: {
          runtimeMessages: [{ role: 'user', content: 'start' }],
          turnNumber: 1,
          result,
          input: { modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' } },
        },
      }));
      const legacy = JSON.stringify({ type: 'run-start', remoteSequence: 1 });
      const stored = JSON.stringify({ v: 2, seq: 2, turn: 1, ev: { type: 'text-delta', text: result.content } });
      const prefix = `${legacy}\n${stored}\n`;
      const path = join(runsDir, `${id}.events.ndjson`);
      if (name === 'partial record') {
        const partial = Buffer.from('{"v":2,"seq":3,"turn":1,"ev":{"text":"未').subarray(0, -1);
        writeFileSync(path, Buffer.concat([Buffer.from(prefix), partial]));
      } else {
        writeFileSync(path, prefix.slice(0, -1));
      }

      const boundary = Math.max(2, snapshotSequence);
      const next = { type: 'text-delta', text: 'continued' };
      const nextLine = `${JSON.stringify({ v: 2, seq: boundary + 1, turn: 2, ev: next })}\n`;
      const manager = createManager(runsDir, {
        maxEventBytes: Buffer.byteLength(prefix + nextLine),
        createModel: () => ({}),
        runAgent: async ({ onEvent }) => {
          onEvent(next);
          return { content: next.text };
        },
      });
      const recovered = manager.get(id);
      assert.equal(recovered?.status, 'idle');
      assert.equal(recovered.sequence, boundary);
      assert.deepEqual(recovered.events.map((ev) => ev.remoteSequence), [1, 2]);
      assert.equal(recovered.events[1].text, result.content);
      if (name === 'partial record') assert.match(warn.mock.calls[0]?.arguments[0], /partial final event log line/);

      const continued = await manager.continue({ runId: id, message: 'continue', userMessageCount: 2 });
      assert.equal(continued.sequence, boundary);
      await waitForRunStatus(manager, id, 'idle');
      assert.equal(readFileSync(path, 'utf8'), prefix + nextLine);
      const replay = createManager(runsDir).get(id, boundary);
      assert.equal(replay.sequence, boundary + 1);
      assert.deepEqual(replay.events.map((ev) => [ev.remoteSequence, ev.text]), [[boundary + 1, next.text]]);
    });
  }
});

test('startup reports malformed interior event log lines without discarding their bytes', (t) => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-corrupt-events-'));
  t.after(() => rmSync(runsDir, { recursive: true, force: true }));
  const warn = t.mock.method(console, 'warn', () => {});
  const id = 'run-corrupt-events';
  writeFileSync(join(runsDir, `${id}.json`), JSON.stringify({
    id, sessionId: 'corrupt-events', status: 'completed', updatedAt: new Date().toISOString(), sequence: 2,
  }));
  const path = join(runsDir, `${id}.events.ndjson`);
  const log = '{"type":"run-start","remoteSequence":1}\n{broken\n{"type":"run-finish","remoteSequence":2}\n';
  writeFileSync(path, log);

  const manager = createManager(runsDir);
  assert.equal(manager.get(id), null);
  assert.equal(readFileSync(path, 'utf8'), log);
  assert.match(warn.mock.calls[0]?.arguments[0], /malformed event log line 2/);
});

test('terminal runs older than the retention window are pruned from memory and disk', () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  try {
    const expired = {
      id: 'run-expired',
      sessionId: 'session-old',
      status: 'completed',
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
      sequence: 0,
      result: { content: 'old' },
      error: null,
    };
    writeFileSync(join(runsDir, `${expired.id}.json`), JSON.stringify(expired));
    writeFileSync(join(runsDir, `${expired.id}.events.ndjson`), `${JSON.stringify({ type: 'run-finish', remoteSequence: 1 })}\n`);
    const fresh = {
      ...expired,
      id: 'run-fresh',
      sessionId: 'session-new',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(join(runsDir, `${fresh.id}.json`), JSON.stringify(fresh));

    const manager = createManager(runsDir);
    assert.equal(manager.get('run-expired'), null);
    assert.equal(existsSync(join(runsDir, 'run-expired.json')), false);
    assert.equal(existsSync(join(runsDir, 'run-expired.events.ndjson')), false);
    assert.equal(manager.get('run-fresh')?.status, 'completed');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('startup prune of loaded overflow runs does not touch uninitialized state', async () => {
  // Regression: the first pruneExpiredRuns() call used to run before the
  // `subscribers`/`notifyStatus` consts were initialized, so a runs directory
  // with more terminal runs than the retention cap (they survive loading and
  // only hit the overflow branch) crashed the server on startup with a
  // temporal-dead-zone ReferenceError. Expired runs do not trigger it because
  // loadPersistedRuns drops them before the prune.
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  try {
    const terminalRun = (id, index) => ({
      id,
      sessionId: 'session-overflow',
      status: 'completed',
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date(Date.now() - 50_000 + index).toISOString(),
      sequence: 0,
      result: { content: 'done' },
      error: null,
    });
    writeFileSync(join(runsDir, 'run-old-1.json'), JSON.stringify(terminalRun('run-old-1', 1)));
    writeFileSync(join(runsDir, 'run-old-2.json'), JSON.stringify(terminalRun('run-old-2', 2)));
    writeFileSync(join(runsDir, 'run-new.json'), JSON.stringify(terminalRun('run-new', 3)));
    const idleRun = (id, index) => ({
      ...terminalRun(id, index),
      id,
      sessionId: 'session-idle',
      status: 'idle',
    });
    writeFileSync(join(runsDir, 'run-idle-old.json'), JSON.stringify(idleRun('run-idle-old', 1)));
    writeFileSync(join(runsDir, 'run-idle-new.json'), JSON.stringify(idleRun('run-idle-new', 2)));

    const manager = createManager(runsDir, {
      maxRetainedTerminalRuns: 1,
      maxIdleRuns: 1,
      runPruneIntervalMs: 0,
    });
    assert.equal(manager.get('run-old-1'), null);
    assert.equal(manager.get('run-old-2'), null);
    assert.equal(existsSync(join(runsDir, 'run-old-2.json')), false);
    assert.equal(manager.get('run-new')?.status, 'completed');
    await waitForRunStatus(manager, 'run-idle-old', 'superseded');
    assert.equal(manager.get('run-idle-new')?.status, 'idle');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('sandbox runs execute concurrently with isolated events, cancellation, and completion', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  const active = new Map();
  let releaseBothStarted;
  const bothStarted = new Promise((resolve) => { releaseBothStarted = resolve; });
  const createdModels = [];

  try {
    const manager = createManager(runsDir, {
      createModel(modelConfig) {
        const model = { owner: modelConfig.model };
        createdModels.push(model.owner);
        return model;
      },
      runAgent({ agentId, languageModel, signal, onEvent }) {
        return new Promise((resolve, reject) => {
          const abort = () => {
            const error = new Error(`aborted ${agentId}`);
            error.name = 'AbortError';
            reject(error);
          };
          signal.addEventListener('abort', abort, { once: true });
          active.set(agentId, {
            languageModel,
            signal,
            emit: onEvent,
            complete(result) {
              signal.removeEventListener('abort', abort);
              resolve(result);
            },
          });
          if (active.size === 2) releaseBothStarted();
        });
      },
    });
    const input = (sessionId) => ({
      runId: `run-client-${sessionId}`,
      sessionId,
      replyId: `reply-${sessionId}`,
      agentId: sessionId,
      messages: [{ role: 'user', content: `start ${sessionId}` }],
      modelConfig: {
        provider: 'openai',
        model: `model-${sessionId}`,
        apiKey: `key-${sessionId}`,
      },
    });

    const first = await manager.start(input('session-one'));
    const second = await manager.start(input('session-two'));
    await bothStarted;

    assert.equal(first.id, 'run-client-session-one');
    assert.equal(second.id, 'run-client-session-two');
    assert.equal((await manager.start(input('session-one'))).id, first.id);
    assert.throws(
      () => manager.start({ ...input('session-one'), runId: 'run-client-session-one-duplicate' }),
      /already has an active agent run/
    );
    await manager.abort('run-client-cancelled-before-start');
    assert.throws(
      () => manager.start({ ...input('session-three'), runId: 'run-client-cancelled-before-start' }),
      /cancelled before it started/
    );
    assert.equal(manager.get(first.id).status, 'running');
    assert.equal(manager.get(second.id).status, 'running');
    assert.deepEqual(createdModels.sort(), ['model-session-one', 'model-session-two']);
    assert.equal(active.get('session-one').languageModel.owner, 'model-session-one');
    assert.equal(active.get('session-two').languageModel.owner, 'model-session-two');
    assert.notStrictEqual(active.get('session-one').signal, active.get('session-two').signal);

    active.get('session-one').emit({ type: 'text-delta', text: 'one-only' });
    active.get('session-two').emit({ type: 'text-delta', text: 'two-first' });
    // Wait for the first deltas to commit on both independent write queues.
    for (const id of [first.id, second.id]) {
      const committed = deferred();
      const unsubscribe = manager.subscribe(id, 0, ({ events }) => {
        if (events?.length) committed.resolve();
      });
      await committed.promise;
      unsubscribe();
    }
    assert.deepEqual(manager.get(first.id).events.map((event) => event.text), ['one-only']);
    assert.deepEqual(manager.get(second.id).events.map((event) => event.text), ['two-first']);

    const abortingFirst = manager.abort(first.id);
    assert.throws(
      () => manager.start({ ...input('session-one'), runId: 'run-client-session-one-while-aborting' }),
      /already has an active agent run/
    );
    await abortingFirst;
    const aborted = await waitForRunStatus(manager, first.id, 'aborted');
    assert.equal(active.get('session-one').signal.aborted, true);
    assert.equal(active.get('session-two').signal.aborted, false);
    assert.match(aborted.error, /abort/i);
    assert.equal(manager.get(second.id).status, 'running');

    active.get('session-two').emit({ type: 'text-delta', text: 'two-after-abort' });
    active.get('session-two').complete({ content: 'session two completed' });
    const completed = await waitForRunStatus(manager, second.id, 'idle');

    assert.deepEqual(completed.result, { content: 'session two completed' });
    assert.deepEqual(manager.get(second.id).events.map((event) => event.text), [
      'two-first',
      'two-after-abort',
    ]);
    assert.deepEqual(manager.get(second.id).events.map((event) => event.remoteSequence), [1, 2]);
    assert.deepEqual(manager.get(first.id).events.map((event) => event.remoteSequence), [1]);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('sandbox abort unlocks a session when a provider ignores cancellation', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  try {
    let receivedSignal;
    const manager = createManager(runsDir, {
      runAgent({ signal }) {
        receivedSignal = signal;
        return new Promise(() => {});
      },
      createModel: () => ({}),
    });
    const started = await manager.start({
      runId: 'run-unresponsive-provider',
      sessionId: 'session-unresponsive',
      replyId: 'reply-unresponsive',
      messages: [{ role: 'user', content: 'start' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await new Promise((resolve) => setImmediate(resolve));

    const aborted = await manager.abort(started.id);

    assert.equal(receivedSignal.aborted, true);
    assert.equal(aborted.status, 'aborted');
    assert.match(aborted.error, /abort/i);

    const replacement = await manager.start({
      runId: 'run-unresponsive-replacement',
      sessionId: 'session-unresponsive',
      replyId: 'reply-replacement',
      messages: [{ role: 'user', content: 'replace' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    assert.equal(replacement.status, 'running');
    await manager.abort(replacement.id);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('sandbox run fails and unlocks a session when the provider makes no progress', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  try {
    let receivedSignal;
    const manager = createManager(runsDir, {
      idleTimeoutMs: 10,
      runAgent({ signal }) {
        receivedSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            // Real providers commonly translate cancellation into a generic
            // AbortError. The watchdog's actionable timeout must win that race.
            reject(new DOMException('provider aborted', 'AbortError'));
          }, { once: true });
        });
      },
      createModel: () => ({}),
    });
    const started = await manager.start({
      runId: 'run-idle-provider',
      sessionId: 'session-idle-provider',
      replyId: 'reply-idle-provider',
      messages: [{ role: 'user', content: 'start' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });

    const failed = await waitForRunStatus(manager, started.id, 'error');

    assert.equal(receivedSignal.aborted, true);
    assert.match(failed.error, /made no progress.*LLM base URL/i);
    const replacement = await manager.start({
      runId: 'run-after-idle-provider',
      sessionId: 'session-idle-provider',
      replyId: 'reply-after-idle-provider',
      messages: [{ role: 'user', content: 'retry' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    assert.equal(replacement.status, 'running');
    await waitForRunStatus(manager, replacement.id, 'error');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('sandbox run reports a provider AbortError as an error without a cancel request', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  try {
    const manager = createManager(runsDir, {
      runAgent() {
        throw new DOMException('upstream closed the stream', 'AbortError');
      },
      createModel: () => ({}),
    });
    const started = await manager.start({
      runId: 'run-provider-abort-error',
      sessionId: 'session-provider-abort-error',
      replyId: 'reply-provider-abort-error',
      messages: [{ role: 'user', content: 'start' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });

    const failed = await waitForRunStatus(manager, started.id, 'error');
    assert.match(failed.error, /upstream closed/i);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('a cancelled sandbox run drops detached late events and cannot become completed', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  try {
    let activeRun;
    const manager = createManager(runsDir, {
      runAgent(options) {
        return new Promise((resolve) => {
          activeRun = { ...options, resolve };
        });
      },
      createModel: () => ({}),
    });
    const started = await manager.start({
      runId: 'run-late-cancel-events',
      sessionId: 'session-late-cancel-events',
      replyId: 'reply-late-cancel-events',
      messages: [{ role: 'user', content: 'start' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await new Promise((resolve) => setImmediate(resolve));
    const forced = await manager.abort(started.id);

    await new Promise((resolve) => {
      setTimeout(() => {
        activeRun.onEvent({ type: 'text-delta', text: 'too late' });
        resolve();
      }, 0);
    });
    activeRun.resolve({ content: 'must not complete' });
    await new Promise((resolve) => setImmediate(resolve));
    const aborted = manager.get(started.id);

    assert.match(aborted.error, /aborted/i);
    assert.equal(aborted.error, forced.error);
    assert.equal(aborted.result, null);
    assert.deepEqual(manager.get(started.id).events, []);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('sandbox event logs fail the owning run before consuming unbounded memory', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  try {
    const manager = createManager(runsDir, {
      maxEventBytes: 100,
      runAgent({ onEvent }) {
        onEvent({ type: 'text-delta', text: 'x'.repeat(200) });
        return Promise.resolve({ content: 'unreachable' });
      },
      createModel: () => ({}),
    });
    const started = await manager.start({
      runId: 'run-event-limit',
      sessionId: 'session-event-limit',
      replyId: 'reply-event-limit',
      messages: [{ role: 'user', content: 'start' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });

    const failed = await waitForRunStatus(manager, started.id, 'error');

    assert.match(failed.error, /event log exceeded 100 bytes/);
    assert.deepEqual(manager.get(started.id).events, []);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('a failed initial persist does not leave a ghost active session run', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  try {
    const manager = createManager(runsDir, {
      runAgent: async () => ({ content: 'done' }),
      createModel: () => ({}),
    });
    const input = {
      sessionId: 'session-persist-retry',
      replyId: 'reply-persist-retry',
      messages: [{ role: 'user', content: 'start' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    };
    rmSync(runsDir, { recursive: true, force: true });

    await assert.rejects(
      () => manager.start({ ...input, runId: 'run-persist-failure' }),
      /ENOENT/
    );

    mkdirSync(runsDir, { recursive: true });
    const retry = await manager.start({ ...input, runId: 'run-persist-retry' });
    const completed = await waitForRunStatus(manager, retry.id, 'idle');
    assert.equal(completed.result.content, 'done');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('a server restart marks an in-flight or waiting run as interrupted', () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  try {
    writeFileSync(join(runsDir, 'run-active.json'), JSON.stringify({
      id: 'run-active',
      sessionId: 'session-one',
      status: 'running',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      sequence: 0,
    }));
    writeFileSync(join(runsDir, 'run-waiting.json'), JSON.stringify({
      id: 'run-waiting',
      sessionId: 'session-one',
      status: 'waiting',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      sequence: 0,
    }));
    const manager = createManager(runsDir);
    for (const id of ['run-active', 'run-waiting']) {
      const recovered = manager.get(id);
      assert.equal(recovered.status, 'interrupted');
      assert.match(recovered.error, /server restarted/i);
    }
    return Promise.all(['run-active', 'run-waiting'].map(async (id) => {
      const aborted = await manager.abort(id);
      assert.equal(aborted.status, 'interrupted');
    }));
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('a server restart re-arms a waiting run and it resumes after the wake-up', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  const abandonedWakeupGate = deferred();
  const restartedWakeupGate = deferred();
  let turns = 0;
  let resumedMessages = null;

  const runAgent = async ({ messages, scheduleWakeup, onEvent }) => {
    onEvent({ type: 'run-start', runId: 'run-logical', sequence: 1 });
    turns += 1;
    if (turns === 1) {
      await scheduleWakeup({ delaySeconds: 60, prompt: 'continue the long task' });
      return { content: 'Sleeping until the job finishes.', toolCalls: [] };
    }
    resumedMessages = messages;
    return { content: 'resumed after restart', toolCalls: [] };
  };

  try {
    const first = createManager(runsDir, {
      createModel: () => ({}),
      waitUntilWakeup: () => abandonedWakeupGate.promise,
      runAgent,
    });
    const started = await first.start({
      runId: 'run-restart-waiting',
      sessionId: 'session-restart-waiting',
      replyId: 'reply-restart-waiting',
      messages: [{ role: 'user', content: 'start the long task' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
      runtimeContext: { memorySnapshot: { memory: null, user: null } },
    });
    const waiting = await waitForRunStatus(first, started.id, 'waiting');
    assert.equal(waiting.wakeup.prompt, 'continue the long task');

    // The wake-up timer is in-memory only; a restart must not lose the run.
    const second = createManager(runsDir, {
      createModel: () => ({}),
      waitUntilWakeup: () => restartedWakeupGate.promise,
      runAgent,
    });
    const reloaded = second.get(started.id);
    assert.equal(reloaded.status, 'waiting');
    assert.equal(reloaded.wakeup.prompt, 'continue the long task');
    assert.equal(reloaded.error, null);
    assert.equal(second.list('session-restart-waiting')[0].status, 'waiting');

    // The abandoned pre-restart process is gone for good: its in-memory gate
    // is never resolved. Only the re-armed run may continue.
    restartedWakeupGate.resolve();
    const completed = await waitForRunStatus(second, started.id, 'idle');
    assert.equal(completed.result.content, 'resumed after restart');
    assert.equal(completed.wakeup, null);

    // The resumed turn replays the saved conversation plus the continuation.
    assert.equal(resumedMessages[0].content, 'start the long task');
    assert.equal(resumedMessages.at(-2).content, 'Sleeping until the job finishes.');
    assert.match(resumedMessages.at(-1).content, /continue the long task/);

    // A restarted manager must not resurrect the run a second time.
    const third = createManager(runsDir, {
      createModel: () => ({}),
      waitUntilWakeup: () => restartedWakeupGate.promise,
      runAgent,
    });
    assert.equal(third.get(started.id).status, 'idle');
    assert.equal(turns, 2);
  } finally {
    restartedWakeupGate.resolve();
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('a restart can cancel a re-armed waiting run and it does not resume twice', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  const abandonedWakeupGate = deferred();
  const restartedWakeupGate = deferred();
  let turns = 0;

  const runAgent = async ({ scheduleWakeup }) => {
    turns += 1;
    if (turns === 1) {
      await scheduleWakeup({ delaySeconds: 60, prompt: 'check again' });
      return { content: 'sleeping', toolCalls: [] };
    }
    return { content: 'should never run', toolCalls: [] };
  };

  try {
    const first = createManager(runsDir, {
      createModel: () => ({}),
      waitUntilWakeup: () => abandonedWakeupGate.promise,
      runAgent,
    });
    const started = await first.start({
      runId: 'run-restart-cancel',
      sessionId: 'session-restart-cancel',
      replyId: 'reply-restart-cancel',
      messages: [{ role: 'user', content: 'start' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await waitForRunStatus(first, started.id, 'waiting');

    const second = createManager(runsDir, {
      createModel: () => ({}),
      waitUntilWakeup: () => restartedWakeupGate.promise,
      runAgent,
    });
    assert.equal(second.get(started.id).status, 'waiting');
    const aborted = await second.abort(started.id);
    assert.equal(aborted.status, 'aborted');
    assert.equal(turns, 1);

    // Even the wake-up firing after cancellation cannot resurrect the turn.
    restartedWakeupGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(second.get(started.id).status, 'aborted');
    assert.equal(turns, 1);
  } finally {
    restartedWakeupGate.resolve();
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('a legacy waiting run without resume state stays interrupted after restart', () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-runs-'));
  try {
    writeFileSync(join(runsDir, 'run-legacy-waiting.json'), JSON.stringify({
      id: 'run-legacy-waiting',
      sessionId: 'session-legacy',
      status: 'waiting',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      sequence: 0,
      wakeup: { id: 'wake-legacy', runAtMs: Date.now() + 60_000, prompt: 'legacy' },
    }));
    const manager = createManager(runsDir);
    assert.equal(manager.get('run-legacy-waiting').status, 'interrupted');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

// ─── Protocol 4: incremental continue, subscriptions, coalescing ────────────

function simpleModel() {
  const prompts = [];
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const model = new MockLanguageModelV3({
    doStream: async ({ prompt }) => {
      prompts.push(prompt);
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 'answer' },
            { type: 'text-delta', id: 'answer', delta: 'ok' },
            { type: 'text-end', id: 'answer' },
            { type: 'finish', finishReason: { unified: 'stop' }, usage },
          ],
          initialDelayInMs: null,
          chunkDelayInMs: null,
        }),
      };
    },
  });
  return { model, prompts };
}

test('continue appends one user turn and returns the run to idle', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-continue-'));
  try {
    const { model, prompts } = simpleModel();
    const manager = createManager(runsDir, { createModel: () => model });
    const input = {
      runId: 'run-continue-one',
      sessionId: 'session-continue',
      replyId: 'reply-1',
      messages: [
        { role: 'user', content: 'first question' },
      ],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    };
    const started = await manager.start(input);
    const idle = await waitForRunStatus(manager, started.id, 'idle');
    assert.equal(idle.replyId, 'reply-1');

    const continued = await manager.continue({
      runId: started.id,
      replyId: 'reply-2',
      message: 'follow up',
      userMessageCount: 2,
    });
    assert.equal(continued.status, 'running');
    assert.equal(continued.replyId, 'reply-2');
    const idleAgain = await waitForRunStatus(manager, started.id, 'idle');
    assert.equal(idleAgain.replyId, 'reply-2');

    assert.equal(prompts.length, 2);
    const secondMessages = prompts[1];
    const lastPart = secondMessages.at(-1);
    assert.equal(lastPart.role, 'user');
    const lastText = Array.isArray(lastPart.content)
      ? lastPart.content.find((part) => part.type === 'text')?.text
      : lastPart.content;
    assert.equal(lastText, 'follow up');
    assert.ok(secondMessages.length >= 3, 'continuation keeps the original conversation');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

const TINY_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function lastUserText(part) {
  return Array.isArray(part.content)
    ? part.content.find((chunk) => chunk.type === 'text')?.text
    : part.content;
}

test('continue with images materializes attachments and keeps the model-visible image parts', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-continue-img-'));
  try {
    const { model, prompts } = simpleModel();
    const written = [];
    const manager = createManager(runsDir, {
      createModel: () => model,
      fileExists: async () => false,
      writeFile: async (path, _content) => { written.push(path); },
    });
    const started = await manager.start({
      runId: 'run-continue-img',
      sessionId: 'session-continue-img',
      messages: [{ role: 'user', content: 'first' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await waitForRunStatus(manager, started.id, 'idle');

    const continued = await manager.continue({
      runId: started.id,
      replyId: 'reply-img',
      messageId: 'user-img',
      message: 'look at this',
      images: [{ name: 'dot.png', dataUrl: TINY_PNG_DATA_URL }],
      userMessageCount: 2,
    });
    await waitForRunStatus(manager, started.id, 'idle');
    assert.equal(continued.replyId, 'reply-img');

    assert.deepEqual(written, ['attachments/run-continue-img/user-img/1-dot.png']);
    const lastPart = prompts[1].at(-1);
    assert.equal(lastPart.role, 'user');
    assert.match(lastUserText(lastPart), /attachments\/run-continue-img\/user-img\/1-dot\.png/);
    // The AI SDK surfaces image parts as binary file parts in the mock prompt.
    const serialized = JSON.stringify(lastPart.content);
    assert.ok(serialized.includes('image/png') && serialized.includes('iVBORw0'), 'image part reaches the model');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('continue validates attachment shape before touching the run', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-continue-img-bad-'));
  try {
    const { model } = simpleModel();
    const manager = createManager(runsDir, { createModel: () => model });
    const started = await manager.start({
      runId: 'run-continue-img-bad',
      sessionId: 'session-continue-img-bad',
      messages: [{ role: 'user', content: 'first' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await waitForRunStatus(manager, started.id, 'idle');

    await assert.rejects(
      () => manager.continue({ runId: started.id, message: 'x', images: 'nope' }),
      (error) => error.statusCode === 400
    );
    await assert.rejects(
      () => manager.continue({ runId: started.id, message: 'x', images: [{ name: 'a' }] }),
      (error) => error.statusCode === 400
    );
    await assert.rejects(
      () => manager.continue({
        runId: started.id,
        message: 'x',
        images: Array.from({ length: 33 }, () => ({ dataUrl: TINY_PNG_DATA_URL })),
      }),
      (error) => error.statusCode === 413
    );
    // Rejections leave the run continuable.
    await manager.continue({ runId: started.id, message: 'fine', userMessageCount: 2 });
    await waitForRunStatus(manager, started.id, 'idle');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('continue rejects a diverged history and refuses non-idle runs', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-diverge-'));
  try {
    const { model } = simpleModel();
    const manager = createManager(runsDir, { createModel: () => model });
    const started = await manager.start({
      runId: 'run-diverge',
      sessionId: 'session-diverge',
      messages: [{ role: 'user', content: 'one' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await waitForRunStatus(manager, started.id, 'idle');

    await assert.rejects(
      () => manager.continue({ runId: started.id, message: 'next', userMessageCount: 5 }),
      (error) => error.code === 'HISTORY_DIVERGED' && error.statusCode === 409
    );

    await assert.rejects(
      () => manager.continue({ runId: 'run-missing', message: 'next' }),
      (error) => error.statusCode === 404
    );

    // A full start supersedes the session's idle run.
    const fresh = await manager.start({
      runId: 'run-diverge-fresh',
      sessionId: 'session-diverge',
      messages: [{ role: 'user', content: 'fresh full history' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await waitForRunStatus(manager, started.id, 'superseded');
    await waitForRunStatus(manager, fresh.id, 'idle');
    await assert.rejects(
      () => manager.continue({ runId: started.id, message: 'late' }),
      (error) => error.statusCode === 409
    );
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('run subscriptions replay past the cursor and push live updates', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-subscribe-'));
  try {
    const seen = [];
    let releaseModel;
    const gate = new Promise((resolve) => { releaseModel = resolve; });
    const model = new MockLanguageModelV3({
      doStream: async () => {
        await gate;
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'answer' },
              { type: 'text-delta', id: 'answer', delta: 'done' },
              { type: 'text-end', id: 'answer' },
              {
                type: 'finish',
                finishReason: { unified: 'stop' },
                usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
              },
            ],
            initialDelayInMs: null,
            chunkDelayInMs: null,
          }),
        };
      },
    });
    const manager = createManager(runsDir, { createModel: () => model });
    const started = await manager.start({
      runId: 'run-subscribe',
      sessionId: 'session-subscribe',
      messages: [{ role: 'user', content: 'go' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const unsubscribe = manager.subscribe(started.id, 0, (notification) => {
      seen.push(notification);
    });
    assert.ok(unsubscribe);
    // The initial replay + status snapshot arrive synchronously.
    assert.ok(seen.some((item) => item.run?.status === 'running'));

    releaseModel();
    await waitForRunStatus(manager, started.id, 'idle');
    await new Promise((resolve) => setTimeout(resolve, 30));
    unsubscribe();

    const eventBatches = seen.filter((item) => item.events);
    const allEvents = eventBatches.flatMap((item) => item.events);
    assert.ok(allEvents.length > 0);
    assert.ok(allEvents.every((event) => event.remoteSequence > 0));
    assert.ok(allEvents.every((event) => String(event.runId || '').startsWith('run-subscribe:turn-')));
    assert.ok(seen.some((item) => item.run?.status === 'idle'));
    // No duplicate sequences across replay + live pushes.
    const sequences = allEvents.map((event) => event.remoteSequence);
    assert.equal(new Set(sequences).size, sequences.length);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('first visible text and reasoning bypass the timer, later deltas batch for 50ms', async (t) => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-first-delta-'));
  const started = deferred();
  const finish = deferred();
  const manager = createManager(runsDir, {
    createModel: () => ({}),
    runAgent: ({ onEvent }) => {
      started.resolve(onEvent);
      return finish.promise;
    },
    appendEventLog: async () => {},
  });
  const run = await manager.start({
    sessionId: 'first-delta',
    messages: [{ role: 'user', content: 'talk' }],
    modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
  });
  const emit = await started.promise;
  const received = [];
  const unsubscribe = manager.subscribe(run.id, 0, ({ events }) => {
    if (events) received.push(...events);
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
    return received.map((event) => event.text);
  };
  try {
    const reasoning = { type: 'reasoning-delta', segmentId: 'r' };
    emit({ ...reasoning, text: '', newSegment: true });
    emit({ ...reasoning, text: 'a' });
    emit({ ...reasoning, text: 'b' });
    assert.deepEqual(await tick(0), ['a']);
    assert.equal(received[0].newSegment, true);
    emit({ ...reasoning, text: 'c' });
    assert.deepEqual(await tick(49), ['a']);
    assert.deepEqual(await tick(1), ['a', 'bc']);
    emit({ ...reasoning, text: 'd' });
    assert.deepEqual(await tick(0), ['a', 'bc']);
    const text = { type: 'text-delta', segmentId: 'answer' };
    emit({ ...text, text: 'e' });
    emit({ ...text, text: 'f' });
    assert.deepEqual(await tick(0), ['a', 'bc', 'd', 'e']);
    emit({ ...text, segmentId: 'next', text: 'g' });
    assert.deepEqual(await tick(0), ['a', 'bc', 'd', 'e', 'f', 'g']);
    assert.deepEqual(received.map((event) => event.remoteSequence), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(manager.get(run.id).events, received);
  } finally {
    t.mock.timers.reset();
    finish.resolve({ content: 'efg' });
    await waitForRunStatus(manager, run.id, 'idle');
    unsubscribe();
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('streaming deltas coalesce into batched log entries', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-coalesce-'));
  try {
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 'answer' },
            ...Array.from({ length: 200 }, () => ({ type: 'text-delta', id: 'answer', delta: 'ab' })),
            { type: 'text-end', id: 'answer' },
            {
              type: 'finish',
              finishReason: { unified: 'stop' },
              usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
            },
          ],
          initialDelayInMs: null,
          chunkDelayInMs: null,
        }),
      }),
    });
    const manager = createManager(runsDir, { createModel: () => model });
    const started = await manager.start({
      runId: 'run-coalesce',
      sessionId: 'session-coalesce',
      messages: [{ role: 'user', content: 'talk' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    const idle = await waitForRunStatus(manager, started.id, 'idle');
    void idle;
    const deltas = manager.get(started.id).events.filter((event) => event.type === 'text-delta');
    // 200 one-frame deltas collapse into the flush windows + final flush.
    assert.ok(deltas.length < 10, `expected coalesced deltas, got ${deltas.length}`);
    const text = deltas.map((event) => event.text).join('');
    assert.equal(text, 'ab'.repeat(200));
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('idle runs beyond the LRU cap are demoted to superseded', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-idle-lru-'));
  try {
    const { model } = simpleModel();
    const manager = createManager(runsDir, { createModel: () => model, maxIdleRuns: 2, runPruneIntervalMs: 20 });
    for (let index = 0; index < 4; index += 1) {
      const run = await manager.start({
        runId: `run-lru-0${index}`,
        sessionId: `session-lru-${index}`,
        messages: [{ role: 'user', content: 'go' }],
        modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
      });
      await waitForRunStatus(manager, run.id, 'idle');
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    const statuses = [0, 1, 2, 3].map((index) => manager.get(`run-lru-0${index}`).status);
    assert.deepEqual(statuses, ['superseded', 'superseded', 'idle', 'idle']);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('a superseding continue replaces a pending wake-up with the caller message', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-supersede-'));
  const wakeupGate = deferred();
  try {
    const prompts = [];
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    };
    let callCount = 0;
    const model = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        callCount += 1;
        prompts.push(prompt);
        const chunks = callCount === 1
          ? [
              { type: 'stream-start', warnings: [] },
              {
                type: 'tool-call',
                toolCallId: 'call-wakeup',
                toolName: 'schedule_wakeup',
                input: JSON.stringify({ delay: 30, unit: 'minutes', prompt: 'check the background job' }),
              },
              { type: 'finish', finishReason: { unified: 'tool-calls' }, usage },
            ]
          : [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'answer' },
              { type: 'text-delta', id: 'answer', delta: 'superseded' },
              { type: 'text-end', id: 'answer' },
              { type: 'finish', finishReason: { unified: 'stop' }, usage },
            ];
        return {
          stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }),
        };
      },
    });
    const manager = createManager(runsDir, {
      createModel: () => model,
      waitUntilWakeup: () => wakeupGate.promise,
    });
    const started = await manager.start({
      runId: 'run-supersede',
      sessionId: 'session-supersede',
      messages: [{ role: 'user', content: 'schedule something' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    const waiting = await waitForRunStatus(manager, started.id, 'waiting');
    assert.equal(waiting.wakeup.prompt, 'check the background job');

    // Without supersede the continue is refused.
    await assert.rejects(
      () => manager.continue({ runId: started.id, message: 'new input' }),
      (error) => error.statusCode === 409
    );

    // The supersede materializes the continuation, then flips the run out of
    // its wake-up race; the loop performs the waiting→running transition.
    await manager.continue({
      runId: started.id,
      message: 'user changed their mind',
      supersede: true,
    });
    await waitForRunStatus(manager, started.id, 'idle');
    assert.equal(callCount, 2);

    const secondMessages = prompts[1];
    const userTexts = secondMessages
      .filter((part) => part.role === 'user')
      .map((part) => (Array.isArray(part.content)
        ? part.content.find((chunk) => chunk.type === 'text')?.text
        : part.content));
    assert.ok(userTexts.includes('user changed their mind'));
    assert.ok(!userTexts.some((text) => String(text || '').includes('check the background job')));
  } finally {
    wakeupGate.resolve();
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('a superseding continue with images attaches them to the replacement turn', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-supersede-img-'));
  const wakeupGate = deferred();
  try {
    const prompts = [];
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    };
    let callCount = 0;
    const model = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        callCount += 1;
        prompts.push(prompt);
        const chunks = callCount === 1
          ? [
              { type: 'stream-start', warnings: [] },
              {
                type: 'tool-call',
                toolCallId: 'call-wakeup-img',
                toolName: 'schedule_wakeup',
                input: JSON.stringify({ delay: 30, unit: 'minutes', prompt: 'check later' }),
              },
              { type: 'finish', finishReason: { unified: 'tool-calls' }, usage },
            ]
          : [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'answer' },
              { type: 'text-delta', id: 'answer', delta: 'ok' },
              { type: 'text-end', id: 'answer' },
              { type: 'finish', finishReason: { unified: 'stop' }, usage },
            ];
        return {
          stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }),
        };
      },
    });
    const written = [];
    const manager = createManager(runsDir, {
      createModel: () => model,
      waitUntilWakeup: () => wakeupGate.promise,
      fileExists: async () => false,
      writeFile: async (path) => { written.push(path); },
    });
    const started = await manager.start({
      runId: 'run-supersede-img',
      sessionId: 'session-supersede-img',
      messages: [{ role: 'user', content: 'schedule something' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await waitForRunStatus(manager, started.id, 'waiting');

    await manager.continue({
      runId: started.id,
      messageId: 'user-replacement',
      message: 'actually look at this instead',
      images: [{ name: 'shot.png', dataUrl: TINY_PNG_DATA_URL }],
      supersede: true,
    });
    await waitForRunStatus(manager, started.id, 'idle');
    assert.equal(callCount, 2);

    assert.deepEqual(written, ['attachments/run-supersede-img/user-replacement/1-shot.png']);
    const lastPart = prompts[1].at(-1);
    assert.equal(lastPart.role, 'user');
    assert.match(lastUserText(lastPart), /actually look at this instead/);
    assert.match(lastUserText(lastPart), /attachments\/run-supersede-img\/user-replacement\/1-shot\.png/);
    const serialized = JSON.stringify(lastPart.content);
    assert.ok(serialized.includes('image/png') && serialized.includes('iVBORw0'), 'image part reaches the model');
  } finally {
    wakeupGate.resolve();
    rmSync(runsDir, { recursive: true, force: true });
  }
});


test('async event writes publish only after commit and finish in order', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-async-events-'));
  const gate = deferred();
  const entered = deferred();
  const writes = [];
  let active = 0;
  let peakActive = 0;
  const manager = createManager(runsDir, {
    createModel: () => ({}),
    appendEventLog: async (path, line, options) => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      entered.resolve();
      await gate.promise;
      const { appendFile } = await import('node:fs/promises');
      await appendFile(path, line, options);
      writes.push(JSON.parse(line));
      active -= 1;
    },
    runAgent: async ({ onEvent }) => {
      onEvent({ type: 'text-start', segmentId: 'one' });
      onEvent({ type: 'text-delta', segmentId: 'one', text: '你好' });
      onEvent({ type: 'text-end', segmentId: 'one' });
      return { content: '你好' };
    },
  });
  let unsubscribe;
  try {
    const run = await manager.start({
      sessionId: 'async-events',
      messages: [{ role: 'user', content: 'hello' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    const received = [];
    unsubscribe = manager.subscribe(run.id, 0, (payload) => {
      for (const event of payload.events || []) {
        const disk = readFileSync(join(runsDir, run.id + '.events.ndjson'), 'utf8');
        assert.ok(disk.includes('"seq":' + event.remoteSequence));
        received.push(event);
      }
    });
    await entered.promise;
    assert.equal(manager.get(run.id).status, 'running');
    assert.equal(manager.get(run.id).sequence, 0);
    assert.deepEqual(received, []);
    gate.resolve();
    await waitForRunStatus(manager, run.id, 'idle');
    assert.equal(peakActive, 1);
    assert.deepEqual(writes.map((event) => event.seq), [1, 2, 3]);
    assert.deepEqual(received.map((event) => event.remoteSequence), [1, 2, 3]);
    const restored = createManager(runsDir);
    assert.equal(restored.get(run.id).sequence, 3);
    assert.equal(restored.get(run.id).events[1].text, '你好');
  } finally {
    gate.resolve();
    unsubscribe?.();
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('slow event diagnostics separate queue and write latency without logging content or flooding', async (t) => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-slow-events-'));
  const warn = t.mock.method(console, 'warn', () => {});
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  try {
    const manager = createManager(runsDir, {
      createModel: () => ({}),
      appendEventLog: async () => { clock += 65; },
      runAgent: async ({ onEvent }) => {
        onEvent({ type: 'text-start', segmentId: 'one' });
        onEvent({ type: 'text-delta', segmentId: 'one', text: 'private' });
        onEvent({ type: 'text-end', segmentId: 'one' });
        return { content: 'private' };
      },
    });
    const run = await manager.start({
      sessionId: 'slow-events',
      messages: [{ role: 'user', content: 'hello' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await waitForRunStatus(manager, run.id, 'idle');
    assert.equal(warn.mock.callCount(), 1);
    assert.deepEqual(warn.mock.calls[0].arguments, [
      `Slow agent event write for ${run.id}`,
      { seq: 2, pending: 2, queueMs: 65, writeMs: 65 },
    ]);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('a failed async append prevents later publication and idle success', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-failed-events-'));
  let attempts = 0;
  try {
    const manager = createManager(runsDir, {
      createModel: () => ({}),
      appendEventLog: async () => {
        attempts += 1;
        throw new Error('disk unavailable');
      },
      runAgent: async ({ onEvent }) => {
        onEvent({ type: 'text-start', segmentId: 'one' });
        onEvent({ type: 'text-end', segmentId: 'one' });
        return { content: 'answer' };
      },
    });
    const run = await manager.start({
      sessionId: 'failed-events',
      messages: [{ role: 'user', content: 'hello' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    const failed = await waitForRunStatus(manager, run.id, 'error');
    assert.equal(attempts, 1);
    assert.equal(failed.error, 'disk unavailable');
    assert.equal(failed.sequence, 0);
    assert.deepEqual(failed.events, []);
    const saved = JSON.parse(readFileSync(join(runsDir, run.id + '.json'), 'utf8'));
    assert.equal(saved.status, 'error');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('cancellation is confirmed without waiting for a stalled event write', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-stalled-events-'));
  const gate = deferred();
  const entered = deferred();
  const appended = deferred();
  try {
    const manager = createManager(runsDir, {
      createModel: () => ({}),
      appendEventLog: async () => {
        entered.resolve();
        await gate.promise;
        appended.resolve();
      },
      runAgent: async ({ onEvent }) => {
        onEvent({ type: 'text-start', segmentId: 'one' });
        return new Promise(() => {});
      },
    });
    const run = await manager.start({
      sessionId: 'stalled-events',
      messages: [{ role: 'user', content: 'hello' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await entered.promise;
    let timeout;
    try {
      const aborted = await Promise.race([
        manager.abort(run.id),
        new Promise((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('abort waited for disk')), 200);
        }),
      ]);
      assert.equal(aborted.status, 'aborted');
      assert.equal(JSON.parse(readFileSync(join(runsDir, run.id + '.json'), 'utf8')).status, 'aborted');
    } finally {
      clearTimeout(timeout);
    }
    gate.resolve();
    await appended.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(manager.get(run.id).status, 'aborted');
  } finally {
    gate.resolve();
    rmSync(runsDir, { recursive: true, force: true });
  }
});


test('initial async snapshot gates model execution and cancellation wins the queued write', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-snapshot-race-'));
  const entered = deferred();
  const gate = deferred();
  let calls = 0;
  const written = [];
  try {
    const manager = createManager(runsDir, {
      createModel: () => ({}),
      runAgent: async () => { calls += 1; return { content: 'should not run' }; },
      writeSnapshot: async (path, json, options) => {
        const data = JSON.parse(json);
        written.push(data.status);
        if (written.length === 1) {
          entered.resolve();
          await gate.promise;
        }
        const { writeFile } = await import('node:fs/promises');
        await writeFile(path, json, options);
      },
    });
    const input = {
      runId: 'run-snapshot-race',
      sessionId: 'snapshot-race',
      messages: [{ role: 'user', content: 'hello' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    };
    const starting = manager.start(input);
    const duplicate = manager.start(input);
    assert.strictEqual(starting, duplicate);
    await entered.promise;
    assert.equal(calls, 0);
    const aborting = manager.abort(input.runId);
    // Cancellation is queued behind the initial snapshot, but ownership is
    // revoked before it commits, so the model must not start.
    gate.resolve();
    await starting;
    const aborted = await aborting;
    assert.equal(aborted.status, 'aborted');
    assert.equal(calls, 0);
    assert.deepEqual(written, ['running', 'aborted']);
    const saved = JSON.parse(readFileSync(join(runsDir, input.runId + '.json'), 'utf8'));
    assert.equal(saved.status, 'aborted');
  } finally {
    gate.resolve();
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('a failed continuation snapshot restores idle state unless cancellation has taken over', async (t) => {
  for (const cancel of [false, true]) {
    await t.test(cancel ? 'keeps the queued cancellation' : 'allows a retry', async (t) => {
      const runsDir = mkdtempSync(join(tmpdir(), 'cherry-continue-write-'));
      const entered = deferred();
      const gate = deferred();
      t.after(() => { gate.resolve(); rmSync(runsDir, { recursive: true, force: true }); });
      const turns = [];
      let failNext = true;
      const manager = createManager(runsDir, {
        createModel: () => ({}),
        runAgent: async ({ messages }) => {
          turns.push(messages.map(({ content }) => content));
          return { content: `reply ${turns.length}` };
        },
        writeSnapshot: async (path, json, options) => {
          const snapshot = JSON.parse(json);
          if (failNext && snapshot.status === 'running' && snapshot.replyId === 'reply-two') {
            failNext = false;
            entered.resolve();
            await gate.promise;
            throw new Error('continuation snapshot failed');
          }
          writeFileSync(path, json, options);
        },
      });
      const started = await manager.start({
        sessionId: 'continue-write', replyId: 'reply-one',
        messages: [{ role: 'user', content: 'first message' }],
        modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
      });
      const idle = await waitForRunStatus(manager, started.id, 'idle');
      const path = join(runsDir, `${started.id}.json`);
      const saved = readFileSync(path, 'utf8');
      const request = { runId: started.id, replyId: 'reply-two', message: 'follow up', userMessageCount: 2 };
      const failing = assert.rejects(manager.continue(request), /continuation snapshot failed/);
      await entered.promise;
      const updates = [];
      t.after(manager.subscribe(started.id, 0, ({ run }) => { if (run) updates.push(run.status); }));
      const stopping = cancel ? manager.abort(started.id) : null;
      gate.resolve();
      await failing;
      assert.deepEqual(turns, [['first message']]);
      if (stopping) {
        const stopped = await stopping;
        assert.equal(stopped.status, 'aborted');
        assert.equal(stopped.error, 'Agent run aborted');
        assert.equal(JSON.parse(readFileSync(path, 'utf8')).status, 'aborted');
        await assert.rejects(manager.continue(request), /aborted and cannot continue/);
        assert.deepEqual(updates, ['running', 'aborted']);
      } else {
        assert.deepEqual(manager.get(started.id), idle);
        assert.equal(readFileSync(path, 'utf8'), saved);
        assert.deepEqual(updates, ['running', 'idle']);
        assert.equal((await manager.continue(request)).status, 'running');
        const completed = await waitForRunStatus(manager, started.id, 'idle');
        assert.equal(completed.replyId, request.replyId);
        assert.equal(completed.result.content, 'reply 2');
        assert.deepEqual(turns, [['first message'], ['first message', 'reply 1', request.message]]);
      }
    });
  }
});

test('idle is published only after its asynchronous recovery snapshot is durable', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-snapshot-idle-'));
  const entered = deferred();
  const gate = deferred();
  try {
    const manager = createManager(runsDir, {
      createModel: () => ({}),
      runAgent: async () => ({ content: 'done' }),
      writeSnapshot: async (path, json, options) => {
        if (JSON.parse(json).status === 'idle') {
          entered.resolve();
          await gate.promise;
        }
        const { writeFile } = await import('node:fs/promises');
        await writeFile(path, json, options);
      },
    });
    const run = await manager.start({
      sessionId: 'snapshot-idle',
      messages: [{ role: 'user', content: 'hello' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await entered.promise;
    assert.equal(manager.get(run.id).status, 'running');
    gate.resolve();
    await waitForRunStatus(manager, run.id, 'idle');
    const restored = createManager(runsDir);
    assert.equal(restored.get(run.id).status, 'idle');
    const saved = JSON.parse(readFileSync(join(runsDir, run.id + '.json'), 'utf8'));
    assert.equal(saved.resume.result.content, 'done');
  } finally {
    gate.resolve();
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('cancellation releases a run promptly even when the agent ignores abort', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-prompt-abort-'));
  const entered = deferred();
  const gate = deferred();
  let lateEmit;
  const manager = createManager(runsDir, {
    createModel: () => ({}),
    runAgent: async ({ onEvent }) => {
      lateEmit = onEvent;
      entered.resolve();
      await gate.promise;
      return { content: 'late result' };
    },
  });
  let timer;
  try {
    const started = await manager.start({
      sessionId: 'session-prompt-abort',
      replyId: 'reply-prompt-abort',
      messages: [{ role: 'user', content: 'test' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await entered.promise;
    const stopped = await Promise.race([
      manager.abort(started.id),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('cancellation waited for agent settlement')), 500);
      }),
    ]);
    assert.equal(stopped.status, 'aborted');
    lateEmit({ type: 'text-delta', text: 'stale' });
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const replay = manager.get(started.id);
    assert.equal(replay.status, 'aborted');
    assert.equal(replay.events.some((event) => event.text === 'stale'), false);
  } finally {
    clearTimeout(timer);
    gate.resolve();
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('stop during model initialization releases the session before the model is ready', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-startup-abort-'));
  const initializing = deferred();
  const model = deferred();
  const replacementEntered = deferred();
  let modelCalls = 0;
  let agentCalls = 0;
  const manager = createManager(runsDir, {
    createModel() {
      if (++modelCalls !== 1) return {};
      initializing.resolve();
      return model.promise;
    },
    runAgent: async () => {
      agentCalls += 1;
      replacementEntered.resolve();
      return { content: 'replacement' };
    },
  });
  const input = {
    sessionId: 'session-startup-abort',
    messages: [{ role: 'user', content: 'hello' }],
    modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
  };
  let timer;
  try {
    const run = await manager.start(input);
    const statuses = [];
    manager.subscribe(run.id, 0, ({ run: snapshot }) => {
      if (snapshot) statuses.push(snapshot.status);
    });
    await initializing.promise;
    const stopping = manager.abort(run.id);
    assert.strictEqual(manager.abort(run.id), stopping);
    const stopped = await Promise.race([
      stopping,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('stop waited for model initialization')), 500);
      }),
    ]);
    assert.equal(stopped.status, 'aborted');
    assert.deepEqual(statuses, ['running', 'aborted']);
    const replacement = await manager.start(input);
    await replacementEntered.promise;
    model.resolve({});
    await waitForRunStatus(manager, replacement.id, 'idle');
    assert.equal(agentCalls, 1);
    assert.equal(manager.get(run.id).status, 'aborted');
    assert.deepEqual(statuses, ['running', 'aborted']);
  } finally {
    clearTimeout(timer);
    model.resolve({});
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('stop during continuation attachment preparation cannot resurrect the run', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-continue-abort-'));
  const writing = deferred();
  const attachment = deferred();
  let calls = 0;
  const manager = createManager(runsDir, {
    createModel: () => ({}),
    runAgent: async () => { calls += 1; return { content: 'first reply' }; },
    writeFile: async () => {
      writing.resolve();
      await attachment.promise;
    },
  });
  try {
    const run = await manager.start({
      sessionId: 'session-continue-abort',
      messages: [{ role: 'user', content: 'first message' }],
      modelConfig: { provider: 'openai', model: 'test', apiKey: 'test' },
    });
    await waitForRunStatus(manager, run.id, 'idle');
    const continuing = manager.continue({
      runId: run.id,
      replyId: 'second-reply',
      message: 'second message',
      images: [{ name: 'test.png', dataUrl: 'data:image/png;base64,AA==' }],
    });
    await writing.promise;
    const stopped = await manager.abort(run.id);
    assert.equal(stopped.status, 'aborted');
    attachment.resolve();
    await assert.rejects(continuing, /aborted and cannot continue/);
    assert.equal(calls, 1);
    assert.equal(manager.get(run.id).status, 'aborted');
  } finally {
    attachment.resolve();
    rmSync(runsDir, { recursive: true, force: true });
  }
});

function delegationModel(parentReply, childReply) {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  return new MockLanguageModelV3({
    doStream: async (options) => {
      const handler = options.tools.some(({ name }) => name === 'spawn_agent') ? parentReply : childReply;
      const reply = await handler(options);
      const chunks = typeof reply === 'string'
        ? [
          { type: 'text-start', id: 'answer' },
          { type: 'text-delta', id: 'answer', delta: reply },
          { type: 'text-end', id: 'answer' },
        ]
        : [{ type: 'tool-call', toolCallId: 'delegate-tool', toolName: reply.name, input: JSON.stringify(reply.args) }];
      return { stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start', warnings: [] }, ...chunks,
          { type: 'finish', finishReason: { unified: typeof reply === 'string' ? 'stop' : 'tool-calls' }, usage },
        ],
        initialDelayInMs: null,
        chunkDelayInMs: null,
      }) };
    },
  });
}

function delegateRunInput() {
  return {
    sessionId: 'delegate-session',
    agentId: 'agent-parent',
    messages: [{ role: 'user', content: 'delegate' }],
    modelConfig: { provider: 'openai', model: 'parent', apiKey: 'parent-secret' },
    runtimeContext: { activeAgent: { id: 'agent-parent', name: 'Parent' } },
    sandboxToolConfig: {
      disabledTools: ['web_fetch'],
      delegates: [
        { id: 'agent-child', name: 'Child', agentIdentity: 'Child identity' },
      ],
    },
  };
}

test('sandbox delegation uses the parent model and keeps child identity, progress and usage', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-spawn-'));
  try {
    const createdModels = [];
    let childRequests = 0;
    let parentRequests = 0;
    const sessionModel = delegationModel(({ tools }) => {
      assert.ok(tools.some((tool) => tool.name === 'spawn_agent'));
      assert.ok(!tools.some((tool) => tool.name === 'web_fetch'));
      return ++parentRequests === 1 ? {
        name: 'spawn_agent', args: { shared_context: 'shared notes', tasks: [
          { task: 'not runnable', agent_name: 'Missing' },
          { task: 'inspect safely', agent_name: 'Child' },
        ] },
      } : 'parent done';
    }, ({ prompt, tools }) => {
      const serialized = JSON.stringify(prompt);
      assert.match(serialized, /Child identity/);
      assert.match(serialized, /shared notes/);
      assert.match(serialized, /inspect safely/);
      assert.doesNotMatch(serialized, /child-secret|parent-secret/);
      assert.ok(!tools.some((tool) => ['spawn_agent', 'schedule_wakeup', 'web_fetch', 'memory'].includes(tool.name)));
      return ++childRequests === 1
        ? { name: 'execute_command', args: { command: 'BLOCKED' } }
        : (assert.match(serialized, /Command blocked by sandbox policy/), 'child done');
    });
    const manager = createManager(runsDir, {
      createModel: ({ model }) => { createdModels.push(model); return sessionModel; },
      validateCommand: () => ({ blocked: true }),
      execCommand: () => assert.fail('A delegated command bypassed policy'),
    });
    const input = delegateRunInput();
    // Older protocol 5 clients sent credentials for each eligible delegate.
    input.sandboxToolConfig.delegates[0].modelConfig = { provider: 'openai', model: 'child', apiKey: 'child-secret' };
    const started = await manager.start(input);
    const final = await waitForRunStatus(manager, started.id, 'idle');
    assert.deepEqual(createdModels, ['parent']);
    assert.doesNotMatch(readFileSync(join(runsDir, `${started.id}.json`), 'utf8'), /child-secret/);
    assert.equal(final.result.content, 'parent done');
    const [spawn] = final.result.toolCalls;
    assert.match(spawn.result, /Missing failed: Agent not found: Missing[\s\S]*Child \(agent-child\) completed\.[\s\S]*child done/);
    assert.equal(final.result.usage.turn_total_tokens, 8);
    assert.ok(final.events.some((event) => event.type === 'tool-status'
      && event.toolName === 'spawn_agent' && /\[Child\] finished/.test(event.terminalOutput || '')));
    assert.doesNotMatch(JSON.stringify(final), /child-secret|parent-secret/);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('sandbox delegates follow the current model after a restart and a session model switch', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-spawn-resume-'));
  try {
    const input = delegateRunInput();
    const calls = [];
    const options = {
      createModel: ({ reasoningEffort }) => ({ reasoningEffort }),
      async runAgent({ agentId, languageModel, provider, model, contextWindow, dispatchTool }) {
        calls.push({ agentId, languageModel, provider, model, contextWindow });
        if (agentId === input.agentId) {
          await dispatchTool('spawn_agent', { task: 'next', agent_name: 'Child' }, { agentId });
        }
        return { content: 'done' };
      },
    };
    const first = createManager(runsDir, options);
    const started = await first.start(input);
    await waitForRunStatus(first, started.id, 'idle');
    const path = join(runsDir, `${started.id}.json`);
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    saved.resume.input.sandboxToolConfig.delegates[0].modelConfig = {
      provider: 'openai', model: 'old-default', apiKey: 'old-secret', reasoningEffort: 'low',
    };
    writeFileSync(path, JSON.stringify(saved));

    const second = createManager(runsDir, options);
    await second.continue({
      runId: started.id, message: 'next', userMessageCount: 2,
      modelConfig: { provider: 'anthropic', model: 'new', apiKey: 'new-secret', contextWindow: 80_000, reasoningEffort: 'high' },
    });
    await waitForRunStatus(second, started.id, 'idle');
    assert.deepEqual(calls.map(({ model }) => model), ['parent', 'parent', 'new', 'new']);
    assert.equal(calls[3].languageModel, calls[2].languageModel);
    assert.deepEqual(calls[3], {
      agentId: 'agent-child', provider: 'anthropic', model: 'new', contextWindow: 80_000,
      languageModel: { reasoningEffort: 'high' },
    });
    assert.doesNotMatch(readFileSync(path, 'utf8'), /old-secret/);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('sandbox tool config refreshes on continue, and disables dispatch as well as schema', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-spawn-settings-'));
  try {
    const snapshots = [];
    const manager = createManager(runsDir, {
      createModel: () => ({}),
      async runAgent({ toolSchemas, dispatchTool, systemPrompt, agentId }) {
        snapshots.push({ names: toolSchemas.map(({ name }) => name), systemPrompt });
        if (snapshots.length === 2) {
          await assert.rejects(async () => dispatchTool('spawn_agent', { task: 'blocked' }, { agentId }), /Tool not available/);
        }
        return { content: 'done' };
      },
    });
    const started = await manager.start(delegateRunInput());
    await waitForRunStatus(manager, started.id, 'idle');
    await manager.continue({
      runId: started.id, message: 'next', userMessageCount: 2,
      sandboxToolConfig: { disabledTools: ['spawn_agent', 'execute_command'], delegates: [] },
      systemPrompt: 'updated runtime prompt',
    });
    await waitForRunStatus(manager, started.id, 'idle');
    assert.ok(snapshots[0].names.includes('spawn_agent'));
    assert.ok(!snapshots[1].names.includes('spawn_agent') && !snapshots[1].names.includes('execute_command'));
    assert.equal(snapshots[1].systemPrompt, 'updated runtime prompt');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test('aborting the durable parent aborts its child and does not start queued siblings', { timeout: 2_000 }, async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'cherry-spawn-abort-'));
  try {
    const childStarted = deferred();
    const childAborted = deferred();
    let childRequests = 0;
    const sessionModel = delegationModel(() => ({ name: 'spawn_agent', args: {
      tasks: [{ task: 'first', agent_name: 'Child' }, { task: 'queued', agent_name: 'Child' }],
    } }), ({ abortSignal }) => {
      childRequests += 1;
      return new Promise((_resolve, reject) => {
        abortSignal.addEventListener('abort', () => {
          childAborted.resolve();
          reject(abortSignal.reason);
        }, { once: true });
        childStarted.resolve();
      });
    });
    const manager = createManager(runsDir, { createModel: () => sessionModel });
    const started = await manager.start(delegateRunInput());
    await childStarted.promise;
    await manager.abort(started.id);
    await childAborted.promise;
    assert.equal(manager.get(started.id).status, 'aborted');
    assert.equal(childRequests, 1);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});
