import assert from 'node:assert/strict';
import test from 'node:test';
import yaml from 'js-yaml';
import { createAgent, ensureDefaultAgent } from '../agents/agents.js';
import { loadStartupSessions } from '../sessionStartup.js';
import config from '../config/config.js';
import { immutableSessionData, reconcileStoredSessions } from '../sessionRefresh.js';
import { createSessionSaveCoordinator } from '../sessionPersistence.js';
import { normalizeSessionArchive, sessionArchivePolicy } from './sessionCloud.js';
import {
  cloudRecoveryBodies,
  compressHistoricalSessions,
  deletePath,
  deleteSession,
  getFileBlob,
  loadFiles,
  loadSessionMetadata,
  readFileContent,
  readSessionRecoveryJournal,
  writeSessionRecoveryJournal,
  exportToZip,
  importFromZip,
  loadSessionMessages,
  readPathBytes,
  readPathText,
  registerOpfsSyncHook,
  saveSessions,
  writePathBytes,
  writePathText,
} from '../vfs/opfs.js';
import { compressSessionBody } from '../vfs/sessionCompression.js';
import { formatHotFileBody, planSessionArchive } from '../vfs/sessionArchive.js';
import {
  __syncInternals,
  prepareSessionArchiveChange,
  pullSync,
  pushSync,
  restoreEmptySessionFile,
  subscribeSyncStatus,
  syncNow,
  syncResultChangedLocal,
  testSyncConnection,
} from './syncManager.js';
import { objectKey } from './s3Backend.js';
import {
  createStructuredUpdate,
  formatStructuredContent,
  readStructuredUpdate,
} from './yjsMerge.js';

const SYNC_CONFIG = {
  providerPreset: 's3',
  region: 'us-east-1',
  bucket: 'test-bucket',
  prefix: 'cherry-agent',
  accessKeyId: 'test-access-key',
  secretAccessKey: 'test-secret-key',
  maxConcurrentRequests: 2,
};
const OSS_SYNC_CONFIG = {
  ...SYNC_CONFIG,
  providerPreset: 'aliyun-oss',
  region: 'cn-beijing',
};
const CURRENT_MANIFEST_FILE = 'manifest.v3.json';
const LEGACY_MANIFEST_FILE = 'manifest.json';

class MemoryFileHandle {
  kind = 'file';

  constructor(name) {
    this.name = name;
    this.blob = new Blob([]);
    this.lastModified = 1;
  }

  async getFile() {
    MemoryFileHandle.getFileCalls.set(
      this.name,
      (MemoryFileHandle.getFileCalls.get(this.name) || 0) + 1
    );
    return new File([this.blob], this.name, { lastModified: this.lastModified });
  }

  async createWritable() {
    const chunks = [];
    return {
      write: async (content) => chunks.push(content),
      close: async () => {
        this.blob = new Blob(chunks);
        this.lastModified = MemoryFileHandle.nextTimestamp++;
      },
    };
  }

  static nextTimestamp = 10_000;
  static getFileCalls = new Map();
}

class MemoryDirectoryHandle {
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
    const directory = new MemoryDirectoryHandle();
    this.entries.set(name, directory);
    return directory;
  }

  async getFileHandle(name, options = {}) {
    const existing = this.entries.get(name);
    if (existing) {
      if (existing.kind !== 'file') throw new Error(`${name} is not a file`);
      return existing;
    }
    if (!options.create) throw new Error(`File not found: ${name}`);
    const file = new MemoryFileHandle(name);
    this.entries.set(name, file);
    return file;
  }

  async removeEntry(name, options = {}) {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`Entry not found: ${name}`);
    if (entry.kind === 'directory' && entry.entries.size > 0 && !options.recursive) {
      const error = new Error(`Directory is not empty: ${name}`);
      error.name = 'InvalidModificationError';
      throw error;
    }
    this.entries.delete(name);
  }

  async *[Symbol.asyncIterator]() {
    yield* this.entries;
  }
}

function useMemoryOpfs(originRoot = new MemoryDirectoryHandle()) {
  Object.defineProperty(globalThis.navigator, 'storage', {
    configurable: true,
    value: { getDirectory: async () => originRoot },
  });
  return originRoot;
}

function copyBytes(bytes) {
  return bytes == null ? null : new Uint8Array(bytes);
}

async function bodyBytes(body) {
  if (body instanceof Uint8Array) return copyBytes(body);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  return new TextEncoder().encode(String(body));
}

async function sha256Text(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256Bytes(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function rawManifestEntry(path, content, updatedAt = '2026-01-01T00:00:00.000Z') {
  const hash = await sha256Text(content);
  return {
    structured: false,
    deleted: false,
    hash,
    hashType: 'content',
    size: new TextEncoder().encode(content).byteLength,
    updatedAt,
    revision: 1,
    objectKey: objectKey(OSS_SYNC_CONFIG, __syncInternals.objectPath(path, hash)),
  };
}

function causalManifest(clientId, generation, seen, files) {
  return {
    version: 2,
    updatedAt: '2026-01-01T00:00:00.000Z',
    shardMeta: { clientId, generation, seen: { ...seen, [clientId]: generation } },
    files,
  };
}

class MemoryBackend {
  constructor() {
    this.objects = new Map();
    this.etags = new Map();
    this.requests = [];
    this.revision = 0;
    this.beforeManifestPut = null;
    this.exposeEtags = true;
  }

  etag(key) {
    return this.etags.get(key) || null;
  }

  setJson(key, data) {
    this.objects.set(key, new TextEncoder().encode(JSON.stringify(data)));
    this.etags.set(key, `"${++this.revision}"`);
  }

  json(key) {
    const bytes = this.objects.get(key);
    return bytes ? JSON.parse(new TextDecoder().decode(bytes)) : null;
  }

  resetRequests() {
    this.requests.length = 0;
  }

  count(operation, key = null) {
    return this.requests.filter((request) => (
      request.operation === operation && (key == null || request.key === key)
    )).length;
  }

  countPayloadPuts() {
    return this.requests.filter((request) => (
      request.operation === 'putBytes' && !request.key.includes('/.probe/')
    )).length;
  }

  async getJsonWithMetadata(key, fallback = null, options = {}) {
    this.requests.push({ operation: 'getJson', key, options });
    if (options.ifNoneMatch && options.ifNoneMatch === this.etag(key)) {
      return {
        data: fallback,
        etag: this.exposeEtags ? this.etag(key) : null,
        lastModified: null,
        contentLength: 0,
        notModified: true,
        exists: true,
      };
    }
    return {
      data: this.json(key) ?? fallback,
      etag: this.exposeEtags ? this.etag(key) : null,
      lastModified: null,
      contentLength: this.objects.get(key)?.byteLength ?? null,
      notModified: false,
      exists: this.objects.has(key),
    };
  }

  async putJson(key, data, options = {}) {
    this.requests.push({ operation: 'putJson', key, options });
    if (
      this.beforeManifestPut
      && (key.endsWith(`/${CURRENT_MANIFEST_FILE}`) || key.includes('/manifests/'))
    ) {
      const hook = this.beforeManifestPut;
      this.beforeManifestPut = null;
      await hook({ key, data, options, backend: this });
    }
    const currentEtag = this.etag(key);
    if (options.ifNoneMatch === '*' && this.objects.has(key)) throw preconditionError();
    if (options.ifMatch && options.ifMatch !== currentEtag) throw preconditionError();
    this.setJson(key, data);
    return { etag: this.exposeEtags ? this.etag(key) : null, versionId: null };
  }

  async getBytes(key, options = {}) {
    this.requests.push({ operation: 'getBytes', key, options });
    const bytes = copyBytes(this.objects.get(key));
    if (bytes && options.maxBytes != null && bytes.byteLength > options.maxBytes) {
      throw new Error(`Object exceeds maxBytes: ${key}`);
    }
    return bytes;
  }

  async putBytes(key, body, contentType = 'application/octet-stream', options = {}) {
    if (contentType && typeof contentType === 'object') {
      options = contentType;
    }
    this.requests.push({ operation: 'putBytes', key, options });
    const currentEtag = this.etag(key);
    if (options.ifNoneMatch === '*' && this.objects.has(key)) throw preconditionError();
    if (options.ifMatch && options.ifMatch !== currentEtag) throw preconditionError();
    this.objects.set(key, await bodyBytes(body));
    this.etags.set(key, `"${++this.revision}"`);
    return { etag: this.exposeEtags ? this.etag(key) : null, versionId: null };
  }

  async list(prefix, options = {}) {
    this.requests.push({ operation: 'list', key: prefix, options });
    return [...this.objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort()
      .slice(0, options.maxObjects || Infinity)
      .map((key) => ({
        key,
        etag: this.etag(key),
        size: this.objects.get(key)?.byteLength ?? null,
        lastModified: null,
      }));
  }

  async delete(key, options = {}) {
    this.requests.push({ operation: 'delete', key, options });
    if (options.ifMatch && options.ifMatch !== this.etag(key)) throw preconditionError();
    this.objects.delete(key);
    this.etags.delete(key);
  }

  async test() {
    return true;
  }
}

function preconditionError() {
  const error = new Error('Precondition failed');
  error.name = 'PreconditionFailed';
  error.$metadata = { httpStatusCode: 412 };
  return error;
}

function installBackend(backend) {
  return __syncInternals.setSyncBackendFactoryForTests(() => backend);
}

async function pathMissing(path) {
  try {
    await readPathText(path);
    return false;
  } catch {
    return true;
  }
}

test('a warm no-op sync reads one manifest and uploads no payload or manifest', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  try {
    await writePathText('files/note.md', 'hello', { internal: true });
    await syncNow(SYNC_CONFIG);
    assert.equal(backend.count('getJson', manifestKey), 1);
    assert.equal(backend.count('putJson', manifestKey), 1);
    assert.equal(backend.countPayloadPuts(), 1);
    // The creator performs one follow-up opposite-mode check, after which the
    // steady-state path is a single conditional GET.
    await syncNow(SYNC_CONFIG);
    const stateBeforeNoOp = JSON.parse(await readPathText('.sync/state.json'));

    backend.resetRequests();
    MemoryFileHandle.getFileCalls.clear();
    const nextLocalTimestamp = MemoryFileHandle.nextTimestamp;
    const result = await syncNow(SYNC_CONFIG);
    assert.equal(result.pushed.uploaded, 0);
    assert.equal(backend.count('getJson', manifestKey), 1);
    assert.equal(backend.count('putJson', manifestKey), 0);
    assert.equal(backend.count('putJson'), 0);
    assert.equal(backend.countPayloadPuts(), 0);
    assert.equal(backend.requests.find((request) => request.operation === 'getJson').options.ifNoneMatch != null, true);
    assert.equal(MemoryFileHandle.getFileCalls.get('note.md'), 1);
    const stateAfterNoOp = JSON.parse(await readPathText('.sync/state.json'));
    delete stateBeforeNoOp.lastSyncAt;
    delete stateAfterNoOp.lastSyncAt;
    assert.deepEqual(stateAfterNoOp, stateBeforeNoOp);
    assert.equal(MemoryFileHandle.nextTimestamp, nextLocalTimestamp);
  } finally {
    restoreBackend();
  }
});

test('an empty destination no-op does not rewrite local sync state', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  try {
    useMemoryOpfs();
    await syncNow(SYNC_CONFIG);
    await syncNow(SYNC_CONFIG);
    const stateBefore = await readPathText('.sync/state.json');

    backend.resetRequests();
    await syncNow(SYNC_CONFIG);
    assert.equal(await readPathText('.sync/state.json'), stateBefore);
    assert.equal(backend.count('getJson', manifestKey), 1);
    assert.equal(backend.count('putJson'), 0);
    assert.equal(backend.countPayloadPuts(), 0);
  } finally {
    restoreBackend();
  }
});

test('a truncated semantic sync state fails closed without touching local or remote data', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const corruptState = '{"version":2,"files":null,"pendingSensitiveDeletes":{}}';
  try {
    await writePathText('files/protected.md', 'keep me', { internal: true });
    await writePathText('.sync/state.json', corruptState, { internal: true });
    backend.resetRequests();

    await assert.rejects(syncNow(SYNC_CONFIG), /invalid files index/i);
    assert.equal(await readPathText('files/protected.md'), 'keep me');
    assert.equal(await readPathText('.sync/state.json'), corruptState);
    assert.equal(backend.requests.length, 0);
  } finally {
    restoreBackend();
  }
});

test('a first write interrupted before close can be retried without uploading empty session files', async (t) => {
  for (const sync of [SYNC_CONFIG, OSS_SYNC_CONFIG]) await t.test(sync.providerPreset, async () => {
    const backend = new MemoryBackend();
    const restore = installBackend(backend);
    const messages = Array.from({ length: 210 }, (_, i) => ({ id: `m${i}`, content: `message ${i}` }));
    try {
      useMemoryOpfs();
      await saveSessions([{ id: 'chat', messages }]);
      await syncNow(sync);
      useMemoryOpfs();
      // OPFS creates the destination immediately, then swaps in its contents
      // only at close(). Simulate the browser dying before that swap.
      await writePathText('.sync/state.json', '', { internal: true });
      await writePathText('session.json', '', { internal: true });
      await writePathText('sessions/chat.json', '', { internal: true });
      await writePathText('sessions/chat/c0000.json.gz', '', { internal: true });
      backend.resetRequests();
      await pushSync(sync);
      assert.equal(backend.countPayloadPuts(), 0);
      await syncNow(sync);
      assert.equal((await loadSessionMetadata())[0].id, 'chat');
      assert.deepEqual(await loadSessionMessages('chat'), messages);
      assert.equal(backend.countPayloadPuts(), 0);
      assert.equal(syncResultChangedLocal(await syncNow(sync)), false);

      // A previous sync may already know the current remote revision.
      await writePathText('sessions/chat.json', '', { internal: true });
      await syncNow(sync);
      assert.deepEqual(await loadSessionMessages('chat'), messages);
      await writePathText('sessions/chat.json', '{broken', { internal: true });
      await assert.rejects(syncNow(sync), SyntaxError);
      assert.equal(await readPathText('sessions/chat.json'), '{broken');
    } finally { restore(); }
  });
});

test('startup can restore only the interrupted file while preserving the journal and unrelated local data', async () => {
  const backend = new MemoryBackend();
  const restore = installBackend(backend);
  const sync = { ...SYNC_CONFIG, enabled: true };
  const initial = { id: 'private-chat', title: 'private', messages: [{ id: 'm1', content: 'original' }] };
  const path = 'sessions/private-chat.json';
  const draft = { ...initial, messages: [...initial.messages, { id: 'm2', content: 'draft' }] };
  try {
    useMemoryOpfs();
    await saveSessions([initial]);
    await syncNow(sync);
    useMemoryOpfs();
    await config.init();
    await config.set('sync', sync);
    await writePathText('session.json', '', { internal: true });
    await writePathText(path, '', { internal: true });
    await writePathText('files/local.txt', 'keep');
    await writeSessionRecoveryJournal({ baseline: [initial], sessions: [draft] });
    const journal = await readPathText('.sync/session-recovery.json');
    backend.resetRequests();
    await assert.rejects(loadStartupSessions(), ({ failure }) => failure.emptySessionPath === 'session.json');
    await restoreEmptySessionFile('session.json');
    await assert.rejects(loadStartupSessions(), ({ failure }) => {
      assert.doesNotMatch(JSON.stringify(failure.diagnostic), /private/);
      return failure.emptySessionPath === path;
    });
    const key = backend.json(objectKey(sync, CURRENT_MANIFEST_FILE)).files[path].yjsKey;
    const bytes = backend.objects.get(key);
    backend.objects.set(key, new Uint8Array(bytes.length));
    await assert.rejects(restoreEmptySessionFile(path), /integrity/);
    assert.equal(await readPathText(path), '');
    backend.objects.set(key, bytes);
    await restoreEmptySessionFile(path);
    const { sessions } = await loadStartupSessions();
    assert.deepEqual(sessions, [draft]);
    await writePathText(path, 'concurrent edit', { internal: true });
    await assert.rejects(restoreEmptySessionFile(path), /changed during recovery/);
    await assert.rejects(restoreEmptySessionFile('config.yaml'), /unavailable/);
    assert.equal(await readPathText(path), 'concurrent edit');
    assert.equal(await readPathText('files/local.txt'), 'keep');
    assert.equal(await readPathText('.sync/session-recovery.json'), journal);
    assert.equal(backend.count('putJson') + backend.count('putBytes'), 0);
    assert.ok(await pathMissing('.sync/state.json'));
  } finally { restore(); }
});

test('identical raw files share one upload and one download per sync run', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  try {
    useMemoryOpfs();
    await writePathText('files/copy-a.bin', 'same payload', { internal: true });
    await writePathText('files/copy-b.bin', 'same payload', { internal: true });
    const result = await syncNow(SYNC_CONFIG);
    const manifest = backend.json(manifestKey);
    const sharedKey = manifest.files['files/copy-a.bin'].objectKey;
    assert.equal(manifest.files['files/copy-b.bin'].objectKey, sharedKey);
    assert.equal(result.pushed.uploaded, 1);
    assert.equal(backend.count('putBytes', sharedKey), 1);

    useMemoryOpfs();
    backend.resetRequests();
    await pullSync(SYNC_CONFIG);
    assert.equal(await readPathText('files/copy-a.bin'), 'same payload');
    assert.equal(await readPathText('files/copy-b.bin'), 'same payload');
    assert.equal(backend.count('getBytes', sharedKey), 1);
  } finally {
    restoreBackend();
  }
});

test('a later identical file reuses an already referenced content-addressed object', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  try {
    await writePathText('files/original.bin', 'same bytes', { internal: true });
    await syncNow(SYNC_CONFIG);
    const originalKey = backend.json(manifestKey).files['files/original.bin'].objectKey;

    await writePathText('files/later-copy.bin', 'same bytes', { internal: true });
    backend.resetRequests();
    await syncNow(SYNC_CONFIG);

    const manifest = backend.json(manifestKey);
    assert.equal(manifest.files['files/later-copy.bin'].objectKey, originalKey);
    assert.equal(backend.countPayloadPuts(), 0);
  } finally {
    restoreBackend();
  }
});

test('deterministic structured snapshots deduplicate across later sync runs', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const content = JSON.stringify({ items: [{ id: 'same', enabled: true }], count: 3 });
  try {
    await writePathText('files/first.json', content, { internal: true });
    await syncNow(SYNC_CONFIG);
    const firstKey = backend.json(manifestKey).files['files/first.json'].yjsKey;

    await writePathText('files/second.json', content, { internal: true });
    backend.resetRequests();
    await syncNow(SYNC_CONFIG);

    assert.equal(backend.json(manifestKey).files['files/second.json'].yjsKey, firstKey);
    assert.equal(backend.countPayloadPuts(), 0);
  } finally {
    restoreBackend();
  }
});

test('a manual push queues behind an active pull instead of aliasing its result', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const originalGetJson = backend.getJsonWithMetadata.bind(backend);
  let releaseManifestRead;
  let markManifestReadStarted;
  const manifestReadStarted = new Promise((resolve) => { markManifestReadStarted = resolve; });
  const manifestReadGate = new Promise((resolve) => { releaseManifestRead = resolve; });
  let blocked = false;
  try {
    backend.setJson(manifestKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2026-01-01T00:00:00.000Z',
      files: {},
    });
    backend.getJsonWithMetadata = async (...args) => {
      if (!blocked && args[0] === manifestKey) {
        blocked = true;
        markManifestReadStarted();
        await manifestReadGate;
      }
      return originalGetJson(...args);
    };
    useMemoryOpfs();
    const pull = pullSync(SYNC_CONFIG);
    await manifestReadStarted;
    await writePathText('files/queued.md', 'queued push', { internal: true });
    const push = syncNow(SYNC_CONFIG);
    releaseManifestRead();
    await Promise.all([pull, push]);

    assert.ok(backend.json(manifestKey).files['files/queued.md']);
  } finally {
    releaseManifestRead?.();
    restoreBackend();
  }
});

