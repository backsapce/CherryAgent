export const CLEANUP_RETENTION_DAYS = [7, 14, 30, 60, 90, 0];

export function normalizeCleanupRetentionDays(value) {
  const days = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return CLEANUP_RETENTION_DAYS.includes(days) ? days : 30;
}

const DAY = 86_400_000;
const BATCH_SIZE = 256;
const LIST_LIMIT = 100_000;

function modified(item) {
  return item.lastModified instanceof Date ? item.lastModified.getTime() : NaN;
}

// Only immutable Yjs snapshots belong to this collector. Do not follow paths
// supplied by sync state, manifests, or a listing outside the exact namespace.
function eligibleSnapshots(items, prefix, protectedKeys, cutoff) {
  return items.filter((item) => {
    const { key, etag } = item;
    if (!key?.startsWith(prefix) || !etag || !Number.isSafeInteger(item.size) || item.size < 0 || protectedKeys.has(key)) return false;
    const match = /^([0-9a-f]{2})\/([0-9a-f]{64})\.bin$/.exec(key.slice(prefix.length));
    return match && match[2].startsWith(match[1]) && modified(item) > 0 && modified(item) <= cutoff;
  }).sort((a, b) => modified(a) - modified(b));
}

export async function cleanSnapshots({
  backend, state, days, prefix, protectedKeys, unchanged, announce, remove, now = Date.now(),
}) {
  if (!days || !backend.list || !backend.delete) return 0;
  // Permission failures must not turn every auto-sync into another full scan.
  state.snapshotCleanup = { days, next: now + 3_600_000 };
  const list = async () => {
    const items = await backend.list(prefix, { maxObjects: LIST_LIMIT });
    if (items.length >= LIST_LIMIT) throw new Error('Yjs cleanup listing reached the safety limit');
    return items;
  };
  const candidates = eligibleSnapshots(await list(), prefix, protectedKeys, now - days * DAY);
  if (!candidates.length) {
    state.snapshotCleanup.next = now + DAY;
    return 0;
  }
  if (!await unchanged()) return 0;
  // Re-uploading identical content can preserve its ETag but refresh its date.
  const valid = announce ? await announce(candidates.slice(0, BATCH_SIZE)) : () => true;
  const latest = new Map((await list()).map((item) => [item.key, item]));
  const batch = candidates.slice(0, BATCH_SIZE).filter((item) => {
    const current = latest.get(item.key);
    return current && current.etag === item.etag && current.size === item.size
      && modified(current) === modified(item);
  });
  let cleaned = 0;
  for (let i = 0; i < batch.length; i += 32) {
    if (!await unchanged() || !valid()) return cleaned;
    const group = batch.slice(i, i + 32);
    await remove(group);
    cleaned += group.length;
  }
  state.snapshotCleanup.next = now + (cleaned === candidates.length ? DAY : 60_000);
  return cleaned;
}

// A writer can PUT the same bytes between LIST and DELETE. ETags alone cannot
// distinguish that race. Publish the candidate hashes *before* the second LIST.
// Writers check these notices after uploading and before publishing a shard.
// Keep a notice past completion so even a suspended writer sees the overlap.
const NOTICE_TTL = DAY;
export const SWEEP_WINDOW = 5 * 60_000;
const NOTICE_LIMIT = 4096;

async function notices(backend, directory) {
  const items = await backend.list(directory, { maxObjects: NOTICE_LIMIT });
  if (items.length >= NOTICE_LIMIT) throw new Error('Too many concurrent cleanup notices');
  return items.filter(({ key }) => key.startsWith(directory)
    && /^gc-[a-f0-9]{16}\.json$/.test(key.slice(directory.length)));
}

export async function announceCleanup(backend, directory, id, items) {
  for (const item of await notices(backend, directory)) {
    if (modified(item) > 0 && modified(item) < Date.now() - NOTICE_TTL) {
      await backend.delete(item.key);
    }
  }
  const now = Date.now();
  const key = `${directory}gc-${id}.json`;
  await backend.putJson(key, { hashes: items.map((item) => item.key.slice(-68, -4)) });
  return () => Date.now() - now < SWEEP_WINDOW;
}

export async function checkCleanupNotices(backend, directory, references, startedAt) {
  const hashes = snapshotHashes(references);
  if (!hashes.size) return;
  const now = Date.now();
  if (now - startedAt > NOTICE_TTL / 2) throw new Error('Sync snapshot expired. Run sync again.');
  for (const item of await notices(backend, directory)) {
    // A refresh that started after the entire deletion window is safe. Allow
    // for object stores rounding last-modified dates to whole seconds.
    if (modified(item) + SWEEP_WINDOW + 1000 < startedAt) continue;
    const notice = await backend.getJsonWithMetadata(item.key, null, { maxBytes: 32 * 1024 });
    assertNoCleanupOverlap(notice.data, hashes);
  }
}

export function assertNoCleanupOverlap(notice, hashes) {
  if (!Array.isArray(notice?.hashes) || notice.hashes.some((hash) => hashes.has(hash))) {
    throw new Error('Yjs cleanup overlaps this upload. Sync again in five minutes.');
  }
}

export function snapshotHashes(references) {
  const hashes = new Set();
  for (const key of references) {
    if (key.endsWith('.bin')) hashes.add(key.slice(-68, -4));
  }
  return hashes;
}
