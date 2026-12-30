import assert from 'node:assert/strict';
import test from 'node:test';
import { CLEANUP_RETENTION_DAYS, normalizeCleanupRetentionDays, cleanSnapshots, checkCleanupNotices } from './syncCleanup.js';

test('legacy and invalid cleanup settings default to 30 days without disabling cleanup', () => {
  for (const value of [undefined, null, '', ' ', false, [], -1, 7.5, 8, '7 days']) {
    assert.equal(normalizeCleanupRetentionDays(value), 30);
  }
});

test('cleanup options round-trip as integers, including zero for off', () => {
  assert.deepEqual(CLEANUP_RETENTION_DAYS, [7, 14, 30, 60, 90, 0]);
  for (const days of CLEANUP_RETENTION_DAYS) {
    assert.equal(normalizeCleanupRetentionDays(days), days);
    assert.equal(normalizeCleanupRetentionDays(String(days)), days);
  }
});

const now = Date.UTC(2026, 10, 1);
const prefix = 'cherry-agent/yjs/by-hash/';
const snapshot = (number) => {
  const hash = number.toString(16).padStart(64, '0');
  return { key: `${prefix}${hash.slice(0, 2)}/${hash}.bin`, size: 100, etag: 'abc',
    lastModified: new Date(now - 30 * 86_400_000) };
};

function sweep(items, options = {}) {
  const deleted = [];
  const state = {};
  return cleanSnapshots({
    backend: { list: async () => items, delete: async () => {} },
    state, days: 30, prefix, protectedKeys: new Set(), unchanged: async () => true,
    remove: async (group) => deleted.push(...group), now, ...options,
  }).then((count) => ({ count, deleted, state }));
}

test('only canonical keys in the correct hash directory with valid metadata can be removed', async () => {
  const item = snapshot(1);
  const items = [item, { ...snapshot(3), lastModified: null }, { ...snapshot(4), etag: null },
    { ...snapshot(5), lastModified: new Date(+item.lastModified + 1) },
    { ...item, key: item.key.replace('/00/', '/ff/') },
    { ...item, key: item.key.replace('cherry-agent/', 'tenant/') },
    { ...item, key: item.key + '.bak' }, snapshot(2)];
  const res = await sweep(items, { protectedKeys: new Set([snapshot(2).key]) });
  assert.deepEqual(res.deleted, [item]);
});

test('skip objects re-uploaded with the same ETag, and stop on a new manifest between batches', async () => {
  const items = Array.from({ length: 80 }, (_, i) => snapshot(i));
  let checks = 0;
  let scans = 0;
  const result = await sweep(items, {
    backend: { delete: async () => {}, list: async () => ++scans === 1 ? items : [
      { ...items[0], lastModified: new Date(now) }, { ...items[1], etag: 'changed' }, ...items.slice(2),
    ] },
    unchanged: async () => ++checks <= 2,
  });
  assert.deepEqual(result.deleted, items.slice(2, 34));
});

test('large backlogs drain in bounded batches, unsafe or expired sweeps stop', async () => {
  const items = Array.from({ length: 300 }, (_, i) => snapshot(i));
  const batch = await sweep(items);
  assert.equal(batch.count, 256);
  assert.equal(batch.state.snapshotCleanup.next, now + 60_000);
  assert.equal((await sweep(items, { announce: async () => () => false })).count, 0);
  assert.equal((await sweep(items, { unchanged: async () => false })).count, 0);
  await assert.rejects(sweep(Array(100000)), /limit/);
});

test('in-flight shard publications cannot resurrect hashes covered by concurrent deletion', async () => {
  const directory = 'notices/';
  const backend = {
    list: async () => [{ key: `${directory}gc-0123456789abcdef.json`, lastModified: new Date() }],
    getJsonWithMetadata: async () => ({ data: { hashes: [snapshot(1).key.slice(-68, -4)] } }),
  };
  await assert.rejects(checkCleanupNotices(backend, directory, [snapshot(1).key], Date.now()), /overlaps/);
  await checkCleanupNotices(backend, directory, [snapshot(2).key], Date.now());
});