test('a sync run reports file-scoped progress and clears it when idle', async () => {
  // Every backend op yields one macrotask so the 0 ms progress-notify timers
  // get an observation window inside each phase instead of being starved by
  // the memory OPFS's pure-microtask promise chains.
  const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
  class YieldingBackend extends MemoryBackend {
    async getJsonWithMetadata(...args) { await tick(); return super.getJsonWithMetadata(...args); }
    async putJson(...args) { await tick(); return super.putJson(...args); }
    async getBytes(...args) { await tick(); return super.getBytes(...args); }
    async putBytes(...args) { await tick(); return super.putBytes(...args); }
    async list(...args) { await tick(); return super.list(...args); }
    async delete(...args) { await tick(); return super.delete(...args); }
  }
  useMemoryOpfs();
  const backend = new YieldingBackend();
  const restoreBackend = installBackend(backend);
  const restoreInterval = __syncInternals.setProgressNotifyIntervalForTests(0);
  // Serial transfers guarantee the per-item progress increments land inside an
  // observable window instead of being coalesced away by parallel completion.
  const serialSyncConfig = { ...SYNC_CONFIG, maxConcurrentRequests: 1 };
  try {
    await writePathText('files/a.md', 'a', { internal: true });
    await writePathText('files/b.md', 'b', { internal: true });
    await writePathText('files/c.md', 'c', { internal: true });

    const notifications = [];
    const unsubscribe = subscribeSyncStatus((status) => notifications.push(status));
    try {
      await syncNow(serialSyncConfig);
      // Simulate a second device with an empty local tree: the next run has
      // real download work, so the pull phase carries a file count.
      useMemoryOpfs();
      await syncNow(serialSyncConfig);
    } finally {
      unsubscribe();
    }

    const phases = notifications
      .map((status) => status.progress?.phase)
      .filter(Boolean);
    assert.ok(phases.includes('scan'), 'scan phase reported');
    assert.ok(phases.includes('pull'), 'pull phase reported');
    assert.ok(phases.includes('push'), 'push phase reported');
    assert.ok(phases.includes('commit'), 'commit phase reported');

    const progressOf = (phase) => notifications
      .map((status) => status.progress)
      .filter((progress) => progress?.phase === phase);

    // Intermediate values inside a phase are coalesced by the notify throttle,
    // so phase presence, per-phase totals, and the idle reset are the stable
    // contract this test pins down.
    const scanProgress = progressOf('scan');
    assert.ok(scanProgress.length >= 1);

    const pullProgress = progressOf('pull');
    assert.equal(Math.max(...pullProgress.map((progress) => progress.total)), 3);

    const pushProgress = progressOf('push');
    assert.equal(Math.max(...pushProgress.map((progress) => progress.total)), 3);

    const last = notifications.at(-1);
    assert.equal(last.syncing, false);
    assert.equal(last.queued, false);
    assert.equal(last.progress, null);
  } finally {
    restoreInterval();
    restoreBackend();
  }
});

test('OPFS backup round-trips nested binary data and excludes sync internals', async () => {
  useMemoryOpfs();
  const binary = new Uint8Array([0, 255, 1, 128, 42]);
  await writePathBytes('files/nested/blob.bin', binary, { internal: true });
  await writePathText('.sync/state.json', '{"mustNotExport":true}', { internal: true });
  const backup = await exportToZip();

  useMemoryOpfs();
  const events = [];
  const unsubscribe = registerOpfsSyncHook((event) => events.push(event));
  try {
    await importFromZip(backup);
  } finally {
    unsubscribe();
  }
  assert.deepEqual([...await readPathBytes('files/nested/blob.bin')], [...binary]);
  assert.equal(await pathMissing('.sync/state.json'), true);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'write');
  assert.deepEqual(events[0].paths, ['files/nested/blob.bin']);
});

test('saving many sessions emits one batched sync mutation', async () => {
  useMemoryOpfs();
  const events = [];
  const unsubscribe = registerOpfsSyncHook((event) => events.push(event));
  const sessions = [
    { id: 'one', title: 'One', messages: [{ role: 'user', content: '1' }] },
    { id: 'two', title: 'Two', messages: [{ role: 'user', content: '2' }] },
  ];
  try {
    await saveSessions(sessions);
    await saveSessions(sessions);
    await saveSessions([
      { ...sessions[0], messages: [...sessions[0].messages, { role: 'assistant', content: 'changed' }] },
      sessions[1],
    ]);
  } finally {
    unsubscribe();
  }
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].paths.sort(), [
    'session.json',
    'sessions/one.json',
    'sessions/two.json',
  ]);
  assert.deepEqual(events[1].paths, ['sessions/one.json']);
});

test('a missing established conditional manifest fails closed instead of re-importing stale data', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  try {
    await writePathText('files/cache.md', 'cached remote content', { internal: true });
    await syncNow(SYNC_CONFIG);
    await deletePath('files/cache.md', { internal: true });
    await backend.delete(manifestKey);
    const staleEntry = await rawManifestEntry('stale.txt', 'stale legacy data');
    backend.objects.set(staleEntry.objectKey, new TextEncoder().encode('stale legacy data'));
    backend.setJson(objectKey(SYNC_CONFIG, LEGACY_MANIFEST_FILE), {
      version: 2,
      updatedAt: '2025-01-01T00:00:00.000Z',
      files: { 'stale.txt': staleEntry },
    });

    // Simulate lost browser storage/a different browser. The append-only
    // committed authority marker must still prevent stale legacy resurrection.
    useMemoryOpfs();

    backend.resetRequests();
    await assert.rejects(
      pullSync(SYNC_CONFIG),
      /authoritative conditional manifest is missing/i
    );
    assert.equal(await pathMissing('files/cache.md'), true);
    assert.equal(await pathMissing('stale.txt'), true);
    assert.equal(backend.count('getBytes'), 0);
  } finally {
    restoreBackend();
  }
});

test('missing established causal shards fail closed instead of reviving a legacy manifest', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  try {
    await writePathText('seed.txt', 'establish authority', { internal: true });
    await syncNow(OSS_SYNC_CONFIG);
    const staleEntry = await rawManifestEntry('stale.txt', 'stale legacy data');
    backend.objects.set(staleEntry.objectKey, new TextEncoder().encode('stale legacy data'));
    backend.setJson(objectKey(OSS_SYNC_CONFIG, LEGACY_MANIFEST_FILE), {
      version: 2,
      updatedAt: '2025-01-01T00:00:00.000Z',
      files: { 'stale.txt': staleEntry },
    });
    for (const key of [...backend.objects.keys()]) {
      if (key.startsWith(shardPrefix)) {
        backend.objects.delete(key);
        backend.etags.delete(key);
      }
    }

    useMemoryOpfs();

    await assert.rejects(
      pullSync(OSS_SYNC_CONFIG),
      /authoritative sharded manifests are missing/i
    );
    assert.equal(await pathMissing('stale.txt'), true);
  } finally {
    restoreBackend();
  }
});

test('an authority creator detects a simultaneous opposite-mode publication', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  try {
    const shardKey = `${objectKey(SYNC_CONFIG, 'manifests')}/racing-device.json`;
    backend.beforeManifestPut = async ({ backend: store }) => {
      store.setJson(shardKey, causalManifest('racing-device', 1, {}, {}));
    };

    await assert.rejects(
      syncNow(SYNC_CONFIG),
      /already uses sharded manifests/i
    );
    assert.equal(
      JSON.parse(await readPathText('.sync/state.json')).pendingModeConfirmation,
      false
    );
    assert.equal(backend.objects.has(objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE)), true);
    assert.equal(
      backend.objects.has(objectKey(SYNC_CONFIG, 'authority/conditional.json')),
      true
    );
    assert.equal(
      backend.objects.has(objectKey(SYNC_CONFIG, 'authority/sharded.json')),
      true
    );

    useMemoryOpfs();
    await assert.rejects(pullSync(SYNC_CONFIG), /conflicting.*authorit/i);
    useMemoryOpfs();
    await assert.rejects(pullSync({ ...SYNC_CONFIG, manifestMode: 'sharded' }), /conflicting.*authorit/i);
  } finally {
    restoreBackend();
  }
});

test('a shared manifest fails closed when its ETag is not exposed', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  try {
    await writePathText('files/safe.md', 'first', { internal: true });
    await syncNow(SYNC_CONFIG);
    const committed = backend.json(manifestKey);

    await writePathText('files/safe.md', 'second', { internal: true });
    backend.exposeEtags = false;
    // Force a 200 response instead of a cached 304 so the missing exposed ETag
    // cannot be masked by the previously cached validator.
    backend.setJson(manifestKey, committed);
    backend.resetRequests();
    await assert.rejects(syncNow(SYNC_CONFIG), /ETag is not exposed/i);
    assert.deepEqual(backend.json(manifestKey), committed);
    assert.equal(backend.countPayloadPuts(), 0);
  } finally {
    restoreBackend();
  }
});

test('connection testing rejects a backend that ignores conditional writes', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const originalPutBytes = backend.putBytes.bind(backend);
  backend.putBytes = (key, body, contentType) => originalPutBytes(
    key,
    body,
    contentType,
    {}
  );
  const restoreBackend = installBackend(backend);
  try {
    await assert.rejects(
      testSyncConnection(SYNC_CONFIG),
      /ignored the conditional create header/i
    );
    assert.equal([...backend.objects.keys()].some((key) => key.includes('/.probe/')), false);
  } finally {
    restoreBackend();
  }
});

test('bucket/CNAME endpoint mode does not require a redundant bucket name', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  try {
    await testSyncConnection({
      ...SYNC_CONFIG,
      providerPreset: 'custom',
      bucket: '',
      endpoint: 'https://sync.example.com',
      bucketEndpoint: true,
    });
  } finally {
    restoreBackend();
  }
});

test('an established conditional destination needs no object-list permission', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  try {
    useMemoryOpfs();
    await writePathText('files/no-list.md', 'available', { internal: true });
    await syncNow(SYNC_CONFIG);
    assert.ok(backend.json(manifestKey));

    backend.list = async () => {
      throw new Error('ListBucket is intentionally denied');
    };
    useMemoryOpfs();
    backend.resetRequests();
    await assert.rejects(
      testSyncConnection(SYNC_CONFIG),
      /ListBucket is intentionally denied/
    );
    backend.resetRequests();
    await pullSync(SYNC_CONFIG);
    assert.equal(await readPathText('files/no-list.md'), 'available');
    assert.equal(backend.count('list'), 0);
  } finally {
    restoreBackend();
  }
});

