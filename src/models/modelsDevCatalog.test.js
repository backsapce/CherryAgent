import assert from 'node:assert/strict';
import test from 'node:test';
import config from '../config/config.js';
import { getStaticContextWindow } from './contextWindow.js';
import llm from './llm.js';
import { findModelsDevModel, resetModelsDevCatalog } from './modelsDevCatalog.js';
import { resolveReasoningLevels } from './reasoning.js';

test('profile and reasoning lookups share a deadline through body parsing and can retry', async (t) => {
  resetModelsDevCatalog();
  t.after(resetModelsDevCatalog);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(config, 'set', async () => {});
  t.mock.method(console, 'warn', () => {});
  const { id: providerId } = await llm.configureProvider({ type: 'openai' });
  const model = 'shared-model';
  let markBodyStarted;
  const bodyStarted = new Promise((resolve) => { markBodyStarted = resolve; });
  const signals = [];
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    assert.equal(url, 'https://models.dev/experimental/v2.0/providers/openai.json');
    signals.push(signal);
    if (signals.length === 1) {
      return {
        ok: true,
        json() {
          markBodyStarted();
          return new Promise(() => {});
        },
      };
    }
    return Response.json({
      id: 'openai',
      models: { [model]: { capabilities: { reasoning: { supported: true } }, limit: { context: 9000 } } },
    });
  });

  const saving = llm.configureLlm({ providerId, model });
  const levels = resolveReasoningLevels('openai', model);
  await bodyStarted;
  assert.equal(signals.length, 1, 'both consumers await the same shard');
  t.mock.timers.tick(5_000);
  assert.equal((await saving).contextWindow, getStaticContextWindow('openai', model));
  assert.deepEqual(await levels, []);
  assert.equal(signals[0].aborted, true);

  const saved = await llm.configureLlm({ providerId, model, contextWindow: null });
  assert.equal(saved.contextWindow, 9000);
  assert.deepEqual(await resolveReasoningLevels('openai', model), ['low', 'medium', 'high']);
  assert.equal(signals.length, 2);
});

test('metadata lookup prefers the connection shard and falls back only to likely labs', async (t) => {
  resetModelsDevCatalog();
  t.after(resetModelsDevCatalog);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(url);
    if (url.endsWith('/openrouter.json')) return Response.json({
      id: 'openrouter', models: { 'anthropic/claude-sonnet-4-6': { limit: { context: 123_000 } } },
    });
    if (url.endsWith('/anthropic.json')) return Response.json({
      id: 'anthropic', models: { 'claude-sonnet-4-7': { limit: { context: 456_000 } } },
    });
    throw new Error(`Unexpected URL: ${url}`);
  });
  const base = 'https://models.dev/experimental/v2.0/providers';
  const routed = await findModelsDevModel('openrouter', 'anthropic/claude-sonnet-4-6');
  assert.equal(routed.limit.context, 123_000);
  assert.deepEqual(requests, [`${base}/openrouter.json`]);

  const fallback = await findModelsDevModel('openrouter', 'anthropic/claude-sonnet-4.7');
  assert.equal(fallback.limit.context, 456_000);
  assert.equal((await findModelsDevModel('custom-openai', 'claude-sonnet-4-7')).limit.context, 456_000);
  assert.equal(await findModelsDevModel('custom-openai', 'private-alias'), null);
  assert.deepEqual(requests, [`${base}/openrouter.json`, `${base}/anthropic.json`]);
});

test('missing provider shards are cached misses and do not block other candidates', async (t) => {
  resetModelsDevCatalog();
  t.after(resetModelsDevCatalog);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(url);
    if (url.endsWith('/openai.json')) return Response.json({
      id: 'openai', models: { 'gpt-5': { limit: { context: 400_000 } } },
    });
    return new Response(null, { status: 404 });
  });
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await findModelsDevModel('custom-openai', 'relay/gpt-5')).limit.context, 400_000);
  }
  assert.deepEqual(requests, [
    'https://models.dev/experimental/v2.0/providers/relay.json',
    'https://models.dev/experimental/v2.0/providers/openai.json',
  ]);
});
