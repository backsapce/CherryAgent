import { waitWithAbort } from '../utils/misc.js';
import { getModelsDevProviderCandidates } from './modelLogos.js';

const PROVIDERS_URL = 'https://models.dev/experimental/v2.0/providers';
const PROVIDER_TIMEOUT_MS = 5_000;
const providerPromises = new Map();

async function fetchProvider(providerId) {
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = setTimeout(() => controller.abort(new Error('models.dev provider lookup timed out')), PROVIDER_TIMEOUT_MS);
  try {
    return await waitWithAbort(fetch(`${PROVIDERS_URL}/${encodeURIComponent(providerId)}.json`, { signal }).then((response) => {
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`models.dev error ${response.status}`);
      return response.json();
    }), signal);
  } finally {
    clearTimeout(timeout);
  }
}

function loadProvider(providerId) {
  if (!providerPromises.has(providerId)) {
    const pending = fetchProvider(providerId).catch((error) => {
      if (providerPromises.get(providerId) === pending) providerPromises.delete(providerId);
      throw error;
    });
    providerPromises.set(providerId, pending);
  }
  return providerPromises.get(providerId);
}

export async function findModelsDevModel(providerId, model, matches = () => true) {
  const id = String(model || '').trim().replace(/^models\//, '');
  if (!providerId || !id) return null;
  const bare = id.slice(id.indexOf('/') + 1);
  const ids = new Set([id, bare, id.replace(/(\d)\.(\d)/g, '$1-$2'), bare.replace(/(\d)\.(\d)/g, '$1-$2')]);

  // Do not scan all providers on a miss: v2's index does not contain model IDs.
  for (const candidate of getModelsDevProviderCandidates(providerId, id)) {
    if (candidate === 'custom-openai') continue; // Local connection type, not a published shard.
    const models = (await loadProvider(candidate))?.models;
    if (!models) continue;
    for (const modelId of ids) {
      if (Object.hasOwn(models, modelId) && matches(models[modelId])) return models[modelId];
    }
  }
  return null;
}

/** Test hook: drop cached provider shards so fetch can be re-mocked. */
export function resetModelsDevCatalog() { providerPromises.clear(); }