test('conditional first-use scans past junk keys and rejects existing shard authority', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(SYNC_CONFIG, 'manifests')}/`;
  try {
    backend.objects.set(`${shardPrefix}!folder-marker`, new Uint8Array());
    backend.setJson(`${shardPrefix}real-device.json`, causalManifest(
      'real-device',
      1,
      {},
      {}
    ));
    useMemoryOpfs();
    backend.resetRequests();

    await assert.rejects(syncNow(SYNC_CONFIG), /already uses sharded manifests/i);
    assert.equal(backend.count('list', shardPrefix), 1);
    assert.equal(backend.count('putJson'), 0);
    assert.equal(backend.countPayloadPuts(), 0);
  } finally {
    restoreBackend();
  }
});

test('sharded first-use rejects an existing conditional authority without writing', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const shardedConfig = { ...SYNC_CONFIG, manifestMode: 'sharded' };
  try {
    backend.setJson(manifestKey, { version: 2, integrityVersion: 3, files: {} });
    useMemoryOpfs();
    backend.resetRequests();

    await assert.rejects(syncNow(shardedConfig), /already uses conditional manifests/i);
    assert.equal(backend.count('putJson'), 0);
    assert.equal(backend.countPayloadPuts(), 0);
  } finally {
    restoreBackend();
  }
});

test('browser sharded sync fails closed when cross-tab Web Locks are unavailable', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const previousWindow = globalThis.window;
  const previousLocks = Object.getOwnPropertyDescriptor(globalThis.navigator, 'locks');
  try {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
    Object.defineProperty(globalThis.navigator, 'locks', {
      configurable: true,
      value: undefined,
    });
    await assert.rejects(
      testSyncConnection({ ...SYNC_CONFIG, manifestMode: 'sharded' }),
      /requires the browser Web Locks API/i
    );
    assert.equal(backend.requests.length, 0);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: previousWindow,
    });
    if (previousLocks) Object.defineProperty(globalThis.navigator, 'locks', previousLocks);
    else delete globalThis.navigator.locks;
    restoreBackend();
  }
});

test('conditional migration imports legacy once and ignores later old-client manifest writes', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const legacyKey = objectKey(SYNC_CONFIG, LEGACY_MANIFEST_FILE);
  const currentKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const initialPath = 'files/migrated.md';
  try {
    const initialHash = await sha256Text('safe');
    const initialObjectKey = objectKey(
      SYNC_CONFIG,
      __syncInternals.objectPath(initialPath, initialHash)
    );
    backend.objects.set(initialObjectKey, new TextEncoder().encode('safe'));
    backend.setJson(legacyKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2026-01-01T00:00:00.000Z',
      files: {
        [initialPath]: {
          structured: false,
          deleted: false,
          hash: initialHash,
          hashType: 'content',
          size: 4,
          updatedAt: '2026-01-01T00:00:00.000Z',
          objectKey: initialObjectKey,
        },
      },
    });

    useMemoryOpfs();
    await syncNow(SYNC_CONFIG);
    assert.ok(backend.json(currentKey)?.files[initialPath]);

    const staleHash = await sha256Text('stale');
    const staleObjectKey = objectKey(
      SYNC_CONFIG,
      __syncInternals.objectPath('files/stale.md', staleHash)
    );
    backend.objects.set(staleObjectKey, new TextEncoder().encode('stale'));
    backend.setJson(legacyKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2099-01-01T00:00:00.000Z',
      files: {
        'files/stale.md': {
          structured: false,
          deleted: false,
          hash: staleHash,
          hashType: 'content',
          size: 5,
          updatedAt: '2099-01-01T00:00:00.000Z',
          objectKey: staleObjectKey,
        },
      },
    });

    useMemoryOpfs();
    backend.resetRequests();
    await pullSync(SYNC_CONFIG);
    assert.equal(await readPathText(initialPath), 'safe');
    assert.equal(await pathMissing('files/stale.md'), true);
    assert.equal(backend.count('getJson', legacyKey), 0);
  } finally {
    restoreBackend();
  }
});

test('an unchanged local file accepts an exact remote tombstone instead of resurrecting it', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  try {
    await writePathText('files/deleted.md', 'delete me', { internal: true });
    await syncNow(SYNC_CONFIG);
    const manifest = backend.json(manifestKey);
    manifest.files['files/deleted.md'] = {
      ...manifest.files['files/deleted.md'],
      deleted: true,
      deletedAt: new Date(Date.now() + 1_000).toISOString(),
      updatedAt: new Date(Date.now() + 1_000).toISOString(),
    };
    backend.setJson(manifestKey, manifest);

    backend.resetRequests();
    await syncNow(SYNC_CONFIG);
    assert.equal(await pathMissing('files/deleted.md'), true);
    assert.equal(backend.json(manifestKey).files['files/deleted.md'].deleted, true);
    assert.equal(backend.countPayloadPuts(), 0);
  } finally {
    restoreBackend();
  }
});

test('an unsynced local delete keeps its logical version while pull sees the older live file', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const path = 'files/local-delete.md';
  try {
    await writePathText(path, 'delete locally', { internal: true });
    await syncNow(OSS_SYNC_CONFIG);
    await deletePath(path, { internal: true });
    await __syncInternals.rememberDeletedPaths([path], OSS_SYNC_CONFIG);

    await syncNow(OSS_SYNC_CONFIG);
    const shardKey = [...backend.objects.keys()].find((key) => key.startsWith(shardPrefix));
    const tombstone = backend.json(shardKey).files[path];
    assert.equal(tombstone.deleted, true);
    assert.equal(tombstone.revision, 2);
    assert.equal(tombstone.remoteDeleted, false);
    assert.equal(await pathMissing(path), true);
  } finally {
    restoreBackend();
  }
});

test('config sync carries every credential and setting and stores one structured representation', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  try {
    const configData = {
      theme: 'dark',
      sync: { bucket: 'secret-bucket', accessKeyId: 'ak-secret', secretAccessKey: 'sk-secret' },
      agentTokens: { sandbox: 'agent-secret' },
      agents: [{
        url: 'https://sandbox.test',
        name: 'Shared sandbox',
        status: 'connected',
        needsAuth: false,
      }],
      selectedAgent: 'https://sandbox.test',
      dismissedAgents: ['https://old-sandbox.test'],
      e2b: { apiKey: 'e2b-secret' },
      llm: { profiles: { p1: { id: 'p1', model: 'gpt', apiKey: 'llm-secret' } } },
      search: { providers: { tavily: { apiKey: 'search-secret' } } },
    };
    await writePathText('config.yaml', yaml.dump(configData), { internal: true });
    await syncNow(SYNC_CONFIG);

    const entry = backend.json(manifestKey).files['config.yaml'];
    assert.equal(entry.redacted, false);
    assert.equal(entry.objectKey, undefined);
    assert.ok(entry.yjsKey);
    const remoteData = readStructuredUpdate(backend.objects.get(entry.yjsKey));
    assert.equal(remoteData.theme, 'dark');
    // The full config syncs, including storage credentials, agent hosts,
    // device UI state, and every provider key.
    assert.deepEqual(remoteData.sync, configData.sync);
    assert.deepEqual(remoteData.agentTokens, { sandbox: 'agent-secret' });
    assert.deepEqual(remoteData.agents, configData.agents);
    assert.equal(remoteData.selectedAgent, 'https://sandbox.test');
    assert.deepEqual(remoteData.dismissedAgents, ['https://old-sandbox.test']);
    assert.deepEqual(remoteData.e2b, { apiKey: 'e2b-secret' });
    assert.equal(remoteData.llm.profiles.p1.apiKey, 'llm-secret');
    assert.equal(remoteData.llm.profiles.p1.model, 'gpt');
    assert.equal(remoteData.search.providers.tavily.apiKey, 'search-secret');
    assert.equal(backend.countPayloadPuts(), 1);
    // The local file keeps everything.
    const localText = await readPathText('config.yaml');
    assert.equal(localText.includes('sk-secret'), true);
    assert.equal(localText.includes('llm-secret'), true);
    assert.equal(localText.includes('agent-secret'), true);
  } finally {
    restoreBackend();
  }
});

test('pull imports the complete remote config including sync credentials', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'config.yaml';
  try {
    const configData = {
      theme: 'light',
      sync: {
        bucket: 'remote-bucket',
        accessKeyId: 'remote-ak',
        secretAccessKey: 'remote-sk',
      },
      llm: { profiles: { p1: { id: 'p1', model: 'gpt', apiKey: 'llm-secret' } } },
      e2b: { apiKey: 'e2b-secret' },
    };
    const content = formatStructuredContent(path, configData);
    const update = createStructuredUpdate(configData);
    const payloadHash = await sha256Bytes(update);
    const yjsKey = objectKey(SYNC_CONFIG, __syncInternals.yjsPath(path, payloadHash));
    backend.objects.set(yjsKey, update);
    backend.setJson(manifestKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2026-01-01T00:00:00.000Z',
      files: {
        [path]: {
          structured: true,
          deleted: false,
          hash: await sha256Text(content),
          hashType: 'content',
          size: new TextEncoder().encode(content).byteLength,
          payloadHash,
          payloadSize: update.byteLength,
          yjsKey,
          updatedAt: '2026-01-01T00:00:00.000Z',
          revision: 1,
          revisionBy: 'remote-device',
          redacted: true,
          redactionVersion: 4,
        },
      },
    });

    await pullSync(SYNC_CONFIG);
    const local = yaml.load(await readPathText(path));
    assert.deepEqual(local.sync, configData.sync);
    assert.equal(local.llm.profiles.p1.apiKey, 'llm-secret');
    assert.equal(local.e2b.apiKey, 'e2b-secret');
  } finally {
    restoreBackend();
  }
});

test('sync upgrades a projected v4 config and publishes the omitted local settings', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const path = 'config.yaml';
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  try {
    const host = { url: 'https://sandbox.test', name: 'Sandbox' };
    await writePathText(path, yaml.dump({ theme: 'dark', agents: [host] }), { internal: true });
    await syncNow(SYNC_CONFIG);
    const manifest = backend.json(manifestKey);
    Object.assign(manifest.files[path], { redactionVersion: 4, redacted: true });
    backend.setJson(manifestKey, manifest);

    useMemoryOpfs();
    const settings = { sync: { secretAccessKey: 'local-key' }, selectedAgent: host.url,
      agents: [{ ...host, status: 'connected' }] };
    await writePathText(path, yaml.dump(settings), { internal: true });
    await syncNow(SYNC_CONFIG);
    const upgraded = backend.json(manifestKey).files[path];
    assert.equal(upgraded.redactionVersion, 5);
    assert.deepEqual(readStructuredUpdate(backend.objects.get(upgraded.yjsKey)), { ...settings, theme: 'dark' });
    assert.deepEqual(yaml.load(await readPathText(path)), { ...settings, theme: 'dark' });
  } finally {
    restoreBackend();
  }
});

test('secret cleanup survives a transient failure and access-key rotation', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, LEGACY_MANIFEST_FILE);
  const path = 'config.yaml';
  const legacyKey = objectKey(SYNC_CONFIG, __syncInternals.yjsPath(path));
  const legacyData = {
    theme: 'dark',
    sync: { accessKeyId: 'legacy-ak', secretAccessKey: 'legacy-secret' },
  };
  let failedOnce = false;
  try {
    backend.objects.set(legacyKey, createStructuredUpdate(legacyData));
    backend.setJson(manifestKey, {
      version: 1,
      updatedAt: '2025-01-01T00:00:00.000Z',
      files: {
        [path]: {
          structured: true,
          deleted: false,
          size: new TextEncoder().encode(formatStructuredContent(path, legacyData)).byteLength,
          updatedAt: '2025-01-01T00:00:00.000Z',
          yjsKey: legacyKey,
        },
      },
    });
    const originalDelete = backend.delete.bind(backend);
    backend.delete = async (key, options = {}) => {
      if (key === legacyKey && !failedOnce) {
        failedOnce = true;
        throw new Error('transient delete failure');
      }
      return originalDelete(key, options);
    };

    useMemoryOpfs();
    await syncNow(SYNC_CONFIG);
    assert.equal(backend.objects.has(legacyKey), true);
    const queued = JSON.parse(await readPathText('.sync/state.json')).pendingSensitiveDeletes;
    assert.ok(queued[legacyKey]);

    await syncNow({ ...SYNC_CONFIG, accessKeyId: 'rotated-access-key' });
    assert.equal(backend.objects.has(legacyKey), false);
    assert.deepEqual(
      JSON.parse(await readPathText('.sync/state.json')).pendingSensitiveDeletes,
      {}
    );
  } finally {
    restoreBackend();
  }
});

test('deleting a legacy secret-bearing config journals and removes its payload', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'config.yaml';
  try {
    const secretData = {
      theme: 'legacy',
      sync: { accessKeyId: 'old-ak', secretAccessKey: 'must-not-remain' },
    };
    const content = formatStructuredContent(path, secretData);
    const update = createStructuredUpdate(secretData);
    const payloadHash = await sha256Bytes(update);
    const secretKey = objectKey(SYNC_CONFIG, __syncInternals.yjsPath(path, payloadHash));
    backend.objects.set(secretKey, update);
    backend.setJson(manifestKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2025-01-01T00:00:00.000Z',
      files: {
        [path]: {
          structured: true,
          deleted: false,
          hash: await sha256Text(content),
          hashType: 'content',
          size: new TextEncoder().encode(content).byteLength,
          payloadHash,
          payloadSize: update.byteLength,
          yjsKey: secretKey,
          updatedAt: '2025-01-01T00:00:00.000Z',
          revision: 1,
          revisionBy: 'legacy-device',
        },
      },
    });

    useMemoryOpfs();
    await pullSync(SYNC_CONFIG);
    await deletePath(path, { internal: true });
    await __syncInternals.rememberDeletedPaths([path], SYNC_CONFIG);
    await syncNow(SYNC_CONFIG);

    assert.equal(backend.json(manifestKey).files[path].deleted, true);
    assert.equal(backend.objects.has(secretKey), false);
    assert.deepEqual(
      JSON.parse(await readPathText('.sync/state.json')).pendingSensitiveDeletes,
      {}
    );
  } finally {
    restoreBackend();
  }
});

test('sharded secret cleanup retains payloads that an offline shard can still reference', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const path = 'config.yaml';
  try {
    const secretData = {
      theme: 'legacy',
      sync: { accessKeyId: 'offline-ak', secretAccessKey: 'offline-secret' },
    };
    const content = formatStructuredContent(path, secretData);
    const update = createStructuredUpdate(secretData);
    const payloadHash = await sha256Bytes(update);
    const secretKey = objectKey(OSS_SYNC_CONFIG, __syncInternals.yjsPath(path, payloadHash));
    backend.objects.set(secretKey, update);
    backend.setJson(`${shardPrefix}offline-device.1.json`, causalManifest(
      'offline-device',
      1,
      {},
      {
        [path]: {
          structured: true,
          deleted: false,
          hash: await sha256Text(content),
          hashType: 'content',
          size: new TextEncoder().encode(content).byteLength,
          payloadHash,
          payloadSize: update.byteLength,
          yjsKey: secretKey,
          updatedAt: '2025-01-01T00:00:00.000Z',
          revision: 1,
          revisionBy: 'offline-device',
        },
      }
    ));

    useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    await deletePath(path, { internal: true });
    await __syncInternals.rememberDeletedPaths([path], OSS_SYNC_CONFIG);
    await syncNow(OSS_SYNC_CONFIG);

    const currentShard = [...backend.objects.keys()]
      .filter((key) => key.startsWith(shardPrefix))
      .map((key) => backend.json(key))
      .find((manifest) => manifest?.shardMeta?.clientId !== 'offline-device');
    assert.equal(currentShard.files[path].deleted, true);
    assert.equal(backend.objects.has(secretKey), true);
    assert.ok(
      JSON.parse(await readPathText('.sync/state.json')).pendingSensitiveDeletes[secretKey]
    );
  } finally {
    restoreBackend();
  }
});

test('a content-addressed secret config payload is not retained as a merge base', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'config.yaml';
  const secretData = {
    theme: 'dark',
    sync: { accessKeyId: 'old-ak', secretAccessKey: 'old-secret' },
  };
  try {
    const content = formatStructuredContent(path, secretData);
    const update = createStructuredUpdate(secretData);
    const payloadHash = await sha256Bytes(update);
    const oldKey = objectKey(SYNC_CONFIG, __syncInternals.yjsPath(path, payloadHash));
    backend.objects.set(oldKey, update);
    backend.setJson(manifestKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2025-01-01T00:00:00.000Z',
      files: {
        [path]: {
          structured: true,
          deleted: false,
          hash: await sha256Text(content),
          hashType: 'content',
          size: new TextEncoder().encode(content).byteLength,
          payloadHash,
          payloadSize: update.byteLength,
          yjsKey: oldKey,
          updatedAt: '2025-01-01T00:00:00.000Z',
          revision: 1,
          revisionBy: 'old-device',
        },
      },
    });

    useMemoryOpfs();
    await syncNow(SYNC_CONFIG);
    const sanitized = backend.json(manifestKey).files[path];
    assert.equal(sanitized.baseYjsKey, undefined);
    assert.equal(sanitized.redactionVersion, 5);
    // The full config is byte-identical to the legacy payload here, so the
    // content-addressed key is legitimately reused; nothing secret is left
    // behind as a merge base.
    assert.equal(sanitized.yjsKey, oldKey);
    assert.equal(backend.objects.has(oldKey), true);
    assert.deepEqual(readStructuredUpdate(backend.objects.get(sanitized.yjsKey)).sync, {
      accessKeyId: 'old-ak',
      secretAccessKey: 'old-secret',
    });
  } finally {
    restoreBackend();
  }
});

test('a sanitized config primary drops and deletes its older secret-bearing base', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'config.yaml';
  const storedPayload = async (data) => {
    const content = formatStructuredContent(path, data);
    const update = createStructuredUpdate(data);
    const payloadHash = await sha256Bytes(update);
    const yjsKey = objectKey(SYNC_CONFIG, __syncInternals.yjsPath(path, payloadHash));
    backend.objects.set(yjsKey, update);
    return {
      hash: await sha256Text(content),
      size: new TextEncoder().encode(content).byteLength,
      payloadHash,
      payloadSize: update.byteLength,
      yjsKey,
    };
  };
  try {
    const current = await storedPayload({ theme: 'dark' });
    const secretBase = await storedPayload({
      theme: 'light',
      sync: { secretAccessKey: 'must-be-deleted' },
    });
    backend.setJson(manifestKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2025-01-01T00:00:00.000Z',
      files: {
        [path]: {
          structured: true,
          deleted: false,
          hashType: 'content',
          ...current,
          baseYjsKey: secretBase.yjsKey,
          baseHash: secretBase.hash,
          baseSize: secretBase.size,
          basePayloadHash: secretBase.payloadHash,
          basePayloadSize: secretBase.payloadSize,
          updatedAt: '2025-01-01T00:00:00.000Z',
          revision: 2,
          revisionBy: 'old-device',
        },
      },
    });

    useMemoryOpfs();
    await syncNow(SYNC_CONFIG);
    const sanitized = backend.json(manifestKey).files[path];
    assert.equal(sanitized.yjsKey, current.yjsKey);
    assert.equal(sanitized.baseYjsKey, undefined);
    assert.equal(backend.objects.has(secretBase.yjsKey), false);
  } finally {
    restoreBackend();
  }
});

test('secret scrub survives a manifest CAS retry without persisting an optimistic baseline', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'config.yaml';
  try {
    const secretData = {
      theme: 'remote',
      sync: { accessKeyId: 'remote-ak', secretAccessKey: 'remote-secret' },
    };
    const secretContent = formatStructuredContent(path, secretData);
    const secretUpdate = createStructuredUpdate(secretData);
    const secretPayloadHash = await sha256Bytes(secretUpdate);
    const secretKey = objectKey(
      SYNC_CONFIG,
      __syncInternals.yjsPath(path, secretPayloadHash)
    );
    backend.objects.set(secretKey, secretUpdate);
    backend.setJson(manifestKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2025-01-01T00:00:00.000Z',
      files: {
        [path]: {
          structured: true,
          deleted: false,
          hash: await sha256Text(secretContent),
          hashType: 'content',
          size: new TextEncoder().encode(secretContent).byteLength,
          payloadHash: secretPayloadHash,
          payloadSize: secretUpdate.byteLength,
          yjsKey: secretKey,
          updatedAt: '2025-01-01T00:00:00.000Z',
          revision: 1,
          revisionBy: 'old-device',
        },
      },
    });

    const remoteHash = await sha256Text('concurrent');
    const remoteKey = objectKey(
      SYNC_CONFIG,
      __syncInternals.objectPath('files/concurrent.txt', remoteHash)
    );
    backend.beforeManifestPut = async ({ backend: store }) => {
      store.objects.set(remoteKey, new TextEncoder().encode('concurrent'));
      const advanced = store.json(manifestKey);
      advanced.files['files/concurrent.txt'] = {
        structured: false,
        deleted: false,
        hash: remoteHash,
        hashType: 'content',
        size: 10,
        updatedAt: '2026-01-01T00:00:00.000Z',
        revision: 1,
        revisionBy: 'concurrent-device',
        objectKey: remoteKey,
      };
      store.setJson(manifestKey, advanced);
      throw preconditionError();
    };

    useMemoryOpfs();
    await writePathText(path, yaml.dump({
      theme: 'local',
      localOnly: true,
      sync: { accessKeyId: 'local-ak', secretAccessKey: 'local-secret' },
    }), { internal: true });
    await syncNow(SYNC_CONFIG);

    const localConfig = yaml.load(await readPathText(path));
    assert.deepEqual(localConfig, secretData);
    assert.deepEqual(localConfig.sync, {
      accessKeyId: 'remote-ak',
      secretAccessKey: 'remote-secret',
    });
    assert.equal(await readPathText('files/concurrent.txt'), 'concurrent');
    const sanitized = backend.json(manifestKey).files[path];
    assert.deepEqual(readStructuredUpdate(backend.objects.get(sanitized.yjsKey)).sync, {
      accessKeyId: 'remote-ak',
      secretAccessKey: 'remote-secret',
    });
    // The winning config is already stored at this key. Cleanup must not
    // remove the winner, even when the commit has to be retried.
    assert.equal(backend.count('putBytes', sanitized.yjsKey), 0);
    assert.equal(sanitized.yjsKey, secretKey);
    assert.equal(backend.objects.has(secretKey), true);
    assert.deepEqual(
      JSON.parse(await readPathText('.sync/state.json')).pendingSensitiveDeletes,
      {}
    );

    backend.resetRequests();
    const warm = await syncNow(SYNC_CONFIG);
    assert.equal(warm.pushed.uploaded, 0);
    assert.equal(backend.countPayloadPuts(), 0);
  } finally {
    restoreBackend();
  }
});

test('structured metadata repair reuses an unchanged encoded payload', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  try {
    await writePathText('config.yaml', yaml.dump({ theme: 'dark' }), { internal: true });
    await syncNow(SYNC_CONFIG);
    const manifest = backend.json(manifestKey);
    const originalKey = manifest.files['config.yaml'].yjsKey;
    delete manifest.files['config.yaml'].redactionVersion;
    backend.setJson(manifestKey, manifest);

    backend.resetRequests();
    await syncNow(SYNC_CONFIG);
    const repaired = backend.json(manifestKey).files['config.yaml'];
    assert.equal(repaired.redactionVersion, 5);
    assert.equal(repaired.yjsKey, originalKey);
    assert.equal(backend.countPayloadPuts(), 0);
  } finally {
    restoreBackend();
  }
});

test('large scalar-heavy structured data round-trips with exact encoded metadata', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'files/large-array.json';
  const data = { values: Array(100_000).fill(0) };
  try {
    useMemoryOpfs();
    await writePathText(path, JSON.stringify(data), { internal: true });
    await syncNow(SYNC_CONFIG);

    const entry = backend.json(manifestKey).files[path];
    assert.equal(entry.hashType, 'content');
    assert.match(entry.payloadHash, /^[a-f\d]{64}$/i);
    assert.equal(entry.payloadSize, backend.objects.get(entry.yjsKey).byteLength);
    assert.ok(entry.payloadSize < entry.size / 2);
    assert.equal(entry.yjsKey, objectKey(
      SYNC_CONFIG,
      __syncInternals.yjsPath(path, entry.payloadHash)
    ));

    useMemoryOpfs();
    await pullSync(SYNC_CONFIG);
    const restored = JSON.parse(await readPathText(path));
    assert.equal(restored.values.length, 100_000);
    assert.equal(restored.values[99_999], 0);
    const payloadRead = backend.requests.find((request) => (
      request.operation === 'getBytes' && request.key === entry.yjsKey
    ));
    assert.equal(payloadRead.options.maxBytes, entry.payloadSize);
  } finally {
    restoreBackend();
  }
});

test('pull rejects a missing raw content-addressed payload', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'files/missing.bin';
  try {
    const hash = await sha256Text('missing');
    backend.setJson(manifestKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2026-01-01T00:00:00.000Z',
      files: {
        [path]: {
          structured: false,
          deleted: false,
          hash,
          hashType: 'content',
          size: 7,
          updatedAt: '2026-01-01T00:00:00.000Z',
          objectKey: objectKey(SYNC_CONFIG, __syncInternals.objectPath(path, hash)),
        },
      },
    });

    await assert.rejects(pullSync(SYNC_CONFIG), /payload is missing/i);
    assert.equal(await pathMissing(path), true);
  } finally {
    restoreBackend();
  }
});

test('pull rejects corrupt raw payload bytes before writing them to OPFS', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'corrupt.txt';
  try {
    const entry = await rawManifestEntry(path, 'expected');
    backend.objects.set(entry.objectKey, new TextEncoder().encode('tampered'));
    backend.setJson(manifestKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2026-01-01T00:00:00.000Z',
      files: { [path]: entry },
    });

    await assert.rejects(pullSync(SYNC_CONFIG), /integrity validation/i);
    assert.equal(await pathMissing(path), true);
  } finally {
    restoreBackend();
  }
});

test('pull rejects a raw payload whose declared size is inflated', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'files/wrong-size.txt';
  try {
    const entry = await rawManifestEntry(path, 'exact bytes');
    backend.objects.set(entry.objectKey, new TextEncoder().encode('exact bytes'));
    backend.setJson(manifestKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2026-01-01T00:00:00.000Z',
      files: { [path]: { ...entry, size: entry.size + 10 } },
    });

    await assert.rejects(pullSync(SYNC_CONFIG), /size does not match/i);
    assert.equal(await pathMissing(path), true);
  } finally {
    restoreBackend();
  }
});

test('a legacy raw entry without a declared size restores under the bounded fallback', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, LEGACY_MANIFEST_FILE);
  const path = 'files/legacy-raw.bin';
  const payloadKey = objectKey(SYNC_CONFIG, __syncInternals.objectPath(path));
  try {
    backend.objects.set(payloadKey, new TextEncoder().encode('legacy raw'));
    backend.setJson(manifestKey, {
      version: 1,
      updatedAt: '2025-01-01T00:00:00.000Z',
      files: {
        [path]: {
          structured: false,
          deleted: false,
          updatedAt: '2025-01-01T00:00:00.000Z',
          objectKey: payloadKey,
        },
      },
    });

    useMemoryOpfs();
    await pullSync(SYNC_CONFIG);
    assert.equal(await readPathText(path), 'legacy raw');
    const request = backend.requests.find((item) => (
      item.operation === 'getBytes' && item.key === payloadKey
    ));
    assert.equal(request.options.maxBytes, 512 * 1024 * 1024);
  } finally {
    restoreBackend();
  }
});

test('pull-only structured restore performs no remote writes', async () => {
  const backend = new MemoryBackend();
  let restoreBackend = installBackend(backend);
  try {
    useMemoryOpfs();
    await writePathText('files/data.json', JSON.stringify({ items: [{ id: 'a' }] }), { internal: true });
    await syncNow(SYNC_CONFIG);

    useMemoryOpfs();
    backend.resetRequests();
    const result = await pullSync(SYNC_CONFIG);
    assert.equal(result.downloaded, 1);
    assert.deepEqual(JSON.parse(await readPathText('files/data.json')), { items: [{ id: 'a' }] });
    assert.equal(backend.count('putJson'), 0);
    assert.equal(backend.countPayloadPuts(), 0);
    assert.equal(backend.count('delete'), 0);
  } finally {
    restoreBackend();
  }
});

test('a legacy v1 structured payload without encoded size migrates and reloads', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const legacyManifestKey = objectKey(SYNC_CONFIG, LEGACY_MANIFEST_FILE);
  const currentManifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'files/legacy-v1.json';
  const legacyKey = objectKey(SYNC_CONFIG, __syncInternals.yjsPath(path));
  const data = { migrated: true, values: [1, 2, 3] };
  try {
    backend.objects.set(legacyKey, createStructuredUpdate(data));
    backend.setJson(legacyManifestKey, {
      version: 1,
      updatedAt: '2025-01-01T00:00:00.000Z',
      files: {
        [path]: {
          structured: true,
          deleted: false,
          size: new TextEncoder().encode(formatStructuredContent(path, data)).byteLength,
          updatedAt: '2025-01-01T00:00:00.000Z',
          yjsKey: legacyKey,
        },
      },
    });

    useMemoryOpfs();
    await syncNow(SYNC_CONFIG);
    const migrated = backend.json(currentManifestKey);
    assert.equal(migrated.integrityVersion, 3);
    assert.match(migrated.files[path].payloadHash, /^[a-f\d]{64}$/i);
    assert.notEqual(migrated.files[path].yjsKey, legacyKey);

    useMemoryOpfs();
    await pullSync(SYNC_CONFIG);
    assert.deepEqual(JSON.parse(await readPathText(path)), data);
  } finally {
    restoreBackend();
  }
});

test('pull rejects corrupt encoded structured payloads before materializing JSON', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'session.json';
  try {
    const data = [{ id: 'session-a', title: 'Expected' }];
    const content = formatStructuredContent(path, data);
    const update = createStructuredUpdate(data);
    const payloadHash = await sha256Bytes(update);
    const yjsKey = objectKey(SYNC_CONFIG, __syncInternals.yjsPath(path, payloadHash));
    const corrupt = new Uint8Array(update);
    corrupt[corrupt.byteLength - 1] ^= 0xff;
    backend.objects.set(yjsKey, corrupt);
    backend.setJson(manifestKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2026-01-01T00:00:00.000Z',
      files: {
        [path]: {
          structured: true,
          deleted: false,
          hash: await sha256Text(content),
          hashType: 'content',
          size: new TextEncoder().encode(content).byteLength,
          payloadHash,
          payloadSize: update.byteLength,
          yjsKey,
          updatedAt: '2026-01-01T00:00:00.000Z',
          revision: 1,
          revisionBy: 'remote-device',
        },
      },
    });

    await assert.rejects(pullSync(SYNC_CONFIG), /structured encoded payload failed integrity/i);
    assert.equal(await pathMissing(path), true);
  } finally {
    restoreBackend();
  }
});

test('two legacy structured shard heads consolidate without creating an invalid mixed manifest', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const path = 'files/legacy-heads.json';
  const fromA = { left: 1 };
  const fromB = { right: 2 };
  const keyA = `${objectKey(OSS_SYNC_CONFIG, __syncInternals.yjsPath(path))}.device-a`;
  const keyB = `${objectKey(OSS_SYNC_CONFIG, __syncInternals.yjsPath(path))}.device-b`;
  const legacyEntry = (data, yjsKey) => ({
    structured: true,
    deleted: false,
    size: new TextEncoder().encode(formatStructuredContent(path, data)).byteLength,
    updatedAt: '2025-01-01T00:00:00.000Z',
    yjsKey,
  });
  try {
    backend.objects.set(keyA, createStructuredUpdate(fromA));
    backend.objects.set(keyB, createStructuredUpdate(fromB));
    backend.setJson(`${shardPrefix}legacy-a.json`, {
      version: 1,
      updatedAt: '2025-01-01T00:00:00.000Z',
      files: { [path]: legacyEntry(fromA, keyA) },
    });
    backend.setJson(`${shardPrefix}legacy-b.json`, {
      version: 1,
      updatedAt: '2025-01-01T00:00:00.000Z',
      files: { [path]: legacyEntry(fromB, keyB) },
    });

    useMemoryOpfs();
    await syncNow(OSS_SYNC_CONFIG);
    assert.deepEqual(JSON.parse(await readPathText(path)), fromB);
    const shardKeys = [...backend.objects.keys()].filter((key) => key.startsWith(shardPrefix));
    assert.equal(shardKeys.length, 1);
    assert.equal(backend.json(shardKeys[0]).integrityVersion, 3);

    useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    assert.deepEqual(JSON.parse(await readPathText(path)), fromB);
  } finally {
    restoreBackend();
  }
});

test('pre-causal shards merge with the legacy manifest before the first causal checkpoint', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(OSS_SYNC_CONFIG, 'manifest.json');
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  try {
    const fromLegacy = await rawManifestEntry('legacy-only.md', 'legacy');
    const fromShard = await rawManifestEntry('shard-only.md', 'shard');
    backend.objects.set(fromLegacy.objectKey, new TextEncoder().encode('legacy'));
    backend.objects.set(fromShard.objectKey, new TextEncoder().encode('shard'));
    backend.setJson(manifestKey, {
      version: 2,
      updatedAt: '2026-01-02T00:00:00.000Z',
      files: { 'legacy-only.md': fromLegacy },
    });
    backend.setJson(`${shardPrefix}old-device.json`, {
      version: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      files: { 'shard-only.md': fromShard },
    });

    useMemoryOpfs();
    await syncNow(OSS_SYNC_CONFIG);
    assert.equal(await readPathText('legacy-only.md'), 'legacy');
    assert.equal(await readPathText('shard-only.md'), 'shard');
    const causal = [...backend.objects.keys()]
      .filter((key) => key.startsWith(shardPrefix))
      .map((key) => backend.json(key))
      .find((manifest) => manifest?.shardMeta);
    assert.ok(causal);
    assert.ok(causal.files['legacy-only.md']);
    assert.ok(causal.files['shard-only.md']);
  } finally {
    restoreBackend();
  }
});

test('manifest CAS conflict reloads and preserves disjoint remote and local additions', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  try {
    const remoteHash = await sha256Text('remote');
    const remoteKey = objectKey(
      SYNC_CONFIG,
      __syncInternals.objectPath('remote.txt', remoteHash)
    );
    backend.beforeManifestPut = async ({ backend: store }) => {
      store.objects.set(remoteKey, new TextEncoder().encode('remote'));
      store.setJson(manifestKey, {
        version: 2,
        updatedAt: new Date().toISOString(),
        files: {
          'remote.txt': {
            structured: false,
            deleted: false,
            hash: remoteHash,
            hashType: 'content',
            size: 6,
            updatedAt: new Date().toISOString(),
            objectKey: remoteKey,
          },
        },
      });
      throw preconditionError();
    };
    await writePathText('local.txt', 'local', { internal: true });

    await syncNow(SYNC_CONFIG);
    const finalPaths = Object.keys(backend.json(manifestKey).files).sort();
    assert.deepEqual(finalPaths, ['local.txt', 'remote.txt']);
    assert.equal(await readPathText('remote.txt'), 'remote');
    assert.ok(backend.count('putJson', manifestKey) >= 2);
    assert.equal(backend.countPayloadPuts(), 1);
  } finally {
    restoreBackend();
  }
});

test('a failed or retried push rebases pending phone edits on the completed pull before saves resume', async (t) => {
  for (const fault of ['offline', 'conflict']) await t.test(fault, async () => {
    const backend = new MemoryBackend();
    const restore = installBackend(backend);
    const original = { id: 'chat', title: 'old', messages: [{ id: 'm1', content: 'initial' }] };
    const continuation = [...original.messages, { id: 'm2', content: 'next question' }, { id: 'm3', content: 'answer' }];
    const coordinator = createSessionSaveCoordinator({ save: saveSessions, snapshot: immutableSessionData });
    try {
      const desktop = useMemoryOpfs();
      await saveSessions([original]);
      await syncNow(SYNC_CONFIG);
      const phone = useMemoryOpfs();
      await pullSync(SYNC_CONFIG);
      const baseline = immutableSessionData([original]);
      const current = immutableSessionData([{ ...original, title: 'phone rename' }]);
      useMemoryOpfs(desktop);
      await saveSessions([{ ...original, messages: continuation }]);
      await syncNow(SYNC_CONFIG);
      useMemoryOpfs(phone);
      await writePathText('files/phone.txt', 'force a commit');
      const release = await coordinator.beginBarrier();
      let refreshed = 0;
      backend.beforeManifestPut = () => {
        coordinator.schedule(current, baseline);
        throw fault === 'conflict' ? preconditionError() : new Error('offline');
      };
      try {
        const sync = syncNow(SYNC_CONFIG, { onStorageRestored: async () => {
          assert.equal(coordinator.isSuspended(), true);
          const saved = immutableSessionData([{ ...original, messages: await loadSessionMessages('chat') }]);
          const { sessions } = reconcileStoredSessions(saved, current, baseline);
          coordinator.cancelScheduled();
          coordinator.schedule(sessions, saved);
          refreshed++;
        } });
        if (fault === 'offline') await assert.rejects(sync, /offline/);
        else assert.equal(syncResultChangedLocal(await sync), true);
      } finally { release(); }
      await coordinator.flush();
      await syncNow(SYNC_CONFIG);
      useMemoryOpfs();
      await pullSync(SYNC_CONFIG);
      assert.deepEqual(await loadSessionMessages('chat'), continuation);
      assert.equal((await loadSessionMetadata())[0].title, 'phone rename');
      assert.equal(refreshed, 1);
    } finally {
      coordinator.cancelScheduled();
      restore();
    }
  });
});

test('a failed refresh is retried on an unchanged pull and skipped after success', async () => {
  const restore = installBackend(new MemoryBackend());
  try {
    useMemoryOpfs();
    await saveSessions([{ id: 'chat', messages: [{ id: 'm1' }] }]);
    await syncNow(SYNC_CONFIG);
    useMemoryOpfs();
    let calls = 0;
    const onStorageRestored = async () => {
      if (++calls === 1) throw new Error('temporary read failure');
    };
    await assert.rejects(pullSync(SYNC_CONFIG, { onStorageRestored }), /temporary read failure/);
    await pullSync(SYNC_CONFIG, { onStorageRestored });
    await pullSync(SYNC_CONFIG, { onStorageRestored });
    assert.equal(calls, 2);
  } finally { restore(); }
});

test('a CAS retry never republishes the raw snapshot downloaded before the conflict', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'shared.txt';
  try {
    const oldEntry = await rawManifestEntry(path, 'old remote');
    backend.objects.set(oldEntry.objectKey, new TextEncoder().encode('old remote'));
    backend.setJson(manifestKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2026-01-01T00:00:00.000Z',
      files: { [path]: oldEntry },
    });
    await writePathText('local.txt', 'local addition', { internal: true });

    const competingEntry = {
      ...await rawManifestEntry(path, 'competing remote', '2026-01-02T00:00:00.000Z'),
      revision: 2,
      revisionBy: 'competing-device',
    };
    backend.beforeManifestPut = async ({ backend: store }) => {
      store.objects.set(
        competingEntry.objectKey,
        new TextEncoder().encode('competing remote')
      );
      store.setJson(manifestKey, {
        version: 2,
        integrityVersion: 3,
        updatedAt: '2026-01-02T00:00:00.000Z',
        files: { [path]: competingEntry },
      });
      throw preconditionError();
    };

    await syncNow(SYNC_CONFIG);

    assert.equal(await readPathText(path), 'competing remote');
    assert.equal(backend.json(manifestKey).files[path].hash, competingEntry.hash);
    assert.ok(backend.json(manifestKey).files['local.txt']);
  } finally {
    restoreBackend();
  }
});

test('a completed download never becomes a phone edit when a sibling transfer fails', async () => {
  const store = new MemoryBackend();
  const restore = installBackend(store);
  const sync = { ...SYNC_CONFIG, maxConcurrentRequests: 1 };
  const key = objectKey(sync, CURRENT_MANIFEST_FILE);
  const path = 'files/a.txt';
  const sibling = 'files/b.txt';
  const remote = async (value, date) => {
    const entry = await rawManifestEntry(path, value, new Date(date).toISOString());
    store.objects.set(entry.objectKey, new TextEncoder().encode(value));
    const other = await rawManifestEntry(sibling, 'b');
    store.setJson(key, { version: 2, files: { [path]: entry, [sibling]: other } });
    return other.objectKey;
  };
  try {
    useMemoryOpfs();
    const other = await remote('first', 100);
    let refreshed = 0;
    await assert.rejects(pullSync(sync, { onStorageRestored: async () => { refreshed++; } }), /missing/);
    assert.equal(refreshed, 1);
    assert.equal(await readPathText(path), 'first');
    await remote('second', 200);
    store.objects.set(other, new TextEncoder().encode('b'));
    await syncNow(sync);
    assert.equal(await readPathText(path), 'second');
    assert.equal(store.json(key).files[path].hash, await sha256Text('second'));
  } finally { restore(); }
});

test('a manifest retry compares the original JSON edit time before formatting', async () => {
  const store = new MemoryBackend();
  const restore = installBackend(store);
  const key = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'files/settings.json';
  try {
    const first = useMemoryOpfs();
    await writePathText(path, '{"base":1}');
    await syncNow(SYNC_CONFIG);
    const second = useMemoryOpfs();
    await pullSync(SYNC_CONFIG);
    await writePathText(path, '{"older":1}');
    useMemoryOpfs(first);
    const before = store.json(key);
    await writePathText(path, '{"latest":2}');
    await syncNow(SYNC_CONFIG);
    const after = store.json(key);
    store.setJson(key, before);
    store.beforeManifestPut = () => {
      store.setJson(key, after);
      throw preconditionError();
    };
    useMemoryOpfs(second);
    await syncNow(SYNC_CONFIG);
    assert.deepEqual(JSON.parse(await readPathText(path)), { latest: 2 });
    assert.equal(store.json(key).files[path].updatedAt, after.files[path].updatedAt);
  } finally { restore(); }
});

test('push resolves the session list together with changed bodies without pulling unrelated files', async (t) => {
  for (const sync of [SYNC_CONFIG, OSS_SYNC_CONFIG]) await t.test(sync.providerPreset, async () => {
    const restore = installBackend(new MemoryBackend());
    const chat = (id, sequence) => ({ id, updatedAtMs: sequence, remoteRun: { id, replyId: 'r', sequence },
      messages: [{ id: 'r', content: `${id} ${sequence}`, remoteEventSequence: sequence }] });
    try {
      const desktop = useMemoryOpfs();
      const before = [chat('a', 1), chat('b', 1)];
      await saveSessions(before);
      await syncNow(sync);
      const phone = useMemoryOpfs();
      await pullSync(sync);
      useMemoryOpfs(desktop);
      await saveSessions([chat('a', 2), before[1], chat('new', 1)]);
      await writePathText('files/desktop-only.txt', 'new');
      await syncNow(sync);
      useMemoryOpfs(phone);
      await saveSessions([before[0], chat('b', 3)]);
      await pushSync(sync);
      const check = async () => {
        const sessions = await loadSessionMetadata();
        assert.equal(sessions.length, 3);
        for (const { id, remoteRun } of sessions) assert.deepEqual(await loadSessionMessages(id), chat(id, remoteRun.sequence).messages);
      };
      await check();
      assert.ok(await pathMissing('files/desktop-only.txt'));
      useMemoryOpfs();
      await pullSync(sync);
      await check();
    } finally { restore(); }
  });
});

test('a prior deletion cannot make an unchanged push republish an obsolete session list', async () => {
  const restore = installBackend(new MemoryBackend());
  try {
    const desktop = useMemoryOpfs();
    const first = { id: 'first', messages: [{ id: '1' }] };
    const second = { id: 'new', messages: [{ id: '2' }] };
    await saveSessions([first, { id: 'removed', messages: [] }]);
    await syncNow(SYNC_CONFIG);
    await deleteSession([first], 'removed');
    await __syncInternals.rememberDeletedPaths(['sessions/removed.json'], SYNC_CONFIG);
    await syncNow(SYNC_CONFIG);
    const phone = useMemoryOpfs();
    await pullSync(SYNC_CONFIG);
    useMemoryOpfs(desktop);
    await saveSessions([first, second]);
    await syncNow(SYNC_CONFIG);
    useMemoryOpfs(phone);
    await pushSync(SYNC_CONFIG);
    useMemoryOpfs();
    await pullSync(SYNC_CONFIG);
    assert.deepEqual((await loadSessionMetadata()).map(({ id }) => id).sort(), ['first', 'new']);
  } finally { restore(); }
});

test('the persisted reply cursor settles a race where the run status arrived before the animation frame', async () => {
  const restore = installBackend(new MemoryBackend());
  const chat = (seq) => ({ id: 'chat', updatedAtMs: 100,
    remoteRun: { id: 'run', sequence: 23, replyId: 'r', status: 'running' },
    messages: [{ id: 'r', content: `step ${seq}`, remoteEventSequence: seq }] });
  try {
    const phone = useMemoryOpfs();
    await saveSessions([chat(20)]);
    await syncNow(SYNC_CONFIG);
    const desktop = useMemoryOpfs();
    await pullSync(SYNC_CONFIG);
    await saveSessions([chat(23)]);
    await syncNow(SYNC_CONFIG);
    useMemoryOpfs(phone);
    await saveSessions([chat(21)]);
    await syncNow(SYNC_CONFIG);
    assert.deepEqual(await loadSessionMessages('chat'), chat(23).messages);
    useMemoryOpfs(desktop);
    await pullSync(SYNC_CONFIG);
    assert.deepEqual(await loadSessionMessages('chat'), chat(23).messages);
  } finally { restore(); }
});

test('a newer deletion wins over an older offline edit, and a later edit wins over a deletion', async (t) => {
  for (const sync of [SYNC_CONFIG, OSS_SYNC_CONFIG]) await t.test(sync.providerPreset, async () => {
    const restore = installBackend(new MemoryBackend());
    const path = 'files/report.txt';
    const chat = (content) => [{ id: 'chat', title: content, messages: [{ id: 'a', content }] }];
    const save = async (content) => {
      await writePathText(path, content);
      await saveSessions(chat(content));
    };
    const remove = async () => {
      await deletePath(path, { internal: true });
      await deleteSession([], 'chat');
      await __syncInternals.rememberDeletedPaths([path, 'sessions/chat.json'], sync);
    };
    const start = MemoryFileHandle.nextTimestamp;
    try {
      const desktop = useMemoryOpfs();
      await save('base');
      await syncNow(sync);
      const phone = useMemoryOpfs();
      await pullSync(sync);
      await save('stale');
      useMemoryOpfs(desktop);
      await remove();
      await syncNow(sync);
      useMemoryOpfs(phone);
      await syncNow(sync);
      assert.ok(await pathMissing(path));
      assert.deepEqual(await loadSessionMetadata(), []);
      await save('recreated');
      await syncNow(sync);
      useMemoryOpfs(desktop);
      await pullSync(sync);
      await remove();
      await syncNow(sync);
      useMemoryOpfs(phone);
      MemoryFileHandle.nextTimestamp = Date.now() + 5000;
      await save('latest');
      await syncNow(sync);
      useMemoryOpfs();
      await pullSync(sync);
      assert.equal(await readPathText(path), 'latest');
      assert.equal((await loadSessionMetadata())[0]?.title, 'latest');
      assert.deepEqual(await loadSessionMessages('chat'), chat('latest')[0].messages);
    } finally { MemoryFileHandle.nextTimestamp = start; restore(); }
  });
});

test('file conflicts keep complete versions by edit time even when the older device syncs last', async (t) => {
  for (const sync of [SYNC_CONFIG, OSS_SYNC_CONFIG]) {
    for (const action of [syncNow, pushSync, pullSync]) await t.test(`${sync.providerPreset} ${action.name}`, async () => {
      const store = new MemoryBackend();
      const restore = installBackend(store);
      const write = async (key, side) => {
        await writePathText(`files/${key}.json`, JSON.stringify({ [side]: [side, 1] }));
        await writePathText(`files/${key}.yaml`, `${side}: ${side}\n`);
        await writePathText(`files/${key}.md`, `# ${side}\n${side}`);
        await writePathBytes(`files/${key}.bin`, new Uint8Array([0, side.charCodeAt(0), 255]));
      };
      const check = async () => {
        for (const key of ['phone', 'desktop']) {
          assert.deepEqual(JSON.parse(await readPathText(`files/${key}.json`)), { [key]: [key, 1] });
          assert.deepEqual(yaml.load(await readPathText(`files/${key}.yaml`)), { [key]: key });
          assert.equal(await readPathText(`files/${key}.md`), `# ${key}\n${key}`);
          assert.deepEqual([...await readPathBytes(`files/${key}.bin`)], [0, key.charCodeAt(0), 255]);
        }
        assert.equal((await loadFiles('files/Sync Conflicts')).length, 0);
      };
      try {
        const phone = useMemoryOpfs();
        await write('phone', 'base');
        await write('desktop', 'base');
        await syncNow(sync);
        const desktop = useMemoryOpfs();
        await pullSync(sync);
        await write('phone', 'desktop');
        useMemoryOpfs(phone);
        await write('desktop', 'phone');
        await write('phone', 'phone');
        useMemoryOpfs(desktop);
        await write('desktop', 'desktop');
        await syncNow(sync);
        useMemoryOpfs(phone);
        store.resetRequests();
        await action(sync);
        await check();
        if (action === pullSync) {
          assert.equal(store.count('putJson') + store.count('putBytes'), 0);
          await syncNow(sync);
        }
        useMemoryOpfs();
        await pullSync(sync);
        await check();
        store.resetRequests();
        await syncNow(sync);
        assert.equal(store.countPayloadPuts(), 0);
      } finally { restore(); }
    });
  }
});

test('each session independently keeps its newer metadata, messages and archive chunks', async (t) => {
  for (const sync of [SYNC_CONFIG, OSS_SYNC_CONFIG]) await t.test(sync.providerPreset, async () => {
    const restore = installBackend(new MemoryBackend());
    const chat = (id, updatedAtMs, title, prefix = 'base') => ({
      id, updatedAtMs, title,
      messages: [...Array.from({ length: 201 }, (_, i) => ({ id: `${id}-${i}`, content: `${prefix} ${i}` })),
        { id: `${id}-${title}`, content: title }],
    });
    const expected = [chat('left', 400, 'desktop'), chat('right', 300, 'phone'),
      chat('only-phone', 240, 'phone'), chat('only-desktop', 230, 'desktop')];
    const check = async () => {
      const index = await loadSessionMetadata();
      assert.equal(index.length, expected.length);
      for (const { id, title, updatedAtMs, messages } of expected) {
        assert.deepEqual(index.find((s) => s.id === id), { id, title, updatedAtMs });
        assert.deepEqual(await loadSessionMessages(id), messages);
      }
    };
    try {
      const phone = useMemoryOpfs();
      await saveSessions([chat('left', 100, 'base'), chat('right', 100, 'base')]);
      await syncNow(sync);
      const desktop = useMemoryOpfs();
      await pullSync(sync);
      await saveSessions([expected[0], chat('right', 200, 'old-desktop', 'losing'), expected[3]]);
      await syncNow(sync);
      useMemoryOpfs(phone);
      await saveSessions([chat('left', 150, 'old-phone', 'losing'), expected[1], expected[2]]);
      await syncNow(sync);
      await check();
      useMemoryOpfs(desktop);
      await syncNow(sync);
      await check();
      useMemoryOpfs();
      await pullSync(sync);
      await check();
    } finally { restore(); }
  });
});

test('concurrent OSS snapshots keep each conversation with its own winning body and sealed history', async () => {
  const store = new MemoryBackend();
  const restore = installBackend(store);
  const prefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const chat = (title, updatedAtMs, sequence) => ({
    id: 'same', updatedAtMs, title,
    remoteRun: { id: 'run', replyId: 'r', sequence, status: 'running' },
    messages: [...Array.from({ length: 207 }, (_, i) => ({ id: `m${i}`, content: `${title} ${i}` })),
      { id: 'r', role: 'assistant', content: title, remoteEventSequence: sequence }],
  });
  const latest = chat('complete', 100, 53);
  const unchangedIndex = { id: 'other', title: 'Other', messages: [{ id: 'm', content: 'old' }] };
  const bodyEdit = { ...unchangedIndex, messages: [{ id: 'm', content: 'newer' }] };
  try {
    const first = useMemoryOpfs();
    await saveSessions([chat('base', 50, 20), unchangedIndex]);
    await syncNow(OSS_SYNC_CONFIG);
    const commonKey = [...store.objects.keys()].find((key) => key.startsWith(prefix));
    const commonHead = store.json(commonKey);
    const second = useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    useMemoryOpfs(first);
    await saveSessions([latest, bodyEdit, { id: 'first', messages: [] }]);
    await syncNow(OSS_SYNC_CONFIG);
    const firstKey = [...store.objects.keys()].find((key) => key.startsWith(prefix) && key !== commonKey);
    const firstHead = store.json(firstKey);
    // Hide the other writer's shard so the second upload is truly concurrent.
    store.objects.delete(firstKey);
    store.setJson(commonKey, commonHead);
    useMemoryOpfs(second);
    await saveSessions([chat('stale', 200, 41), unchangedIndex, { id: 'second', messages: [] }]);
    await syncNow(OSS_SYNC_CONFIG);
    store.setJson(firstKey, firstHead);
    useMemoryOpfs();
    await syncNow(OSS_SYNC_CONFIG);
    const index = await loadSessionMetadata();
    assert.equal(index.length, 4);
    assert.deepEqual(await loadSessionMessages('other'), bodyEdit.messages);
    assert.equal(index.find((row) => row.id === 'same').title, 'complete');
    const messages = await loadSessionMessages('same');
    assert.equal(messages.at(-1).content, 'complete');
    assert.deepEqual(messages, latest.messages);
    useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    assert.deepEqual(await loadSessionMessages('same'), latest.messages);
  } finally { restore(); }
});

test('concurrent raw edits use the newer remote file without creating a backup', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'files/concurrent.txt';
  try {
    await writePathText(path, 'base', { internal: true });
    await syncNow(SYNC_CONFIG);

    await writePathText(path, 'local edit', { internal: true });
    const remoteEntry = {
      ...await rawManifestEntry(path, 'remote edit', '2026-01-02T00:00:00.000Z'),
      revision: 2,
      revisionBy: 'remote-device',
    };
    backend.objects.set(remoteEntry.objectKey, new TextEncoder().encode('remote edit'));
    const advanced = backend.json(manifestKey);
    advanced.files[path] = remoteEntry;
    backend.setJson(manifestKey, advanced);

    const result = await syncNow(SYNC_CONFIG);
    assert.equal(result.pulled.conflicts, 0);
    assert.equal(await readPathText(path), 'remote edit');
    assert.equal(backend.json(manifestKey).files[path].hash, remoteEntry.hash);
    assert.equal(Object.keys(backend.json(manifestKey).files).length, 1);
    assert.equal((await loadFiles('files/Sync Conflicts')).length, 0);
  } finally {
    restoreBackend();
  }
});

test('replacing a synced file with a directory converges without an invalid manifest', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const parentPath = 'files/shape';
  const childPath = 'files/shape/child.txt';
  try {
    await writePathText(parentPath, 'old file', { internal: true });
    await syncNow(SYNC_CONFIG);

    await deletePath(parentPath, { internal: true });
    await writePathText(childPath, 'new child', { internal: true });
    // Push directly to exercise recovery even when mutation hooks were not
    // running to record the intermediate delete/restore sequence.
    await pushSync(SYNC_CONFIG);

    const committedPaths = Object.keys(backend.json(manifestKey).files);
    assert.deepEqual(committedPaths, [childPath]);

    useMemoryOpfs();
    await pullSync(SYNC_CONFIG);
    assert.equal(await readPathText(childPath), 'new child');
    assert.equal(await pathMissing(parentPath), true);
  } finally {
    restoreBackend();
  }
});

test('namespace reconciliation never recursively deletes a child created during cleanup', async () => {
  const origin = useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const rootPath = 'files/racy-tree';
  const oldChildPath = `${rootPath}/old.txt`;
  const newChildPath = `${rootPath}/created-during-pull.txt`;
  try {
    await writePathText(oldChildPath, 'synced old child', { internal: true });
    await syncNow(SYNC_CONFIG);

    const remoteEntry = {
      ...await rawManifestEntry(rootPath, 'remote replacement'),
      revision: 2,
      revisionBy: 'remote-device',
    };
    backend.objects.set(remoteEntry.objectKey, new TextEncoder().encode('remote replacement'));
    backend.setJson(manifestKey, {
      version: 2,
      integrityVersion: 3,
      updatedAt: '2026-01-02T00:00:00.000Z',
      files: { [rootPath]: remoteEntry },
    });

    const appRoot = await origin.getDirectoryHandle('cherry-agent');
    const filesDirectory = await appRoot.getDirectoryHandle('files');
    const removeEntry = filesDirectory.removeEntry.bind(filesDirectory);
    let injected = false;
    filesDirectory.removeEntry = async (name, options = {}) => {
      if (name === 'racy-tree' && !options.recursive && !injected) {
        injected = true;
        await writePathText(newChildPath, 'new unsynced child', { internal: true });
      }
      return removeEntry(name, options);
    };

    await assert.rejects(pullSync(SYNC_CONFIG), /local path changed.*namespace conflict/i);
    assert.equal(injected, true);
    assert.equal(await readPathText(newChildPath), 'new unsynced child');
    assert.equal(await pathMissing(rootPath), true);
  } finally {
    restoreBackend();
  }
});

test('direct push never recursively deletes a file replaced by a populated directory', async () => {
  const origin = useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const rootPath = 'files/direct-push-race';
  const childPath = `${rootPath}/created-during-push.txt`;
  try {
    await writePathText(rootPath, 'synced file', { internal: true });
    await syncNow(SYNC_CONFIG);
    const remote = backend.json(manifestKey);
    remote.files[rootPath] = {
      ...remote.files[rootPath],
      deleted: true,
      deletedAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      revision: 2,
      revisionBy: 'remote-device',
    };
    backend.setJson(manifestKey, remote);

    const appRoot = await origin.getDirectoryHandle('cherry-agent');
    const filesDirectory = await appRoot.getDirectoryHandle('files');
    const removeEntry = filesDirectory.removeEntry.bind(filesDirectory);
    let injected = false;
    filesDirectory.removeEntry = async (name, options = {}) => {
      if (name === 'direct-push-race' && !options.recursive && !injected) {
        injected = true;
        await removeEntry(name, { recursive: true });
        await writePathText(childPath, 'unsynced child', { internal: true });
      }
      return removeEntry(name, options);
    };

    await assert.rejects(pushSync(SYNC_CONFIG), /local path changed.*remote sync deletion/i);
    assert.equal(injected, true);
    assert.equal(await readPathText(childPath), 'unsynced child');
    assert.equal(backend.json(manifestKey).files[rootPath].deleted, true);
    assert.equal(JSON.parse(await readPathText('.sync/state.json')).files[rootPath].deleted, false);
  } finally {
    restoreBackend();
  }
});

test('an unchanged replica takes the latest complete JSON including array deletions', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  try {
    const firstDevice = useMemoryOpfs();
    await writePathText('files/items.json', JSON.stringify({ items: [{ id: 'a' }, { id: 'b' }] }), { internal: true });
    await syncNow(SYNC_CONFIG);

    const secondDevice = useMemoryOpfs();
    await pullSync(SYNC_CONFIG);

    useMemoryOpfs(firstDevice);
    await writePathText('files/items.json', JSON.stringify({ items: [{ id: 'a' }] }), { internal: true });
    await syncNow(SYNC_CONFIG);

    useMemoryOpfs(secondDevice);
    await syncNow(SYNC_CONFIG);
    assert.deepEqual(JSON.parse(await readPathText('files/items.json')), { items: [{ id: 'a' }] });
  } finally {
    restoreBackend();
    await deletePath('.sync', { internal: true });
  }
});

test('competing appends across an archive boundary keep only the newer history', async (t) => {
  const path = 'sessions/boundary.json';
  const prefix = Array.from({ length: 198 }, (_, i) => ({ id: `base-${i}`, role: 'user', content: `${i}` }));
  const bareAppend = { id: 'bare', role: 'user', content: 'bare append' };
  const archived = [...prefix, { id: 'used-archive', role: 'user', content: 'archive append' },
    { id: 'used-archive-reply', role: 'assistant', content: 'archive reply' }];
  const save = (messages) => saveSessions([{ id: 'boundary', title: 'Boundary', messages }]);

  for (const [name, finish, remoteArchives, bare] of [
    ['sync now with a remote archive', syncNow, true, [...prefix, bareAppend]],
    ['direct push with a newer local archive', pushSync, false,
      [{ ...prefix[0], content: 'edited on the bare device' }, ...prefix.slice(1), bareAppend]],
  ]) {
    await t.test(name, async () => {
      const store = new MemoryBackend();
      const restoreBackend = installBackend(store);
      try {
        const first = useMemoryOpfs();
        await save(prefix);
        await syncNow(SYNC_CONFIG);
        const second = useMemoryOpfs();
        await pullSync(SYNC_CONFIG);

        useMemoryOpfs(first);
        await save(remoteArchives ? archived : bare);
        assert.equal(Array.isArray(JSON.parse(await readPathText(path))), !remoteArchives);
        await syncNow(SYNC_CONFIG);

        useMemoryOpfs(second);
        await save(remoteArchives ? bare : archived);
        assert.equal(Array.isArray(JSON.parse(await readPathText(path))), remoteArchives);
        await finish(SYNC_CONFIG);
        const expected = remoteArchives ? bare : archived;
        assert.deepEqual(await loadSessionMessages('boundary'), expected);

        useMemoryOpfs();
        await pullSync(SYNC_CONFIG);
        assert.deepEqual(await loadSessionMessages('boundary'), expected);
      } finally {
        restoreBackend();
      }
    });
  }
});

test('a mixed archive conflict needs no common prefix to select a newer local body', async () => {
  const store = new MemoryBackend();
  const restoreBackend = installBackend(store);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  const path = 'sessions/boundary.json';
  const prefix = Array.from({ length: 198 }, (_, i) => ({ id: `base-${i}`, role: 'user', content: `${i}` }));
  const save = (messages) => saveSessions([{ id: 'boundary', messages }]);
  try {
    const first = useMemoryOpfs();
    await save(prefix);
    await syncNow(SYNC_CONFIG);
    const second = useMemoryOpfs();
    await pullSync(SYNC_CONFIG);

    useMemoryOpfs(first);
    await save([{ ...prefix[0], content: 'changed before archiving' }, ...prefix.slice(1),
      { id: 'remote-a', content: 'a' }, { id: 'remote-b', content: 'b' }]);
    await pushSync(SYNC_CONFIG);
    const remoteBody = store.json(manifestKey).files[path];

    useMemoryOpfs(second);
    const local = [...prefix, { id: 'local', content: 'local append' }];
    await save(local);
    await syncNow(SYNC_CONFIG);
    assert.deepEqual(await loadSessionMessages('boundary'), local);
    assert.notEqual(store.json(manifestKey).files[path].hash, remoteBody.hash);
    useMemoryOpfs(first);
    await pullSync(SYNC_CONFIG);
    assert.deepEqual(await loadSessionMessages('boundary'), local);
  } finally {
    restoreBackend();
  }
});

test('a newer local child survives a remote directory tombstone', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
  try {
    await writePathText('files/dir/note.md', 'original', { internal: true });
    await writePathText('files/dir/deleted-sibling.md', 'remove me', { internal: true });
    await syncNow(SYNC_CONFIG);

    await writePathText('files/dir/note.md', 'new local edit', { internal: true });
    const manifest = backend.json(manifestKey);
    manifest.files['files/dir'] = {
      structured: false,
      deleted: true,
      hash: null,
      deletedAt: new Date(5_000).toISOString(),
      updatedAt: new Date(5_000).toISOString(),
    };
    backend.setJson(manifestKey, manifest);

    const result = await syncNow(SYNC_CONFIG);
    assert.deepEqual(result.pulled.conflictReasons, { deleteVsEdit: 1 });
    assert.equal(await readPathText('files/dir/note.md'), 'new local edit');
    assert.equal(await pathMissing('files/dir/deleted-sibling.md'), true);
    assert.equal(backend.json(manifestKey).files['files/dir'], undefined);
    assert.equal(backend.json(manifestKey).files['files/dir/note.md'].deleted, false);
    assert.equal(backend.json(manifestKey).files['files/dir/deleted-sibling.md'].deleted, true);

    useMemoryOpfs();
    await pullSync(SYNC_CONFIG);
    assert.equal(await readPathText('files/dir/note.md'), 'new local edit');
    assert.equal(await pathMissing('files/dir/deleted-sibling.md'), true);
  } finally {
    restoreBackend();
  }
});

test('OSS manifest shards preserve disjoint device updates when the legacy mirror is stale', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(OSS_SYNC_CONFIG, 'manifest.json');
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  try {
    useMemoryOpfs();
    await writePathText('device-a.md', 'from a', { internal: true });
    await syncNow(OSS_SYNC_CONFIG);

    useMemoryOpfs();
    await writePathText('device-b.md', 'from b', { internal: true });
    await syncNow(OSS_SYNC_CONFIG);

    const shardKeys = [...backend.objects.keys()].filter((key) => key.startsWith(shardPrefix));
    assert.equal(shardKeys.length, 1);
    assert.equal(backend.requests.some((request) => (
      request.operation === 'delete'
      && request.key.startsWith(shardPrefix)
      && !request.options.ifMatch
    )), true);

    backend.setJson(manifestKey, {
      version: 2,
      updatedAt: new Date().toISOString(),
      files: {},
    });

    useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    assert.equal(await readPathText('device-a.md'), 'from a');
    assert.equal(await readPathText('device-b.md'), 'from b');
  } finally {
    restoreBackend();
  }
});

test('a warm OSS no-op uses one listing and no manifest GET or remote write', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(OSS_SYNC_CONFIG, 'manifest.json');
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  try {
    await writePathText('oss-warm.md', 'cached', { internal: true });
    await syncNow(OSS_SYNC_CONFIG);
    await syncNow(OSS_SYNC_CONFIG);

    backend.resetRequests();
    const result = await syncNow(OSS_SYNC_CONFIG);
    assert.equal(result.pushed.uploaded, 0);
    assert.equal(backend.count('list', shardPrefix), 1);
    assert.equal(backend.count('getJson'), 0);
    assert.equal(backend.count('putJson', manifestKey), 0);
    assert.equal(backend.count('putJson'), 0);
    assert.equal(backend.countPayloadPuts(), 0);
  } finally {
    restoreBackend();
  }
});

test('a delayed older OSS shard write cannot overwrite a newer generation', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  try {
    const origin = useMemoryOpfs();
    await writePathText('files/generation.md', 'generation one', { internal: true });
    await syncNow(OSS_SYNC_CONFIG);
    const firstKey = [...backend.objects.keys()].find((key) => key.startsWith(shardPrefix));
    const firstManifest = backend.json(firstKey);

    await writePathText('files/generation.md', 'generation two', { internal: true });
    await syncNow(OSS_SYNC_CONFIG);
    const secondKey = [...backend.objects.keys()].find((key) => key.startsWith(shardPrefix));
    assert.notEqual(secondKey, firstKey);
    assert.equal(backend.json(secondKey).shardMeta.generation, 2);

    // Model an ambiguous/timed-out first request that reaches object storage
    // after its generation was cleaned up. The immutable key makes the old
    // snapshot merely dominated history, never an overwrite of generation 2.
    backend.setJson(firstKey, firstManifest);
    useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    assert.equal(await readPathText('files/generation.md'), 'generation two');

    useMemoryOpfs(origin);
  } finally {
    restoreBackend();
  }
});

test('an ambiguous shard timeout reserves its generation before retrying a unique key', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  let timedOutPublication = null;
  try {
    useMemoryOpfs();
    await writePathText('files/ambiguous.md', 'survives timeout', { internal: true });
    backend.beforeManifestPut = ({ key, data }) => {
      timedOutPublication = { key, data: structuredClone(data) };
      throw new Error('simulated ambiguous timeout');
    };

    await assert.rejects(syncNow(OSS_SYNC_CONFIG), /ambiguous timeout/i);
    assert.match(
      timedOutPublication.key.slice(shardPrefix.length),
      /^[A-Za-z0-9-]{1,128}\.1\.[a-f\d]{16}\.json$/
    );
    const reserved = JSON.parse(await readPathText('.sync/state.json'));
    assert.equal(reserved.shardGeneration, 1);

    await syncNow(OSS_SYNC_CONFIG);
    const successfulKey = [...backend.objects.keys()]
      .find((key) => key.startsWith(shardPrefix));
    const successful = backend.json(successfulKey);
    assert.notEqual(successfulKey, timedOutPublication.key);
    assert.equal(successful.shardMeta.generation, 2);
    assert.match(
      successfulKey.slice(shardPrefix.length),
      /^[A-Za-z0-9-]{1,128}\.2\.[a-f\d]{16}\.json$/
    );

    // The request reported as timed out may still arrive after the retry. Its
    // lower reserved dot is dominated by generation 2 and cannot overwrite it.
    backend.setJson(timedOutPublication.key, timedOutPublication.data);
    useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    assert.equal(await readPathText('files/ambiguous.md'), 'survives timeout');
  } finally {
    restoreBackend();
  }
});

test('nonce-addressed shard metadata must match its immutable object key', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  try {
    backend.setJson(`${shardPrefix}device-a.1.aaaaaaaaaaaaaaaa.json`, {
      ...causalManifest('device-a', 1, {}, {}),
      shardMeta: {
        clientId: 'device-a',
        generation: 1,
        attemptId: 'bbbbbbbbbbbbbbbb',
        seen: { 'device-a': 1 },
      },
    });
    useMemoryOpfs();
    await assert.rejects(
      pullSync(OSS_SYNC_CONFIG),
      /shard identity does not match its object key/i
    );
  } finally {
    restoreBackend();
  }
});

test('an established sharded destination cannot be reopened in conditional mode', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardedConfig = { ...SYNC_CONFIG, manifestMode: 'sharded' };
  try {
    useMemoryOpfs();
    await writePathText('files/mode-lock.md', 'safe', { internal: true });
    await syncNow(shardedConfig);
    backend.resetRequests();
    useMemoryOpfs();

    await assert.rejects(
      syncNow({ ...SYNC_CONFIG, manifestMode: 'conditional' }),
      /already uses sharded manifests/i
    );
    assert.equal(backend.count('putJson'), 0);
    assert.equal(backend.countPayloadPuts(), 0);
  } finally {
    restoreBackend();
  }
});

test('truly concurrent OSS shard heads preserve disjoint files', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  try {
    const entryA = await rawManifestEntry('concurrent-a.md', 'from a');
    const entryB = await rawManifestEntry('concurrent-b.md', 'from b');
    backend.objects.set(entryA.objectKey, new TextEncoder().encode('from a'));
    backend.objects.set(entryB.objectKey, new TextEncoder().encode('from b'));
    backend.setJson(`${shardPrefix}device-a.json`, causalManifest('device-a', 1, {}, {
      'concurrent-a.md': { ...entryA, revisionBy: 'device-a' },
    }));
    backend.setJson(`${shardPrefix}device-b.json`, causalManifest('device-b', 1, {}, {
      'concurrent-b.md': { ...entryB, revisionBy: 'device-b' },
    }));

    useMemoryOpfs();
    const result = await pullSync(OSS_SYNC_CONFIG);
    assert.equal(await readPathText('concurrent-a.md'), 'from a');
    assert.equal(await readPathText('concurrent-b.md'), 'from b');
    assert.equal(result.downloaded, 2);
    assert.equal(backend.count('putJson'), 0);
  } finally {
    restoreBackend();
  }
});

test('concurrent OSS file/directory shapes converge without bricking OPFS', async () => {
  useMemoryOpfs();
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  try {
    const parentPath = 'files/foo';
    const childPath = 'files/foo/bar.txt';
    const parent = {
      ...await rawManifestEntry(parentPath, 'parent file'),
      revision: 1,
      revisionBy: 'device-a',
    };
    backend.objects.set(parent.objectKey, new TextEncoder().encode('parent file'));
    backend.setJson(
      `${shardPrefix}device-a.json`,
      causalManifest('device-a', 1, {}, { [parentPath]: parent })
    );
    await pullSync(OSS_SYNC_CONFIG);
    assert.equal(await readPathText(parentPath), 'parent file');

    const child = {
      ...await rawManifestEntry(childPath, 'child file'),
      revision: 2,
      revisionBy: 'device-b',
    };
    backend.objects.set(child.objectKey, new TextEncoder().encode('child file'));
    backend.setJson(
      `${shardPrefix}device-b.json`,
      causalManifest('device-b', 1, {}, { [childPath]: child })
    );

    await syncNow(OSS_SYNC_CONFIG);
    assert.equal(await readPathText(childPath), 'child file');
    assert.equal(await pathMissing(parentPath), true);
    const localClientId = JSON.parse(await readPathText('.sync/state.json')).clientId;
    const consolidated = [...backend.objects.keys()]
      .filter((key) => key.startsWith(shardPrefix))
      .map((key) => backend.json(key))
      .find((manifest) => manifest?.shardMeta?.clientId
        === localClientId);
    assert.deepEqual(Object.keys(consolidated.files), [childPath]);
  } finally {
    restoreBackend();
  }
});

test('conditional shard cleanup preserves a shard that advances after listing', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const shardAKey = `${shardPrefix}device-a.json`;
  const shardBKey = `${shardPrefix}device-b.json`;
  try {
    const entryA = await rawManifestEntry('race-a.md', 'from a');
    const entryB = await rawManifestEntry('race-b.md', 'from b');
    const advancedEntry = await rawManifestEntry('advanced.md', 'new b generation');
    backend.objects.set(entryA.objectKey, new TextEncoder().encode('from a'));
    backend.objects.set(entryB.objectKey, new TextEncoder().encode('from b'));
    backend.objects.set(advancedEntry.objectKey, new TextEncoder().encode('new b generation'));
    backend.setJson(shardAKey, causalManifest('device-a', 1, {}, {
      'race-a.md': { ...entryA, revisionBy: 'device-a' },
    }));
    backend.setJson(shardBKey, causalManifest('device-b', 1, {}, {
      'race-b.md': { ...entryB, revisionBy: 'device-b' },
    }));

    const originalDelete = backend.delete.bind(backend);
    let advancedDuringDelete = false;
    backend.delete = async (key, options = {}) => {
      if (key === shardBKey && options.ifMatch && !advancedDuringDelete) {
        advancedDuringDelete = true;
        backend.setJson(shardBKey, causalManifest('device-b', 2, {}, {
          'race-b.md': { ...entryB, revisionBy: 'device-b' },
          'advanced.md': { ...advancedEntry, revision: 2, revisionBy: 'device-b' },
        }));
      }
      return originalDelete(key, options);
    };

    useMemoryOpfs();
    await syncNow(OSS_SYNC_CONFIG);
    assert.equal(advancedDuringDelete, true);
    assert.equal(backend.objects.has(shardBKey), true);
    assert.equal(backend.json(shardBKey).shardMeta.generation, 2);

    useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    assert.equal(await readPathText('advanced.md'), 'new b generation');
  } finally {
    restoreBackend();
  }
});

test('shard cleanup is disabled when a backend ignores conditional delete', async () => {
  const backend = new MemoryBackend();
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const entryA = await rawManifestEntry('ignored-delete-a.md', 'a');
  const entryB = await rawManifestEntry('ignored-delete-b.md', 'b');
  backend.objects.set(entryA.objectKey, new TextEncoder().encode('a'));
  backend.objects.set(entryB.objectKey, new TextEncoder().encode('b'));
  backend.setJson(`${shardPrefix}device-a.json`, causalManifest('device-a', 1, {}, {
    'ignored-delete-a.md': { ...entryA, revisionBy: 'device-a' },
  }));
  backend.setJson(`${shardPrefix}device-b.json`, causalManifest('device-b', 1, {}, {
    'ignored-delete-b.md': { ...entryB, revisionBy: 'device-b' },
  }));
  backend.delete = async (key, options = {}) => {
    backend.requests.push({ operation: 'delete', key, options });
    backend.objects.delete(key);
    backend.etags.delete(key);
  };
  const restoreBackend = installBackend(backend);
  try {
    useMemoryOpfs();
    await syncNow(OSS_SYNC_CONFIG);
    const shards = [...backend.objects.keys()].filter((key) => key.startsWith(shardPrefix));
    assert.equal(shards.length, 3);
    assert.equal(backend.requests.some((request) => (
      request.operation === 'delete' && request.key.startsWith(shardPrefix)
    )), false);
  } finally {
    restoreBackend();
  }
});

test('more than 128 pre-causal OSS shards consolidate into one authority', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  try {
    for (let index = 0; index < 129; index += 1) {
      const path = `bulk/file-${String(index).padStart(3, '0')}.md`;
      const content = `value-${index}`;
      const entry = await rawManifestEntry(path, content);
      backend.objects.set(entry.objectKey, new TextEncoder().encode(content));
      backend.setJson(`${shardPrefix}legacy-${String(index).padStart(3, '0')}.json`, {
        version: 1,
        updatedAt: '2025-01-01T00:00:00.000Z',
        files: { [path]: entry },
      });
    }

    useMemoryOpfs();
    await syncNow(OSS_SYNC_CONFIG);
    assert.equal(await readPathText('bulk/file-000.md'), 'value-0');
    assert.equal(await readPathText('bulk/file-128.md'), 'value-128');
    assert.equal(
      [...backend.objects.keys()].filter((key) => key.startsWith(shardPrefix)).length,
      1
    );
  } finally {
    restoreBackend();
  }
});

test('causal shard history survives physical cleanup and dominates a delayed old shard', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const stalePath = 'files/stale-from-delayed-shard.md';
  const markerPath = 'files/local-marker.md';
  try {
    const staleEntry = {
      ...await rawManifestEntry(stalePath, 'stale value'),
      revisionBy: 'offline-device',
    };
    backend.objects.set(staleEntry.objectKey, new TextEncoder().encode('stale value'));
    const delayedKey = `${shardPrefix}offline-device.1.json`;
    const delayedManifest = causalManifest(
      'offline-device',
      1,
      {},
      { [stalePath]: staleEntry }
    );
    backend.setJson(delayedKey, delayedManifest);

    const origin = useMemoryOpfs();
    await writePathText(markerPath, 'local', { internal: true });
    await syncNow(OSS_SYNC_CONFIG);
    assert.equal(backend.objects.has(delayedKey), false);

    await deletePath(stalePath, { internal: true });
    await __syncInternals.rememberDeletedPaths([stalePath], OSS_SYNC_CONFIG);
    await syncNow(OSS_SYNC_CONFIG);

    const checkpointKey = [...backend.objects.keys()]
      .find((key) => key.startsWith(shardPrefix));
    const checkpoint = backend.json(checkpointKey);
    assert.equal(checkpoint.shardMeta.seen['offline-device'], 1);
    assert.equal(checkpoint.files[stalePath].deleted, true);

    // If the checkpoint itself disappears, local causal memory fails closed
    // instead of accepting the older shard as current authority.
    backend.objects.delete(checkpointKey);
    backend.etags.delete(checkpointKey);
    backend.setJson(delayedKey, delayedManifest);
    // An unrelated concurrent head cannot reconstruct the missing full
    // checkpoint. Accepting it alone would discard data or tombstones that
    // existed only in the remembered snapshot.
    backend.setJson(
      `${shardPrefix}unrelated-device.1.json`,
      causalManifest('unrelated-device', 1, {}, {})
    );
    useMemoryOpfs(origin);
    await assert.rejects(pullSync(OSS_SYNC_CONFIG), /older.*observed causal frontier/i);
    assert.equal(await pathMissing(stalePath), true);

    // A timed-out/offline generation becomes visible again after its physical
    // object was cleaned up. The retained dot keeps it below the checkpoint.
    backend.setJson(checkpointKey, checkpoint);
    backend.setJson(delayedKey, delayedManifest);
    useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    assert.equal(await pathMissing(stalePath), true);
    assert.equal(await readPathText(markerPath), 'local');
  } finally {
    restoreBackend();
  }
});

test('concurrent OSS structured edits skip a missing legacy base and consolidate once', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const path = 'files/concurrent.json';
  try {
    const base = { left: 0, right: 0, keep: true };
    const fromA = { left: 1, right: 0, keep: true };
    const fromB = { left: 0, right: 2, keep: true };
    const makeEntry = async (data, clientId) => {
      const content = formatStructuredContent(path, data);
      const hash = await sha256Text(content);
      const yjsKey = objectKey(OSS_SYNC_CONFIG, __syncInternals.yjsPath(path, hash));
      backend.objects.set(yjsKey, createStructuredUpdate(data));
      return {
        structured: true,
        deleted: false,
        hash,
        hashType: 'content',
        size: new TextEncoder().encode(content).byteLength,
        updatedAt: '2020-01-01T00:00:00.000Z',
        revision: 2,
        revisionBy: clientId,
        yjsKey,
      };
    };
    const baseContent = formatStructuredContent(path, base);
    const baseHash = await sha256Text(baseContent);
    const baseSize = new TextEncoder().encode(baseContent).byteLength;
    const baseYjsKey = objectKey(OSS_SYNC_CONFIG, __syncInternals.yjsPath(path, baseHash));
    // The previous object has expired. Neither candidate needs its bytes.
    const entryA = { ...(await makeEntry(fromA, 'device-a')), baseYjsKey, baseHash, baseSize };
    const entryB = { ...(await makeEntry(fromB, 'device-b')), baseYjsKey, baseHash, baseSize };
    backend.setJson(`${shardPrefix}device-a.json`, causalManifest('device-a', 1, {}, { [path]: entryA }));
    backend.setJson(`${shardPrefix}device-b.json`, causalManifest('device-b', 1, {}, { [path]: entryB }));

    const consolidatingDevice = useMemoryOpfs();
    const pulled = await pullSync(OSS_SYNC_CONFIG);
    assert.deepEqual(JSON.parse(await readPathText(path)), fromB);
    assert.equal(pulled.merged, 0);
    assert.equal(backend.count('getBytes', entryA.yjsKey), 0);
    assert.equal(backend.count('getBytes', baseYjsKey), 0);

    backend.resetRequests();
    const consolidated = await syncNow(OSS_SYNC_CONFIG);
    assert.equal(consolidated.pushed.uploaded, 1);
    const shards = [...backend.objects.keys()]
      .filter((key) => key.startsWith(shardPrefix))
      .map((key) => backend.json(key));
    const consolidation = shards.find((manifest) => (
      manifest.shardMeta.clientId !== 'device-a'
      && manifest.shardMeta.clientId !== 'device-b'
    ));
    assert.ok(consolidation);
    assert.equal(consolidation.files[path].structuredCandidates, undefined);
    assert.equal(consolidation.shardMeta.seen['device-a'], 1);
    assert.equal(consolidation.shardMeta.seen['device-b'], 1);

    useMemoryOpfs();
    const finalPull = await pullSync(OSS_SYNC_CONFIG);
    assert.deepEqual(JSON.parse(await readPathText(path)), fromB);
    assert.equal(finalPull.downloaded, 1);
    assert.equal(finalPull.merged, 0);

    useMemoryOpfs(consolidatingDevice);
    backend.resetRequests();
    const noOp = await syncNow(OSS_SYNC_CONFIG);
    assert.equal(noOp.pushed.uploaded, 0);
    assert.equal(backend.countPayloadPuts(), 0);
    assert.equal(backend.count('putJson'), 0);
  } finally {
    restoreBackend();
  }
});

test('concurrent OSS session heads select a whole history without requiring old archive chunks', async () => {
  const store = new MemoryBackend();
  const restoreBackend = installBackend(store);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const path = 'sessions/boundary.json';
  const base = Array.from({ length: 198 }, (_, i) => ({ id: `base-${i}`, content: `${i}` }));
  const bare = [...base, { id: 'bare', content: 'bare append' }];
  const archived = [...base, { id: 'used-archive', content: 'archive append' },
    { id: 'used-archive-reply', content: 'archive reply' }];
  const head = async (data, clientId) => {
    const content = formatStructuredContent(path, data);
    const hash = await sha256Text(content);
    const yjsKey = objectKey(OSS_SYNC_CONFIG, __syncInternals.yjsPath(path, hash));
    store.objects.set(yjsKey, createStructuredUpdate(data));
    return { structured: true, hash, hashType: 'content', yjsKey,
      size: new TextEncoder().encode(content).byteLength, revision: 1, revisionBy: clientId };
  };
  try {
    const envelope = JSON.parse(formatHotFileBody(planSessionArchive(archived)));
    assert.ok(envelope.chunks.length);
    const { yjsKey: baseYjsKey, hash: baseHash, size: baseSize } = await head(base, 'base');
    const baseRef = { baseYjsKey, baseHash, baseSize };
    store.setJson(`${shardPrefix}device-a.json`, causalManifest('device-a', 1, {}, {
      [path]: { ...await head(bare, 'device-a'), ...baseRef, updatedAt: '2026-02-01T00:00:00.000Z' },
    }));
    store.setJson(`${shardPrefix}device-b.json`, causalManifest('device-b', 1, {}, {
      [path]: { ...await head(envelope, 'device-b'), ...baseRef },
    }));
    useMemoryOpfs();
    const result = await pullSync(OSS_SYNC_CONFIG);
    assert.equal(result.merged, 0);
    assert.deepEqual(await loadSessionMessages('boundary'), bare);
  } finally {
    restoreBackend();
  }
});

test('structured heads with equal edit times use revision as a tie breaker', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const path = 'files/stalled-branches.json';

  const payload = async (data) => {
    const content = formatStructuredContent(path, data);
    const update = createStructuredUpdate(data);
    const payloadHash = await sha256Bytes(update);
    const yjsKey = objectKey(
      OSS_SYNC_CONFIG,
      __syncInternals.yjsPath(path, payloadHash)
    );
    backend.objects.set(yjsKey, update);
    return {
      hash: await sha256Text(content),
      size: new TextEncoder().encode(content).byteLength,
      payloadHash,
      payloadSize: update.byteLength,
      yjsKey,
    };
  };

  const head = async (data, baseData, revision, revisionBy) => {
    const current = await payload(data);
    const base = await payload(baseData);
    return {
      structured: true,
      deleted: false,
      hashType: 'content',
      updatedAt: '2026-01-01T00:00:00.000Z',
      revision,
      revisionBy,
      ...current,
      baseYjsKey: base.yjsKey,
      baseHash: base.hash,
      baseSize: base.size,
      basePayloadHash: base.payloadHash,
      basePayloadSize: base.payloadSize,
    };
  };

  try {
    const fromA = await head(
      { a: 2, b: 0 },
      { keep: 'old', a: 1, b: 0 },
      3,
      'device-a'
    );
    const fromB = await head(
      { keep: 'old', a: 0, b: 3 },
      { keep: 'old', a: 0, b: 0 },
      2,
      'device-b'
    );
    backend.setJson(`${shardPrefix}device-a.json`, {
      ...causalManifest('device-a', 1, {}, { [path]: fromA }),
      integrityVersion: 3,
    });
    backend.setJson(`${shardPrefix}device-b.json`, {
      ...causalManifest('device-b', 1, {}, { [path]: fromB }),
      integrityVersion: 3,
    });

    useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    assert.deepEqual(JSON.parse(await readPathText(path)), { a: 2, b: 0 });
  } finally {
    restoreBackend();
  }
});

test('a causally restored OSS child clears an applied parent tombstone despite clock skew', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const childPath = 'files/dir/child.md';
  const siblingPath = 'files/dir/sibling.md';
  const parentPath = 'files/dir';
  try {
    const child = await rawManifestEntry(childPath, 'child');
    const sibling = await rawManifestEntry(siblingPath, 'sibling');
    backend.objects.set(child.objectKey, new TextEncoder().encode('child'));
    backend.objects.set(sibling.objectKey, new TextEncoder().encode('sibling'));
    const deletingShardKey = `${shardPrefix}device-a.json`;
    backend.setJson(deletingShardKey, causalManifest('device-a', 1, {}, {
      [childPath]: { ...child, revisionBy: 'device-a' },
      [siblingPath]: { ...sibling, revisionBy: 'device-a' },
    }));

    useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    backend.setJson(deletingShardKey, causalManifest('device-a', 2, {}, {
      [parentPath]: {
        deleted: true,
        deletedAt: '2099-01-01T00:00:00.000Z',
        updatedAt: '2099-01-01T00:00:00.000Z',
        revision: 2,
        revisionBy: 'device-a',
        hash: null,
      },
    }));
    await pullSync(OSS_SYNC_CONFIG);
    assert.equal(await pathMissing(childPath), true);
    assert.equal(await pathMissing(siblingPath), true);

    backend.setJson(`${shardPrefix}device-b.json`, causalManifest('device-b', 1, {
      'device-a': 2,
    }, {
      [childPath]: {
        ...child,
        updatedAt: '2020-01-01T00:00:00.000Z',
        revision: 3,
        revisionBy: 'device-b',
      },
      [siblingPath]: {
        deleted: true,
        deletedAt: '2020-01-01T00:00:00.000Z',
        updatedAt: '2020-01-01T00:00:00.000Z',
        revision: 3,
        revisionBy: 'device-b',
        hash: sibling.hash,
      },
    }));

    await pullSync(OSS_SYNC_CONFIG);
    assert.equal(await readPathText(childPath), 'child');
    assert.equal(await pathMissing(siblingPath), true);
    assert.ok(backend.objects.has(deletingShardKey), 'the dominated deleting shard remains present');
  } finally {
    restoreBackend();
  }
});

test('production restore markers beat a concurrent shard that inherited the parent tombstone', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const childPath = 'files/real-dir/child.md';
  const siblingPath = 'files/real-dir/sibling.md';
  const parentPath = 'files/real-dir';
  try {
    const restoringDevice = useMemoryOpfs();
    await writePathText(childPath, 'child restored', { internal: true });
    await writePathText(siblingPath, 'sibling removed', { internal: true });
    await syncNow(OSS_SYNC_CONFIG);
    const initialShardKey = [...backend.objects.keys()].find((key) => key.startsWith(shardPrefix));
    const initialShard = backend.json(initialShardKey);
    const restoringClientId = initialShard.shardMeta.clientId;

    backend.setJson(`${shardPrefix}deleting-device.json`, causalManifest('deleting-device', 1, {
      [restoringClientId]: initialShard.shardMeta.generation,
    }, {
      [parentPath]: {
        deleted: true,
        deletedAt: '2099-01-01T00:00:00.000Z',
        updatedAt: '2099-01-01T00:00:00.000Z',
        revision: 2,
        revisionBy: 'deleting-device',
        hash: null,
      },
    }));

    useMemoryOpfs(restoringDevice);
    await pullSync(OSS_SYNC_CONFIG);
    assert.equal(await pathMissing(childPath), true);
    assert.equal(await pathMissing(siblingPath), true);

    // Recreate through a path that did not run the mutation hook. The push
    // preflight must still recognize this as a restoration rather than delete it.
    await writePathText(childPath, 'child restored', { internal: true });
    await syncNow(OSS_SYNC_CONFIG);
    const restoredShard = [...backend.objects.keys()]
      .filter((key) => key.startsWith(shardPrefix))
      .map((key) => backend.json(key))
      .filter((manifest) => manifest?.shardMeta?.clientId === restoringClientId)
      .sort((left, right) => right.shardMeta.generation - left.shardMeta.generation)[0];
    assert.equal(restoredShard.files[parentPath].restored, true);
    assert.ok(restoredShard.files[parentPath].revision > 2);
    assert.equal(restoredShard.files[siblingPath].deleted, true);

    const unrelated = await rawManifestEntry('unrelated.md', 'concurrent');
    backend.objects.set(unrelated.objectKey, new TextEncoder().encode('concurrent'));
    backend.setJson(`${shardPrefix}stale-carrier.json`, causalManifest('stale-carrier', 1, {
      [restoringClientId]: initialShard.shardMeta.generation,
      'deleting-device': 1,
    }, {
      [parentPath]: {
        deleted: true,
        deletedAt: '2099-01-01T00:00:00.000Z',
        updatedAt: '2099-01-01T00:00:00.000Z',
        revision: 2,
        revisionBy: 'deleting-device',
        hash: null,
      },
      'unrelated.md': { ...unrelated, revisionBy: 'stale-carrier' },
    }));

    useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    assert.equal(await readPathText(childPath), 'child restored');
    assert.equal(await pathMissing(siblingPath), true);
    assert.equal(await readPathText('unrelated.md'), 'concurrent');
    assert.equal(backend.requests.filter((request) => (
      request.operation === 'getBytes' && request.key.endsWith('/files/real-dir')
    )).length, 0);
  } finally {
    restoreBackend();
  }
});

test('OSS imports but never rewrites the mutable legacy mirror', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(OSS_SYNC_CONFIG, 'manifest.json');
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const path = 'files/legacy.json';
  const legacyKey = objectKey(OSS_SYNC_CONFIG, __syncInternals.yjsPath(path));
  const legacyData = { safe: true, count: 1 };
  const legacyContent = formatStructuredContent(path, legacyData);
  backend.objects.set(legacyKey, createStructuredUpdate(legacyData));
  backend.setJson(manifestKey, {
    version: 1,
    updatedAt: '2025-01-01T00:00:00.000Z',
    files: {
      [path]: {
        structured: true,
        deleted: false,
        size: new TextEncoder().encode(legacyContent).byteLength,
        updatedAt: '2025-01-01T00:00:00.000Z',
        yjsKey: legacyKey,
      },
    },
  });
  const legacyMirror = backend.json(manifestKey);
  try {
    useMemoryOpfs();
    await syncNow(OSS_SYNC_CONFIG);
    assert.equal([...backend.objects.keys()].filter((key) => key.startsWith(shardPrefix)).length, 1);
    assert.deepEqual(backend.json(manifestKey), legacyMirror);
    assert.equal(backend.count('putJson', manifestKey), 0);

    const shardKey = [...backend.objects.keys()].find((key) => key.startsWith(shardPrefix));
    const authoritativeEntry = backend.json(shardKey).files[path];
    assert.notEqual(authoritativeEntry.yjsKey, legacyKey);

    // Emulate an old client mutating the object referenced by manifest.json.
    backend.objects.set(legacyKey, createStructuredUpdate({ safe: false, count: 999 }));
    useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    assert.deepEqual(JSON.parse(await readPathText(path)), legacyData);
  } finally {
    restoreBackend();
  }
});

test('a tombstone-only legacy OSS manifest is consolidated into a causal shard', async () => {
  const backend = new MemoryBackend();
  const restoreBackend = installBackend(backend);
  const manifestKey = objectKey(OSS_SYNC_CONFIG, 'manifest.json');
  const shardPrefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const tombstone = {
    deleted: true,
    deletedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    revision: 2,
    revisionBy: 'legacy-device',
    hash: null,
  };
  try {
    backend.setJson(manifestKey, {
      version: 2,
      updatedAt: '2026-01-01T00:00:00.000Z',
      files: { 'files/removed.md': tombstone },
    });
    const legacyBefore = backend.json(manifestKey);

    useMemoryOpfs();
    await syncNow(OSS_SYNC_CONFIG);
    const shardKeys = [...backend.objects.keys()].filter((key) => key.startsWith(shardPrefix));
    assert.equal(shardKeys.length, 1);
    assert.equal(backend.json(shardKeys[0]).files['files/removed.md'].deleted, true);
    assert.deepEqual(backend.json(manifestKey), legacyBefore);
  } finally {
    restoreBackend();
  }
});

test('a compressed session accepts a newer offline version and propagates deletion', async (t) => {
  for (const [name, finish] of [['sync', syncNow], ['push', pushSync]]) {
    await t.test(name, async () => {
      const store = new MemoryBackend();
      const restore = installBackend(store);
      const path = 'sessions/history.json';
      const key = objectKey(SYNC_CONFIG, CURRENT_MANIFEST_FILE);
      const session = { id: 'history', createdAtMs: 1, messages: [{ id: 'one', content: 'old' }] };
      try {
        const a = useMemoryOpfs();
        await saveSessions([session]);
        await syncNow(SYNC_CONFIG);
        const b = useMemoryOpfs();
        await pullSync(SYNC_CONFIG);
        useMemoryOpfs(a);
        const sessionCompression = { enabled: true, days: 15 };
        await writePathText('config.yaml', yaml.dump({ sessionCompression }));
        const mutations = [];
        const stop = registerOpfsSyncHook((event) => mutations.push(event));
        try {
          await compressHistoricalSessions(sessionCompression);
        } finally {
          stop();
        }
        assert.deepEqual(mutations.map(({ type, paths }) => [type, paths]), [['compress', [path]]]);
        await syncNow(SYNC_CONFIG);
        const files = store.json(key).files;
        assert.deepEqual(Object.keys(files).filter((name) => name.startsWith('sessions/')), [path]);
        assert.ok(readStructuredUpdate(store.objects.get(files[path].yjsKey)).gzip);
        useMemoryOpfs();
        await pullSync(SYNC_CONFIG);
        assert.deepEqual(yaml.load(await readPathText('config.yaml')).sessionCompression, sessionCompression);
        assert.ok(JSON.parse(await readPathText(path)).gzip);
        assert.deepEqual(await loadSessionMessages('history'), session.messages);
        useMemoryOpfs(b);
        session.messages.push({ id: 'two', content: 'offline' });
        await saveSessions([session]);
        await finish(SYNC_CONFIG);
        assert.deepEqual(await loadSessionMessages('history'), session.messages);
        assert.ok(JSON.parse(await readPathText(path)).gzip);
        useMemoryOpfs(a);
        await syncNow(SYNC_CONFIG);
        assert.deepEqual(await loadSessionMessages('history'), session.messages);
        const head = store.json(key).files[path];
        assert.ok(readStructuredUpdate(store.objects.get(head.yjsKey)).gzip);
        await syncNow(SYNC_CONFIG);
        assert.deepEqual(store.json(key).files[path], head, 'steady state does not republish');
        const deleted = [];
        const unsubscribe = registerOpfsSyncHook((event) => {
          if (event.type === 'delete') deleted.push(...event.paths);
        });
        try {
          await deleteSession([session], 'history');
        } finally {
          unsubscribe();
        }
        // The manual sync harness has no automatic deletion listener.
        assert.deepEqual(deleted, [path]);
        await __syncInternals.rememberDeletedPaths(deleted, SYNC_CONFIG);
        await syncNow(SYNC_CONFIG);
        useMemoryOpfs(b);
        await syncNow(SYNC_CONFIG);
        assert.deepEqual(JSON.parse(await readPathText('session.json')), []);
        await assert.rejects(readPathText(path), /not found/i);
      } finally {
        restore();
      }
    });
  }
});

test('concurrent OSS heads select one compressed or plain version without mixing replies', async () => {
  const store = new MemoryBackend();
  const restore = installBackend(store);
  const prefix = `${objectKey(OSS_SYNC_CONFIG, 'manifests')}/`;
  const path = 'sessions/old.json';
  const head = async (data, clientId) => {
    const content = formatStructuredContent(path, data);
    const hash = await sha256Text(content);
    const yjsKey = objectKey(OSS_SYNC_CONFIG, __syncInternals.yjsPath(path, hash));
    store.objects.set(yjsKey, createStructuredUpdate(data));
    return { structured: true, hash, hashType: 'content', yjsKey,
      size: new TextEncoder().encode(content).byteLength, revision: 1, revisionBy: clientId };
  };
  try {
    const base = [{ id: 'one', content: 'original' }];
    const { yjsKey: baseYjsKey, hash: baseHash, size: baseSize } = await head(await compressSessionBody(base), 'base');
    const edit = [{ id: 'one', content: 'edited' }];
    const append = { id: 'two', content: 'added' };
    for (const [id, data] of [['a', edit], ['b', await compressSessionBody([...base, append])]]) {
      store.setJson(`${prefix}${id}.json`, causalManifest(id, 1, {}, {
        [path]: { ...await head(data, id), baseYjsKey, baseHash, baseSize },
      }));
    }
    useMemoryOpfs();
    await pullSync(OSS_SYNC_CONFIG);
    assert.ok(JSON.parse(await readPathText(path)).gzip);
    assert.deepEqual(await loadSessionMessages('old'), [...base, append]);
  } finally {
    restore();
  }
});

const CLOUD_CONFIG = { ...SYNC_CONFIG, enabled: true, sessionArchive: { enabled: true, days: 0 } };

test('cloud policy defaults to 15 days by creation and reserves zero for every session', () => {
  assert.deepEqual(normalizeSessionArchive(null), { enabled: false, days: 15 });
  const now = Date.now();
  const cutoff = now - 15 * 86400000;
  const index = [{ id: 'before', createdAtMs: cutoff - 1, updatedAtMs: now },
    { id: 'boundary', createdAtMs: cutoff }, { id: 'unknown' }];
  const policy = sessionArchivePolicy({ enabled: true, sessionArchive: { enabled: true } }, index, now);
  assert.equal(policy('sessions/before.json'), true);
  assert.equal(policy('sessions/before/c0000.json.gz'), true);
  assert.equal(policy('sessions/boundary.json'), false);
  assert.equal(policy('sessions/unknown.json'), false);
  assert.equal(policy('session.json'), false);
  assert.equal(sessionArchivePolicy(CLOUD_CONFIG, index)('sessions/unknown.json'), true);
  assert.equal(sessionArchivePolicy({ ...CLOUD_CONFIG, enabled: false }, index)('sessions/before.json'), false);
});

test('cloud archive evicts only committed older bodies and bases, reads lazily and restores on disable', async () => {
  const store = new MemoryBackend();
  const restore = installBackend(store);
  const settings = { ...CLOUD_CONFIG, sessionArchive: { enabled: true } };
  const old = { id: 'old', createdAtMs: 1, updatedAtMs: Date.now(), messages: [{ id: '1', content: 'hello' }] };
  const recent = { ...old, id: 'recent', createdAtMs: Date.now() };
  const path = 'sessions/old.json';
  try {
    useMemoryOpfs();
    await config.init();
    await config.set('sync', settings);
    await saveSessions([old, recent]);
    await syncNow(SYNC_CONFIG);
    const basePath = await __syncInternals.structuredBasePath(path, settings);
    assert.equal(await pathMissing(basePath), false);
    await syncNow(settings);
    assert.equal(await pathMissing(path), true);
    assert.equal(await pathMissing(basePath), true);
    assert.equal(await pathMissing('sessions/recent.json'), false);
    const manifestKey = objectKey(settings, CURRENT_MANIFEST_FILE);
    const entry = store.json(manifestKey).files[path];
    store.resetRequests();
    await syncNow(settings);
    await pushSync(settings);
    assert.equal(store.count('getBytes', entry.yjsKey), 0);
    assert.deepEqual(store.json(manifestKey).files[path], entry);
    assert.equal((await loadFiles('sessions')).find((item) => item.name === 'old.json').cloudOnly, true);
    assert.deepEqual(await loadSessionMessages('old'), old.messages);
    assert.equal(store.count('getBytes', entry.yjsKey), 1);
    assert.equal(await pathMissing(path), true);
    assert.deepEqual(JSON.parse(await readFileContent('old.json', 'sessions')), old.messages);
    const bytes = store.objects.get(entry.yjsKey);
    store.objects.delete(entry.yjsKey);
    await assert.rejects(loadSessionMessages('old'), /missing/i);
    await assert.rejects(prepareSessionArchiveChange({ enabled: false }), /missing/i);
    assert.equal(await pathMissing(path), true);
    store.objects.set(entry.yjsKey, bytes);
    await prepareSessionArchiveChange({ enabled: false });
    assert.equal(await pathMissing(path), false);
    assert.equal(await pathMissing(basePath), false);
    store.objects.clear();
    assert.deepEqual(await loadSessionMessages('old'), old.messages);
  } finally { restore(); }
});

test('cloud-only S3 and OSS sync keep chunks virtual on a new device and support edits, backup and deletion', async (t) => {
  for (const settings of [CLOUD_CONFIG, { ...CLOUD_CONFIG, providerPreset: 'aliyun-oss', region: 'cn-beijing' }]) {
    await t.test(settings.providerPreset, async () => {
      const store = new MemoryBackend();
      const restore = installBackend(store);
      const messages = Array.from({ length: 208 }, (_, i) => ({ id: String(i), content: `message ${i}` }));
      const session = { id: 'large', createdAtMs: Date.now(), messages };
      const path = 'sessions/large.json';
      const chunk = 'sessions/large/c0000.json.gz';
      try {
        const first = useMemoryOpfs();
        await config.init();
        await config.set('sync', settings);
        await saveSessions([session]);
        await syncNow(settings);
        const { files } = JSON.parse(await readPathText('.sync/state.json'));
        for (const name of [path, chunk]) {
          assert.ok(files[name].cloud);
          assert.ok(await pathMissing(name));
        }
        const second = useMemoryOpfs();
        store.resetRequests();
        await pullSync(settings);
        await config.init();
        assert.equal((await loadSessionMetadata())[0].id, session.id);
        assert.equal(store.count('getBytes', files[path].cloud.yjsKey), 0);
        assert.equal(store.count('getBytes', files[chunk].cloud.objectKey), 0);
        const tree = await loadFiles();
        assert.equal(tree.children.find(({ name }) => name === 'sessions').cloudOnly, true);
        assert.ok((await loadFiles('sessions/large')).find(({ name }) => name === 'c0000.json.gz').cloudOnly);
        const blob = await getFileBlob('c0000.json.gz', 'sessions/large');
        assert.equal(blob.size, files[chunk].cloud.size);
        const view = await loadSessionMessages(session.id, { immutable: true });
        assert.deepEqual(view, messages);
        await saveSessions(immutableSessionData([{ ...session, messages: view }]));
        assert.ok(await pathMissing(path));
        const next = [...view, { id: 'extra', content: 'continued' }];
        await saveSessions([{ ...session, messages: next }]);
        assert.equal(await pathMissing(path), false);
        await syncNow(settings);
        assert.ok(await pathMissing(path));
        assert.ok(await pathMissing(chunk));
        useMemoryOpfs(first);
        await syncNow(settings);
        assert.deepEqual(await loadSessionMessages(session.id), next);
        const backup = await exportToZip();
        useMemoryOpfs();
        await importFromZip(backup);
        assert.deepEqual(await loadSessionMessages(session.id), next);
        useMemoryOpfs(second);
        await deleteSession([session], session.id);
        await syncNow(settings);
        useMemoryOpfs(first);
        await syncNow(settings);
        assert.deepEqual(await loadSessionMetadata(), []);
        assert.ok(!(await loadFiles('sessions')).some((item) => item.name === 'large.json'));
      } finally { restore(); }
    });
  }
});

test('archive refuses to evict on failed commit or missing remote payload and preserves edits made during upload', async () => {
  const store = new MemoryBackend();
  const restore = installBackend(store);
  const path = 'sessions/pending.json';
  const record = { id: 'pending', messages: [{ id: 'a', content: 'unsent' }] };
  try {
    useMemoryOpfs();
    await config.init();
    await config.set('sync', CLOUD_CONFIG);
    await saveSessions([record]);
    store.beforeManifestPut = () => { throw new Error('upload failed'); };
    await assert.rejects(syncNow(CLOUD_CONFIG), /upload failed/);
    assert.deepEqual(JSON.parse(await readPathText(path)), record.messages);
    const next = [...record.messages, { id: 'b', content: 'edited during upload' }];
    store.beforeManifestPut = async () => writePathText(path, JSON.stringify(next), { internal: true });
    await syncNow(CLOUD_CONFIG);
    assert.deepEqual(JSON.parse(await readPathText(path)), next);
    await syncNow(SYNC_CONFIG);
    const entry = store.json(objectKey(CLOUD_CONFIG, CURRENT_MANIFEST_FILE)).files[path];
    store.objects.delete(entry.yjsKey);
    await assert.rejects(syncNow(CLOUD_CONFIG), /missing/i);
    assert.deepEqual(JSON.parse(await readPathText(path)), next);
  } finally { restore(); }
});

test('cloud reads see another device immediately and simultaneous edits keep only its newer version', async () => {
  const store = new MemoryBackend();
  const restore = installBackend(store);
  const id = 'shared';
  const path = `sessions/${id}.json`;
  const initial = [{ id: 'a', content: 'original' }];
  const write = (messages) => saveSessions(immutableSessionData([{ id, messages }]));
  try {
    const first = useMemoryOpfs();
    await config.init();
    await config.set('sync', CLOUD_CONFIG);
    await write(initial);
    await syncNow(CLOUD_CONFIG);
    const second = useMemoryOpfs();
    await pullSync(CLOUD_CONFIG);
    const edited = [{ id: 'a', content: 'edited' }];
    await write(edited);
    await syncNow(CLOUD_CONFIG);
    useMemoryOpfs(first);
    const view = await loadSessionMessages(id, { immutable: true });
    assert.deepEqual(view, edited);
    const local = { id: 'b', content: 'first device' };
    await write([...view, local]);
    useMemoryOpfs(second);
    const remote = { id: 'c', content: 'second device' };
    await write([...edited, remote]);
    await syncNow(CLOUD_CONFIG);
    useMemoryOpfs(first);
    await syncNow(CLOUD_CONFIG);
    assert.ok(await pathMissing(path));
    assert.deepEqual(await loadSessionMessages(id), [...edited, remote]);
  } finally { restore(); }
});

test('offline checkpoint of a compressed cloud session survives restart and sync destination change', async () => {
  const store = new MemoryBackend();
  const restore = installBackend(store);
  const id = 'offline';
  const path = `sessions/${id}.json`;
  const record = { id, createdAtMs: 1, messages: [{ id: 'first', content: 'old' }] };
  try {
    useMemoryOpfs();
    await config.init();
    await config.set('sync', CLOUD_CONFIG);
    await saveSessions([record]);
    await compressHistoricalSessions({ enabled: true });
    await syncNow(CLOUD_CONFIG);
    const view = await loadSessionMessages(id, { immutable: true });
    const baseline = immutableSessionData([{ ...record, messages: view }]);
    const edit = immutableSessionData([{ ...record, messages: [...view, { id: 'second', content: 'draft' }] }]);
    await writeSessionRecoveryJournal({ baseline, sessions: edit });
    await writePathText(path, '', { internal: true });
    assert.deepEqual(await loadSessionMessages(id), view);
    const getBytes = store.getBytes;
    store.getBytes = () => { throw new Error('offline'); };
    const recovered = await cloudRecoveryBodies(await readSessionRecoveryJournal());
    assert.deepEqual(recovered.get(id), view);
    assert.deepEqual((await loadStartupSessions()).sessions, edit);
    await saveSessions(edit, [{ ...record, messages: recovered.get(id) }]);
    assert.ok(JSON.parse(await readPathText(path)).gzip);
    const next = { ...CLOUD_CONFIG, prefix: 'new-directory' };
    await assert.rejects(prepareSessionArchiveChange(next), /offline/);
    assert.deepEqual(await loadSessionMessages(id), edit[0].messages);
    store.getBytes = getBytes;
    await prepareSessionArchiveChange(next);
    assert.deepEqual(await loadSessionMessages(id), edit[0].messages);
    await config.set('sync', next);
    await syncNow(next);
    assert.ok(await pathMissing(path));
    assert.deepEqual(await loadSessionMessages(id), edit[0].messages);
  } finally { restore(); }
});

test('a wider retention window restores only the newly local range, including interrupted empty files', async () => {
  const store = new MemoryBackend();
  const restore = installBackend(store);
  try {
    useMemoryOpfs();
    await config.init();
    await config.set('sync', CLOUD_CONFIG);
    const records = [2, 20].map((days) => ({
      id: `age-${days}`, createdAtMs: Date.now() - days * 86400000,
      messages: [{ id: String(days), content: 'saved' }],
    }));
    await saveSessions(records);
    await syncNow(CLOUD_CONFIG);
    await writePathText('sessions/age-2.json', '', { internal: true });
    const wider = { ...CLOUD_CONFIG, sessionArchive: { enabled: true, days: 15 } };
    await prepareSessionArchiveChange(wider);
    assert.deepEqual(JSON.parse(await readPathText('sessions/age-2.json')), records[0].messages);
    assert.ok(await pathMissing('sessions/age-20.json'));
    const files = await loadFiles('sessions');
    assert.deepEqual(files.filter((item) => item.cloudOnly).map((item) => item.name), ['age-20.json']);
    await config.set('sync', wider);
    await syncNow(wider);
    assert.ok(await pathMissing('sessions/age-20.json'));
    assert.equal(await pathMissing('sessions/age-2.json'), false);
  } finally { restore(); }
});

test('agent startup with synced config pulls custom AGENTS.md without a template conflict', async () => {
  const backend = new MemoryBackend();
  const restore = installBackend(backend);
  const agent = { id: 'agent-synced', name: 'Synced' };
  const sync = { ...SYNC_CONFIG, enabled: true };
  const settings = yaml.dump({ sync, agentsList: [agent] });
  const path = `workspace/${agent.id}/AGENTS.md`;
  const identity = '# My own instructions\n';
  try {
    useMemoryOpfs();
    await writePathText('config.yaml', settings, { internal: true });
    await writePathText(path, identity, { internal: true });
    await syncNow(sync);

    // On the second device config is available before workspace files arrive.
    useMemoryOpfs();
    await writePathText('config.yaml', settings, { internal: true });
    await config.init();
    const beforeStartup = MemoryFileHandle.nextTimestamp;
    assert.equal(await ensureDefaultAgent(), agent.id);
    assert.ok(await pathMissing(path));
    assert.equal(MemoryFileHandle.nextTimestamp, beforeStartup);

    const { pulled, pushed } = await syncNow(sync);
    assert.equal(pulled.conflicts, 0);
    assert.equal(await readPathText(path), identity);
    assert.equal(pushed.uploaded, 0);
  } finally { restore(); }
});

test('agent startup without sync backfills missing AGENTS.md and preserves empty or custom files', async () => {
  useMemoryOpfs();
  await config.init();
  const agent = { id: 'agent-local', name: 'Local' };
  const path = `workspace/${agent.id}/AGENTS.md`;
  await config.set('agentsList', [agent]);
  await ensureDefaultAgent();
  assert.match(await readPathText(path), /^# Agent: Local$/m);
  for (const content of ['', 'My instructions']) {
    await writePathText(path, content, { internal: true });
    const beforeStartup = MemoryFileHandle.nextTimestamp;
    await ensureDefaultAgent();
    assert.equal(await readPathText(path), content);
    assert.equal(MemoryFileHandle.nextTimestamp, beforeStartup);
  }
});

test('agent startup and explicit creation still initialize new agents with sync enabled', async () => {
  useMemoryOpfs();
  await config.init();
  await config.set('sync', { ...SYNC_CONFIG, enabled: true });
  const id = await ensureDefaultAgent();
  const added = await createAgent('New agent');
  for (const agent of [{ id, name: id }, added]) {
    const dir = `workspace/${agent.id}`;
    assert.ok((await readPathText(`${dir}/AGENTS.md`)).includes(`# Agent: ${agent.name}\n`));
    assert.equal(JSON.parse(await readPathText(`${dir}/meta.json`)).id, agent.id);
  }
});

test('a failed identity read never replaces a custom file with the default template', async () => {
  const root = useMemoryOpfs();
  await config.init();
  const id = await ensureDefaultAgent();
  const path = `workspace/${id}/AGENTS.md`;
  await writePathText(path, 'Custom instructions');
  const handle = path.split('/').reduce((dir, name) => dir.entries.get(name), root.entries.get('cherry-agent'));
  const getFile = handle.getFile;
  handle.getFile = async () => { throw new DOMException('Read failed', 'NotReadableError'); };
  await assert.rejects(ensureDefaultAgent(), { name: 'NotReadableError' });
  handle.getFile = getFile;
  assert.equal(await readPathText(path), 'Custom instructions');
});

test('sync keeps sandbox replies and their event cursors together despite clock skew', async (t) => {
  for (const sync of [SYNC_CONFIG, OSS_SYNC_CONFIG]) await t.test(sync.providerPreset, async () => {
    const restore = installBackend(new MemoryBackend());
    const chat = (seq, updatedAtMs) => ({
      id: 'chat', updatedAtMs,
      remoteRun: { id: 'run', replyId: 'reply', sequence: seq, status: seq === 23 ? 'idle' : 'running' },
      messages: [{
        id: 'reply', role: 'assistant', remoteEventSequence: seq, content: `step ${seq}`,
        ...(seq === 21 ? { reaction: 'like', toolCalls: [{ id: 'stale', status: 'running' }] } : {}),
      }],
    });
    try {
      const phone = useMemoryOpfs();
      await saveSessions([chat(20, 100)]);
      await syncNow(sync);
      const desktop = useMemoryOpfs();
      await pullSync(sync);
      const latest = chat(23, 200);
      await saveSessions([latest]);
      await syncNow(sync);
      useMemoryOpfs(phone);
      await saveSessions([chat(21, 300)]);
      await syncNow(sync);
      const assertLatest = async () => {
        assert.deepEqual(await loadSessionMessages('chat'), latest.messages);
        assert.deepEqual((await loadSessionMetadata())[0].remoteRun, latest.remoteRun);
      };
      await assertLatest();
      useMemoryOpfs(desktop);
      await pullSync(sync);
      await assertLatest();
    } finally { restore(); }
  });
});

test('startup selects the second device’s newer continuation over a backgrounded sandbox checkpoint', async (t) => {
  for (const sync of [SYNC_CONFIG, OSS_SYNC_CONFIG]) await t.test(sync.providerPreset, async () => {
    const restore = installBackend(new MemoryBackend());
    const history = Array.from({ length: 205 }, (_, i) => ({ id: `m${i}`, content: `history ${i}` }));
    const previous = { id: 'previous', role: 'assistant', content: 'done', remoteEventSequence: 10 };
    const reply = (seq) => ({ id: 'current', role: 'assistant', content: `step ${seq}`, remoteEventSequence: seq });
    const chat = (seq) => ({
      id: 'chat', updatedAtMs: seq, remoteRun: { id: 'run', replyId: 'current', sequence: seq },
      messages: [...history, previous, { id: 'request', role: 'user', content: 'continue' }, reply(seq)],
    });
    try {
      const phone = useMemoryOpfs();
      await saveSessions([chat(20)]);
      await syncNow(sync);
      const draft = chat(21);
      draft.messages.at(-1).reaction = 'like';
      await writeSessionRecoveryJournal({ baseline: [chat(20)], sessions: [draft] });
      const desktop = useMemoryOpfs();
      await pullSync(sync);
      const next = chat(23);
      next.messages.push({ id: 'next', role: 'user', content: 'one more' });
      await saveSessions([next]);
      await syncNow(sync);

      useMemoryOpfs(phone);
      // The app opens its journal before automatic sync can start. It must
      // also cope with a crash after saving the draft but before clearing it.
      const reopened = await loadStartupSessions();
      assert.deepEqual(reopened.sessions, [draft]);
      await saveSessions(reopened.sessions, reopened.baseline);
      await pullSync(sync);
      const expected = next.messages;
      for (let i = 0; i < 2; i++) {
        const { baseline, sessions, hasJournal } = await loadStartupSessions();
        assert.equal(hasJournal, true);
        assert.equal(baseline[0].messages, undefined);
        assert.deepEqual(sessions, baseline);
        assert.equal(sessions[0].remoteRun.sequence, 23);
        assert.deepEqual(await loadSessionMessages('chat'), expected);
      }
      const recovered = await loadStartupSessions();
      await saveSessions(recovered.sessions, recovered.baseline);
      await syncNow(sync);
      useMemoryOpfs(desktop);
      await pullSync(sync);
      assert.deepEqual(await loadSessionMessages('chat'), expected);
    } finally { restore(); }
  });
});

test('startup preserves the journal across a failed cloud read and reconciles on retry', async () => {
  const store = new MemoryBackend();
  const restore = installBackend(store);
  const original = { id: 'session', title: 'Private title', updatedAtMs: 10, messages: [{ id: 'initial' }] };
  try {
    const first = useMemoryOpfs();
    await config.init();
    await config.set('sync', CLOUD_CONFIG);
    await saveSessions([original]);
    await syncNow(CLOUD_CONFIG);
    const second = useMemoryOpfs();
    await pullSync(CLOUD_CONFIG);
    await config.init();
    const messages = await loadSessionMessages(original.id, { immutable: true });
    const baseline = immutableSessionData([{ ...original, messages }]);
    await writeSessionRecoveryJournal({
      baseline,
      sessions: [{ ...original, updatedAtMs: 20, messages: [...messages, { id: 'draft' }] }],
    });
    useMemoryOpfs(first);
    await saveSessions([{ ...original, updatedAtMs: 30, messages: [...messages, { id: 'remote' }] }], baseline);
    await syncNow(CLOUD_CONFIG);
    useMemoryOpfs(second);
    await pullSync(CLOUD_CONFIG);
    const read = store.getBytes.bind(store);
    const denied = Object.assign(new Error('secret URL'), { $metadata: { httpStatusCode: 403 } });
    store.getBytes = () => { throw denied; };
    // A stale draft must not block opening the application while offline.
    const stale = await loadStartupSessions();
    assert.equal(stale.sessions[0].updatedAtMs, 30);
    assert.equal(stale.sessions[0].messages, undefined);
    assert.deepEqual(stale.sessions, stale.baseline);
    // A genuinely newer local edit still needs to be preserved across an
    // unavailable cloud read and must win once the read succeeds.
    await writeSessionRecoveryJournal({
      baseline,
      sessions: [{ ...original, updatedAtMs: 40, messages: [...messages, { id: 'draft' }] }],
    });
    const journal = await readPathText('.sync/session-recovery.json');
    const before = MemoryFileHandle.nextTimestamp;
    await assert.rejects(loadStartupSessions(), ({ failure }) => {
      assert.deepEqual(failure.titles, [original.title]);
      assert.equal(failure.diagnostic.category, 'cloud');
      assert.equal(failure.diagnostic.status, 403);
      assert.doesNotMatch(JSON.stringify(failure.diagnostic), /secret|Private/);
      return true;
    });
    await assert.rejects(exportToZip({ materializeSessionRecovery: true }), { code: 'CLOUD_SESSION_READ' });
    assert.equal(MemoryFileHandle.nextTimestamp, before);
    assert.equal(await readPathText('.sync/session-recovery.json'), journal);
    let calls = 0;
    store.getBytes = (...args) => {
      if (++calls === 1) throw new TypeError('Failed to fetch');
      return read(...args);
    };
    const recovered = await loadStartupSessions();
    assert.equal(calls, 2);
    assert.deepEqual(recovered.baseline[0].messages.map(m => m.id), ['initial', 'remote']);
    assert.deepEqual(recovered.sessions[0].messages.map(m => m.id), ['initial', 'draft']);
    assert.equal(await readPathText('.sync/session-recovery.json'), journal);
  } finally { restore(); }
});

test('a deleted directory masks older child records on every device without recurring conflicts', async (t) => {
  for (const settings of [SYNC_CONFIG, OSS_SYNC_CONFIG]) {
    await t.test(settings.providerPreset, async () => {
      const backend = new MemoryBackend();
      const restore = installBackend(backend);
      const folder = 'files/removed';
      const child = `${folder}/sub/note.md`;
      try {
        const writer = useMemoryOpfs();
        await writePathText(child, 'first', { internal: true });
        await syncNow(settings);
        // The child now has a higher revision than the eventual deletion
        // marker on the directory. These revisions are per path.
        await writePathText(child, 'second', { internal: true });
        await syncNow(settings);
        const reader = useMemoryOpfs();
        await syncNow(settings);
        assert.equal(await readPathText(child), 'second');
        useMemoryOpfs(writer);
        await deletePath(folder, { internal: true });
        await __syncInternals.rememberDeletedPaths([folder], settings);
        await syncNow(settings);
        const checkRepeatedSync = async () => {
          backend.resetRequests();
          for (let round = 0; round < 3; round++) {
            const { pulled, pushed } = await syncNow(settings);
            assert.equal(pulled.conflicts, 0, `pull on round ${round}`);
            assert.equal(pushed.conflicts, 0, `push on round ${round}`);
            assert.equal(await pathMissing(child), true);
            const state = JSON.parse(await readPathText('.sync/state.json'));
            assert.equal(state.files[folder].remoteDeleted, true);
            assert.equal(state.files[child].remoteDeleted, true);
          }
          assert.equal(backend.count('putJson'), 0);
          assert.equal(backend.countPayloadPuts(), 0);
        };
        useMemoryOpfs(reader);
        await checkRepeatedSync();
        useMemoryOpfs();
        await checkRepeatedSync();
        useMemoryOpfs(reader);
        await writePathText(child, 'restored', { internal: true });
        await syncNow(settings);
        useMemoryOpfs(writer);
        await syncNow(settings);
        assert.equal(await readPathText(child), 'restored');
      } finally { restore(); }
    });
  }
});

test('startup skips stale cloud reads for a checkpoint with only metadata edits', async () => {
  const store = new MemoryBackend();
  const restore = installBackend(store);
  const settings = { ...OSS_SYNC_CONFIG, enabled: true, sessionArchive: { enabled: true, days: 0 } };
  const record = { id: 'meta', updatedAtMs: 10, messages: [{ id: 'one', content: 'hello' }] };
  try {
    const first = useMemoryOpfs();
    await config.init();
    await config.set('sync', settings);
    await saveSessions([record]);
    await syncNow(settings);
    const second = useMemoryOpfs();
    await pullSync(settings);
    await config.init();
    const messages = await loadSessionMessages(record.id, { immutable: true });
    const baseline = immutableSessionData([{ ...record, messages }]);
    await writeSessionRecoveryJournal({
      baseline,
      sessions: [{ ...record, updatedAtMs: 30, folderId: 'work', messages: [{ content: 'hello', id: 'one' }] }],
    });
    useMemoryOpfs(first);
    const latest = [...messages, { id: 'two', content: 'remote update' }];
    await saveSessions([{ ...record, updatedAtMs: 20, messages: latest }], baseline);
    await syncNow(settings);
    useMemoryOpfs(second);
    await pullSync(settings);
    const getBytes = store.getBytes;
    store.getBytes = () => { throw new Error('offline'); };
    const result = await loadStartupSessions();
    assert.equal(result.sessions[0].folderId, 'work');
    assert.equal(result.sessions[0].messages, undefined);
    assert.equal(result.baseline[0].messages, undefined);
    await saveSessions(result.sessions, result.baseline);
    store.getBytes = getBytes;
    assert.deepEqual(await loadSessionMessages(record.id), latest);
  } finally { restore(); }
});

test('first pull distinguishes old generated identities from local instructions and tracked resets', async () => {
  const backend = new MemoryBackend();
  const restore = installBackend(backend);
  const sync = { ...OSS_SYNC_CONFIG, enabled: true };
  const id = 'agent-example';
  const path = `workspace/${id}/AGENTS.md`;
  const agents = [{ id, name: 'Example' }];
  try {
    const first = useMemoryOpfs();
    await config.init();
    await config.set('agentsList', agents);
    await writePathText(path, 'Custom cloud instructions', { internal: true });
    await syncNow(sync);

    const second = useMemoryOpfs();
    await config.init();
    await config.set('agentsList', agents);
    await ensureDefaultAgent(); // A template generated before enabling sync.
    const template = await readPathText(path);
    await config.set('sync', sync);
    const initial = await syncNow(sync);
    assert.equal(initial.pulled.conflicts, 0);
    assert.equal(initial.pulled.conflictReasons, undefined);
    assert.equal(await readPathText(path), 'Custom cloud instructions');
    assert.equal((await loadFiles('files/Sync Conflicts')).length, 0);
    assert.equal((await syncNow(sync)).pulled.conflicts, 0);

    useMemoryOpfs(first);
    await writePathText(path, 'New cloud instructions', { internal: true });
    await syncNow(sync);
    useMemoryOpfs(second);
    await writePathText(path, template, { internal: true });
    const edited = await syncNow(sync);
    assert.equal(edited.pulled.conflicts, 0);
    assert.equal(await readPathText(path), template, 'a tracked reset is an edit');

    useMemoryOpfs();
    await config.init();
    await config.set('agentsList', agents);
    const local = `${template}My own rule\n`;
    await writePathText(path, local, { internal: true });
    assert.equal((await syncNow(sync)).pulled.conflicts, 0);
    assert.equal((await loadFiles('files/Sync Conflicts')).length, 0);
    useMemoryOpfs(first);
    await pullSync(sync);
    assert.equal(await readPathText(path), local);
  } finally { restore(); }
});

test('a remote edit reverted to the shared bytes does not displace an offline raw edit', async () => {
  const store = new MemoryBackend();
  const restore = installBackend(store);
  const path = 'workspace/agent-editor/AGENTS.md';
  try {
    const first = useMemoryOpfs();
    await writePathText(path, 'original', { internal: true });
    await syncNow(OSS_SYNC_CONFIG);
    const second = useMemoryOpfs();
    await syncNow(OSS_SYNC_CONFIG);
    await writePathText(path, 'my edit', { internal: true });
    useMemoryOpfs(first);
    for (const text of ['another edit', 'original']) {
      await writePathText(path, text, { internal: true });
      await syncNow(OSS_SYNC_CONFIG);
    }
    useMemoryOpfs(second);
    assert.equal((await pullSync(OSS_SYNC_CONFIG)).conflicts, 0);
    assert.equal(await readPathText(path), 'my edit');
    const { pulled, pushed } = await syncNow(OSS_SYNC_CONFIG);
    assert.equal(pulled.conflicts + pushed.conflicts, 0);
    assert.equal(pushed.uploaded, 1);
    useMemoryOpfs(first);
    await syncNow(OSS_SYNC_CONFIG);
    assert.equal(await readPathText(path), 'my edit');
  } finally { restore(); }
});

test('an OSS directory deletion also masks previously cloud-only session chunks', async () => {
  const store = new MemoryBackend();
  const restore = installBackend(store);
  const settings = { ...OSS_SYNC_CONFIG, enabled: true, sessionArchive: { enabled: true, days: 0 } };
  const folder = 'sessions/archived';
  const chunk = `${folder}/c0000.json.gz`;
  try {
    const writer = useMemoryOpfs();
    await config.init();
    await config.set('sync', settings);
    const messages = Array.from({ length: 208 }, (_, i) => ({ id: String(i), content: String(i) }));
    for (const text of ['first', 'second']) {
      messages[0].content = text;
      await saveSessions([{ id: 'archived', messages }]);
      await syncNow(settings);
    }
    const reader = useMemoryOpfs();
    await pullSync(settings);
    const before = JSON.parse(await readPathText('.sync/state.json')).files[chunk];
    assert.ok(before.cloud);
    assert.equal(before.remoteRevision, 2);
    useMemoryOpfs(writer);
    await __syncInternals.rememberDeletedPaths([folder], settings);
    await syncNow(settings);
    useMemoryOpfs(reader);
    store.resetRequests();
    for (let round = 0; round < 3; round++) {
      const { pulled, pushed } = await syncNow(settings);
      assert.equal(pulled.conflicts + pushed.conflicts, 0);
      const after = JSON.parse(await readPathText('.sync/state.json')).files[chunk];
      assert.equal(after.remoteDeleted, true);
      assert.equal(after.cloud, undefined);
    }
    assert.equal(store.count('getBytes', before.cloud.objectKey), 0);
    assert.equal(store.count('putJson'), 0);
  } finally { restore(); }
});

for (const destination of [SYNC_CONFIG, OSS_SYNC_CONFIG]) {
  test(`${destination.providerPreset} cleanup retains active snapshots, merge bases and recent history`, async () => {
    useMemoryOpfs();
    const backend = new MemoryBackend();
    const restore = installBackend(backend);
    const disabled = { ...destination, cleanupRetentionDays: 0 };
    const path = 'sessions/retention.json';
    const yjs = (digit) => objectKey(destination, __syncInternals.yjsPath(path, digit.repeat(64)));
    const old = yjs('a');
    const recent = yjs('b');
    const missingDate = yjs('c');
    const raw = objectKey(destination, `objects/by-hash/dd/${'d'.repeat(64)}`);
    const prefix = objectKey(destination, 'yjs/by-hash') + '/';
    const uploadedAt = Date.now();
    const list = backend.list.bind(backend);
    backend.list = async (...args) => (await list(...args)).map((item) => ({
      ...item,
      lastModified: item.key === missingDate ? null
        : new Date(uploadedAt - (item.key === recent ? 14 : 40) * 86400000),
    }));
    try {
      for (const key of [old, recent, missingDate, raw]) await backend.putBytes(key, 'data');
      for (const content of ['one', 'two']) {
        await writePathText(path, JSON.stringify([{ role: 'user', content }]), { internal: true });
        await syncNow(disabled);
      }
      assert.equal(backend.count('list', prefix), 0);
      const manifestKey = [...backend.objects.keys()].find((key) => (
        key.includes('/manifests/') || key.endsWith('/manifest.v3.json')
      ));
      const { yjsKey, baseYjsKey } = backend.json(manifestKey).files[path];
      assert.ok(yjsKey && baseYjsKey && yjsKey !== baseYjsKey);
      const result = await syncNow(destination);
      assert.equal(result.pushed.cleaned, 1);
      assert.equal(backend.objects.has(old), false);
      for (const key of [recent, missingDate, raw, baseYjsKey, yjsKey]) assert.ok(backend.objects.has(key));
      backend.resetRequests();
      await syncNow(destination);
      assert.equal(backend.count('list', prefix), 0);
      if (destination === SYNC_CONFIG) {
        const manifest = backend.json(manifestKey);
        manifest.snapshotCleanup.until = Date.now() - 1000;
        backend.setJson(manifestKey, manifest);
      }
      await syncNow({ ...destination, cleanupRetentionDays: 7 });
      assert.equal(backend.objects.has(recent), false);
      assert.ok(backend.objects.has(baseYjsKey));
    } finally {
      restore();
    }
  });
}
