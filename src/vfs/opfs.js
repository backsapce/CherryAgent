/**
 * OPFS-based Virtual File System for Cherry Agent
 * Uses the Origin Private File System to persist data in the browser.
 */

import JSZip from 'jszip';
import yaml from 'js-yaml';
import { getWorkspaceDirName } from '../agents/agents.js';
import {
  immutableSessionData,
  incompleteSessionViews,
  isImmutableSessionData,
  reconcileSessionRecoveryJournal,
  snapshotSessions,
  sessionCreatedAt,
} from '../sessionRefresh.js';
import { gzipSupported, gzipText, gunzipText } from './compression.js';
import {
  chunkFileName,
  formatHotFileBody,
  mergeArchivedView,
  parseChunkFileName,
  parseHotFileBody,
  planSessionArchive,
} from './sessionArchive.js';
import {
  compressSessionBody,
  expandSessionBody,
  isCompressedSessionBody,
  normalizeSessionCompression,
} from './sessionCompression.js';
import { addCloudFiles, cloudSessionId } from '../sync/sessionCloud.js';
import { ROOT_DIR } from './dataRoot.js';

const SYNC_DIR = '.sync';

export const ZIP_IMPORT_MAX_ENTRIES = 10_000;
export const ZIP_IMPORT_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const ZIP_IMPORT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const ZIP_IMPORT_MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
export const SESSION_RECOVERY_MAX_BYTES = 64 * 1024 * 1024;
export const SESSION_RECOVERY_MAX_SESSIONS = 20_000;
export const SESSION_RECOVERY_MAX_MESSAGES = 200_000;
const ZIP_IMPORT_MAX_PATH_BYTES = 4096;
const ZIP_IMPORT_MAX_SEGMENT_BYTES = 255;
const ZIP_IMPORT_MAX_PATH_DEPTH = 64;

export class ZipImportValidationError extends Error {
  constructor(code, message, path = null) {
    super(message);
    this.name = 'ZipImportValidationError';
    this.code = code;
    this.path = path;
  }
}

const syncHooks = new Set();
let sessionMetadataWriteSnapshot = null;
const sessionMessageWriteSnapshots = new Map();
const cloudSessionViews = new WeakMap();
let sessionWriteCacheRoot = null;
const agentWorkspaceMutationQueues = new Map();

function withAgentWorkspaceMutation(agentId, scope, operation) {
  const key = JSON.stringify([agentId || null, scope]);
  const previous = agentWorkspaceMutationQueues.get(key) || Promise.resolve();
  const task = previous.then(operation);
  const settled = task.catch(() => {});
  agentWorkspaceMutationQueues.set(key, settled);
  settled.finally(() => {
    if (agentWorkspaceMutationQueues.get(key) === settled) {
      agentWorkspaceMutationQueues.delete(key);
    }
  });
  return task;
}

// Ordinary session saves and cloud eviction share the same cross-tab lock.
// The cloud transaction holds the sync lock first and never awaits a save.
export function withSessionFileLock(id, operation) {
  const locks = globalThis.navigator?.locks;
  if (!locks?.request) return operation();
  return locks.request(`${ROOT_DIR}:session:${id}`, { mode: 'exclusive' }, operation);
}

async function ensureSessionWriteCacheRoot(root) {
  let sameRoot = root === sessionWriteCacheRoot;
  if (!sameRoot && root?.isSameEntry && sessionWriteCacheRoot) {
    try { sameRoot = await root.isSameEntry(sessionWriteCacheRoot); } catch { /* reset below */ }
  }
  if (!sameRoot) {
    sessionMetadataWriteSnapshot = null;
    sessionMessageWriteSnapshots.clear();
  }
  sessionWriteCacheRoot = root;
}

// ─── Core Helpers ─────────────────────────────────────────────────────────────

function pathParts(path) {
  return String(path || '').split('/').filter(Boolean);
}

function normalizeLocalPath(path) {
  return pathParts(path).join('/');
}

export function normalizeWorkspaceRelativePath(path, options = {}) {
  const rawPath = String(path || '').trim().replace(/\\/g, '/');
  if (rawPath.includes('\0')) {
    throw new Error('Path contains invalid characters');
  }
  if (rawPath.startsWith('/') || /^[A-Za-z]:\//.test(rawPath)) {
    throw new Error('Path must be relative to the agent workspace');
  }

  const parts = rawPath.split('/').filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..')) {
    throw new Error('Path cannot leave the agent workspace');
  }

  const normalizedPath = parts.join('/');
  if (!options.allowEmpty && !normalizedPath) {
    throw new Error('Path is required');
  }
  return normalizedPath;
}

function isInternalSyncPath(path) {
  return normalizeLocalPath(path).split('/')[0] === SYNC_DIR;
}

export function registerOpfsSyncHook(fn) {
  syncHooks.add(fn);
  return () => syncHooks.delete(fn);
}

function invalidateSessionWriteSnapshot(path) {
  if (path === 'session.json') sessionMetadataWriteSnapshot = null;
  if (path === 'sessions') sessionMessageWriteSnapshots.clear();
  const match = /^sessions\/([^/]+)\.json$/.exec(path)
    || /^sessions\/([^/]+)(?:\/c\d{4,}\.json\.gz)?$/.exec(path);
  if (match) sessionMessageWriteSnapshots.delete(match[1]);
}

export function notifyOpfsMutation(paths, type = 'write') {
  const changedPaths = [...new Set(
    (Array.isArray(paths) ? paths : [paths])
      .map(normalizeLocalPath)
      .filter((path) => path && !isInternalSyncPath(path))
  )];
  if (changedPaths.length === 0) return;

  for (const path of changedPaths) invalidateSessionWriteSnapshot(path);

  const event = { type, paths: changedPaths, at: Date.now() };
  for (const fn of syncHooks) {
    try { fn(event); } catch (err) { console.warn('OPFS sync hook failed:', err); }
  }
}

// Resolving a path through the File System Access API costs one IPC round
// trip per path segment (plus two for the root), which dominates workloads
// that touch thousands of paths in a row such as sync's scan and reconcile
// loops on mobile. Inside a `withDirectoryHandleCache()` scope, directory
// handles that were resolved or created are reused; every entry removal
// clears the cache so a directory that is deleted and recreated is never
// reached through a stale handle. Outside a scope every lookup stays live.
const directoryHandleCache = new Map();
let directoryHandleCacheDepth = 0;

export async function withDirectoryHandleCache(operation) {
  directoryHandleCacheDepth += 1;
  try {
    return await operation();
  } finally {
    directoryHandleCacheDepth -= 1;
    if (directoryHandleCacheDepth === 0) directoryHandleCache.clear();
  }
}

async function resolveDirectoryHandle(cacheKey, resolve) {
  if (directoryHandleCacheDepth === 0) return resolve();
  const cached = directoryHandleCache.get(cacheKey);
  if (cached) return cached;
  const handle = await resolve();
  directoryHandleCache.set(cacheKey, handle);
  return handle;
}

async function removeDirectoryEntry(dirHandle, name, options) {
  try {
    return await dirHandle.removeEntry(name, options);
  } finally {
    // Removals may invalidate any cached handle below (or at) this directory.
    directoryHandleCache.clear();
  }
}

/**
 * Get the root directory handle for the application.
 */
export async function getRootDir() {
  return resolveDirectoryHandle('', async () => {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(ROOT_DIR, { create: true });
  });
}

/**
 * Get a directory handle by path (creates if not exists).
 * @param {string[]} pathParts - Array of directory names
 * @returns {Promise<FileSystemDirectoryHandle>}
 */
export async function getDirectory(...pathParts) {
  return resolveDirectoryPath(pathParts, { create: true });
}

async function getExistingDirectory(...pathParts) {
  return resolveDirectoryPath(pathParts);
}

async function resolveDirectoryPath(pathParts, options = {}) {
  let dir = await getRootDir();
  let cacheKey = '';
  for (const part of pathParts) {
    const parent = dir;
    cacheKey = `${cacheKey}/${part}`;
    dir = await resolveDirectoryHandle(cacheKey, () => parent.getDirectoryHandle(part, options));
  }
  return dir;
}

/**
 * Whether a file exists at a path, without reading its content. Resolving
 * only the handle keeps this at one round trip per path segment on mobile.
 */
export async function pathFileExists(localPath, { nonEmpty = false } = {}) {
  const parts = pathParts(localPath);
  const filename = parts.pop();
  let dir;
  try {
    dir = parts.length > 0 ? await getExistingDirectory(...parts) : await getRootDir();
    const handle = await dir.getFileHandle(filename);
    return !nonEmpty || (await handle.getFile()).size > 0;
  } catch (error) {
    if (isMissingFileSystemEntry(error) || isNotAFileError(error)) return false;
    throw error;
  }
}

/**
 * Read a JSON file from a directory.
 * @param {FileSystemDirectoryHandle} dirHandle
 * @param {string} filename
 * @returns {Promise<any>}
 */
async function readJSON(dirHandle, filename) {
  let fileHandle;
  try {
    fileHandle = await dirHandle.getFileHandle(filename);
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return null;
    throw error;
  }
  const file = await fileHandle.getFile();
  const text = await file.text();
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${filename} contains invalid JSON`, { cause: error });
  }
}

function isMissingFileSystemEntry(error) {
  return error?.name === 'NotFoundError'
    || /(?:file|entry|directory) not found/i.test(String(error?.message || ''));
}

function isNotAFileError(error) {
  return error?.name === 'TypeMismatchError'
    || /(?:is not a file|not a file|is a directory)/i.test(String(error?.message || ''));
}

function isDirectoryNotEmptyError(error) {
  return error?.name === 'InvalidModificationError'
    || /(?:not empty|contains entries|has children)/i.test(String(error?.message || ''));
}

const MISSING_SESSION_JSON = Symbol('missing-session-json');
const EMPTY_SESSION_JSON = Symbol('empty-session-json');

async function readSessionJSON(dirHandle, filename) {
  let fileHandle;
  try {
    fileHandle = await dirHandle.getFileHandle(filename);
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return MISSING_SESSION_JSON;
    throw error;
  }
  const file = await fileHandle.getFile();
  // OPFS creates an empty destination before the first writable closes.
  // An interrupted creation must not shadow a verified cloud copy or be
  // mistaken for an intentionally empty conversation (serialized as []).
  if (file.size === 0) return EMPTY_SESSION_JSON;
  const text = await file.text();
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Session storage contains invalid JSON in ${filename}`, { cause: error });
  }
}

/**
 * Write data as JSON to a file.
 * @param {FileSystemDirectoryHandle} dirHandle
 * @param {string} filename
 * @param {any} data
 */
async function writeJSON(dirHandle, filename, data, options = {}) {
  return writeSerializedJSON(dirHandle, filename, JSON.stringify(data, null, 2), options);
}

async function writeSerializedJSON(dirHandle, filename, serialized, options = {}) {
  const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(serialized);
    await writable.close();
  } catch (error) {
    try { await writable.abort?.(); } catch { /* preserve the original error */ }
    throw error;
  }
  if (!options.internal) notifyOpfsMutation(options.localPath || filename, 'write');
}

/**
 * Read a file as text.
 * @param {FileSystemDirectoryHandle} dirHandle
 * @param {string} filename
 * @returns {Promise<string|null>}
 */
export async function readText(dirHandle, filename) {
  try {
    const fileHandle = await dirHandle.getFileHandle(filename);
    const file = await fileHandle.getFile();
    return await file.text();
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return null;
    throw error;
  }
}

/**
 * Write text to a file.
 * @param {FileSystemDirectoryHandle} dirHandle
 * @param {string} filename
 * @param {string|Blob} content
 */
export async function writeText(dirHandle, filename, content, options = {}) {
  const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(content);
    await writable.close();
  } catch (error) {
    try { await writable.abort?.(); } catch { /* preserve the original error */ }
    throw error;
  }
  if (!options.internal) notifyOpfsMutation(options.localPath || filename, 'write');
  else if (options.localPath) invalidateSessionWriteSnapshot(normalizeLocalPath(options.localPath));
}

export async function readPathBlob(localPath) {
  const parts = pathParts(localPath);
  const filename = parts.pop();
  const dir = parts.length > 0 ? await getExistingDirectory(...parts) : await getRootDir();
  const fileHandle = await dir.getFileHandle(filename);
  return fileHandle.getFile();
}

export async function readPathText(localPath) {
  const file = await readPathBlob(localPath);
  return file.text();
}

export async function readPathBytes(localPath) {
  const file = await readPathBlob(localPath);
  return new Uint8Array(await file.arrayBuffer());
}

export async function writePathBlob(localPath, content, options = {}) {
  const parts = pathParts(localPath);
  const filename = parts.pop();
  const dir = parts.length > 0 ? await getDirectory(...parts) : await getRootDir();
  await writeText(dir, filename, content, { ...options, localPath });
}

export async function writePathText(localPath, content, options = {}) {
  await writePathBlob(localPath, content, options);
}

export async function writePathBytes(localPath, bytes, options = {}) {
  await writePathBlob(localPath, bytes, options);
}

export async function deletePath(localPath, options = {}) {
  const parts = pathParts(localPath);
  const filename = parts.pop();
  if (!filename) return;
  try {
    const dir = parts.length > 0 ? await getExistingDirectory(...parts) : await getRootDir();
    await removeDirectoryEntry(dir, filename, { recursive: true });
    if (options.internal) invalidateSessionWriteSnapshot(normalizeLocalPath(localPath));
    else notifyOpfsMutation(localPath, 'delete');
    return true;
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return false;
    throw error;
  }
}

/**
 * Idempotently remove a file or empty directory without ever deleting
 * descendants. This is the safe final step after sync has verified a file
 * snapshot: if another writer replaces it with a populated directory, OPFS
 * rejects the removal and the caller can treat the shape change as a conflict.
 */
export async function deletePathNonRecursive(localPath, options = {}) {
  const parts = pathParts(localPath);
  const filename = parts.pop();
  if (!filename) return false;
  let dir;
  try {
    dir = parts.length > 0 ? await getExistingDirectory(...parts) : await getRootDir();
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return true;
    throw error;
  }
  try {
    // Deliberately omit `recursive`: a concurrent file-to-directory change
    // with new descendants must never turn a sync deletion into data loss.
    await removeDirectoryEntry(dir, filename);
    if (options.internal && options.preserveSessionView) return true;
    if (options.internal) invalidateSessionWriteSnapshot(normalizeLocalPath(localPath));
    else notifyOpfsMutation(localPath, 'delete');
    return true;
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return true;
    if (isDirectoryNotEmptyError(error)) return false;
    throw error;
  }
}

async function removeDirectoryTreeIfEmpty(parent, name) {
  let directory;
  try {
    directory = await parent.getDirectoryHandle(name);
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return true;
    throw error;
  }
  for (const entry of await listEntries(directory)) {
    if (entry.kind !== 'directory') return false;
    if (!(await removeDirectoryTreeIfEmpty(directory, entry.name))) return false;
  }
  try {
    // Deliberately omit `recursive`. If a writer creates a descendant after
    // the scan, OPFS rejects this removal instead of deleting new user data.
    await removeDirectoryEntry(parent, name);
    return true;
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return true;
    if (isDirectoryNotEmptyError(error)) return false;
    throw error;
  }
}

export async function deleteEmptyPathTree(localPath, options = {}) {
  const parts = pathParts(localPath);
  const name = parts.pop();
  if (!name) return false;
  let parent;
  try {
    parent = parts.length > 0 ? await getExistingDirectory(...parts) : await getRootDir();
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return true;
    throw error;
  }
  const removed = await removeDirectoryTreeIfEmpty(parent, name);
  if (removed) {
    if (options.internal) invalidateSessionWriteSnapshot(normalizeLocalPath(localPath));
    else notifyOpfsMutation(localPath, 'delete');
  }
  return removed;
}

export async function hashBlob(blob) {
  return hashBytes(await blob.arrayBuffer());
}

async function hashBytes(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function listOpfsFiles(options = {}) {
  const root = await getRootDir();
  const files = [];

  async function walk(dir, prefix = '') {
    const fileTasks = [];
    const dirTasks = [];
    // Iterate the directory directly: the iterator already yields handles, so
    // each file costs one getFile() round trip instead of a lookup plus one.
    for await (const [name, handle] of dir) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (!options.includeSync && isInternalSyncPath(path)) continue;
      if (handle.kind === 'directory') {
        // Recurse subdirectories concurrently. Each branch pushes its own
        // results, so the only ordering guarantee is that a directory's
        // direct files precede its descendants' files; all callers consume
        // the list as a set, never depending on traversal order.
        dirTasks.push(walk(handle, path));
      } else {
        // getFile() returns a lazy File reference (metadata only, no content
        // buffered), so reading many files concurrently stays memory-safe.
        fileTasks.push((async () => {
          const file = await handle.getFile();
          return { path, file, hash: options.hash ? await hashBlob(file) : null };
        })());
      }
    }
    const fileResults = await Promise.all(fileTasks);
    for (const { path, file, hash } of fileResults) {
      files.push({
        path,
        size: file.size,
        lastModified: file.lastModified,
        hash,
        ...(options.includeBlob ? { blob: file } : {}),
      });
    }
    await Promise.all(dirTasks);
  }

  await walk(root);
  return files;
}

export async function getOpfsDataStats(options = {}) {
  const files = await listOpfsFiles({ includeSync: true, ...options, hash: false });
  return {
    fileCount: files.length,
    totalBytes: files.reduce((total, file) => total + (Number(file.size) || 0), 0),
  };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function mergeByIdentity(localItems, incomingItems) {
  const merged = [...localItems];
  const indexByKey = new Map();

  merged.forEach((item, index) => {
    if (!isPlainObject(item)) return;
    const key = item.id ?? item.name ?? item.url;
    if (key != null) indexByKey.set(String(key), index);
  });

  for (const incomingItem of incomingItems) {
    if (isPlainObject(incomingItem)) {
      const key = incomingItem.id ?? incomingItem.name ?? incomingItem.url;
      const existingIndex = key != null ? indexByKey.get(String(key)) : undefined;
      if (existingIndex != null) {
        merged[existingIndex] = mergeData(merged[existingIndex], incomingItem);
        continue;
      }
    }

    const exists = merged.some((item) => JSON.stringify(item) === JSON.stringify(incomingItem));
    if (!exists) merged.push(incomingItem);
  }

  return merged;
}

function mergeData(localValue, incomingValue) {
  if (localValue == null) return incomingValue;
  if (incomingValue == null) return localValue;

  if (Array.isArray(localValue) && Array.isArray(incomingValue)) {
    return mergeByIdentity(localValue, incomingValue);
  }

  if (isPlainObject(localValue) && isPlainObject(incomingValue)) {
    const merged = { ...localValue };
    for (const [key, incomingChild] of Object.entries(incomingValue)) {
      merged[key] = mergeData(localValue[key], incomingChild);
    }
    return merged;
  }

  return localValue;
}

function isSessionBodyPath(path) {
  return /^(sessions|messages)\/[^/]+\.json$/.test(path);
}

/**
 * Zip/sync imports may arrive from a device whose session body was split into
 * an archive envelope. Merge at the message level and emit the historical
 * bare-array shape; any local chunks become stale and are pruned by the next
 * save, which re-plans the archive from the merged in-memory history.
 */
function sessionBodyMessagesForMerge(value) {
  if (Array.isArray(value)) return value;
  const body = value && typeof value === 'object' ? parseHotFileBody(value) : null;
  return body ? body.hotMessages : null;
}

function shouldMergeIncomingFile(path) {
  return [
    'config.yaml',
    'config.yml',
    'config.json',
    'session.json',
    'folders.json',
    'chat.json',
    'chats.json',
  ].includes(path) || /^(sessions|messages)\/[^/]+\.json$/.test(path);
}

function formatMergedFile(path, data) {
  if (path === 'config.yaml' || path === 'config.yml') {
    return yaml.dump(data, { lineWidth: 120, noRefs: true });
  }
  return JSON.stringify(data, null, 2);
}

function parseMergeableFile(path, text) {
  if (path === 'config.yaml' || path === 'config.yml') {
    try {
      return yaml.load(text) || {};
    } catch {
      return null;
    }
  }
  return parseJson(text);
}

/**
 * Merge incoming backup/sync content into existing content. The existing side
 * wins scalar conflicts; the incoming side contributes missing keys/items.
 */
export function mergeIncomingTextContent(existingText, incomingText, localPath) {
  const normalizedPath = (localPath || '').replace(/^\/+|\/+$/g, '');

  if (!shouldMergeIncomingFile(normalizedPath)) {
    return { content: incomingText, merged: false };
  }

  const incomingData = parseMergeableFile(normalizedPath, incomingText);
  if (incomingData == null) {
    return { content: incomingText, merged: false };
  }

  if (!existingText) {
    return { content: formatMergedFile(normalizedPath, incomingData), merged: false };
  }

  const localData = parseMergeableFile(normalizedPath, existingText);
  if (localData == null) {
    return { content: incomingText, merged: false };
  }

  if (isSessionBodyPath(normalizedPath)) {
    const localMessages = sessionBodyMessagesForMerge(localData);
    const incomingMessages = sessionBodyMessagesForMerge(incomingData);
    if (localMessages && incomingMessages) {
      return {
        content: formatMergedFile(normalizedPath, mergeByIdentity(localMessages, incomingMessages)),
        merged: true,
      };
    }
  }

  return {
    content: formatMergedFile(normalizedPath, mergeData(localData, incomingData)),
    merged: true,
  };
}

/**
 * Session-body imports merge against the local file. When that local file is
 * an archive envelope, its sealed chunks hold history that the envelope text
 * alone does not carry: expand it to the full message list first so a merge
 * can never silently drop archived local history.
 */
async function expandLocalSessionBodyText(filename, stored) {
  const parsed = await expandSessionBody(stored);
  const body = parseHotFileBody(parsed);
  if (!body?.chunks.length) return JSON.stringify(parsed);
  const id = String(filename).replace(/\.json$/, '');
  const { payloads, missing } = await loadArchiveChunks(id, body.chunks);
  if (missing.length) throw new Error(`Incomplete session during import: ${id}`);
  return JSON.stringify(mergeArchivedView(payloads, body.hotMessages));
}

/**
 * Write incoming backup/sync content. Known structured data files are merged
 * instead of overwritten so local config, sessions, and messages are preserved.
 */
export async function writeIncomingText(dirHandle, filename, content, localPath, options = {}) {
  const path = (localPath || filename).replace(/^\/+|\/+$/g, '');
  let existingText = await readText(dirHandle, filename);
  if (existingText == null && isSessionBodyPath(path)) {
    existingText = await (await cloudBlob(path))?.text();
  }
  const stored = existingText && isSessionBodyPath(path) ? parseJson(existingText) : null;
  if (isPlainObject(stored)) existingText = await expandLocalSessionBodyText(filename, stored);
  const result = mergeIncomingTextContent(existingText, content, path);
  if (isCompressedSessionBody(stored)) {
    result.content = JSON.stringify(await compressSessionBody(JSON.parse(result.content)));
  }
  await writeText(dirHandle, filename, result.content, {
    ...options,
    localPath: localPath || filename,
  });
  return { merged: result.merged };
}

/**
 * Delete a file from a directory.
 * @param {FileSystemDirectoryHandle} dirHandle
 * @param {string} filename
 */
export async function deleteEntry(dirHandle, filename) {
  try {
    await removeDirectoryEntry(dirHandle, filename);
    return true;
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return false;
    throw error;
  }
}

/**
 * List all entries in a directory.
 * @param {FileSystemDirectoryHandle} dirHandle
 * @returns {Promise<Array<{name: string, kind: 'file'|'directory'}>>}
 */
export async function listEntries(dirHandle) {
  const entries = [];
  for await (const [name, handle] of dirHandle) {
    entries.push({ name, kind: handle.kind });
  }
  return entries;
}

// ─── Session Operations ───────────────────────────────────────────────────────

const SESSION_FILE = 'session.json';
const FOLDERS_FILE = 'folders.json';
const LEGACY_CONVERSATION_FILES = ['chats.json', 'chat.json'];
const SESSIONS_DIR = 'sessions';
const LEGACY_MESSAGES_DIR = 'messages';
const SESSION_INDEX_FILES = new Set([SESSION_FILE, ...LEGACY_CONVERSATION_FILES]);
const MAX_SESSION_ID_BYTES = 250; // Leave room for the ".json" suffix in a 255-byte name.
const SESSION_RECOVERY_FILE = `${SYNC_DIR}/session-recovery.json`;

function sessionRecoveryError(reason, cause = undefined) {
  const error = new Error(`Session recovery journal is invalid: ${reason}`, { cause });
  error.code = 'INVALID_SESSION_JOURNAL';
  return error;
}

function validateRecoverySessionId(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return null;
  const id = String(value);
  if (
    !id
    || id !== id.trim()
    || id === '.'
    || id === '..'
    || id.includes('/')
    || id.includes('\\')
    || hasControlCharacter(id)
    || new TextEncoder().encode(id).byteLength > MAX_SESSION_ID_BYTES
  ) return null;
  return id;
}

function validateRecoverySessions(sessions, label) {
  if (!Array.isArray(sessions)) {
    throw sessionRecoveryError(`${label} must be an array`);
  }
  if (sessions.length > SESSION_RECOVERY_MAX_SESSIONS) {
    throw sessionRecoveryError(
      `${label} exceeds the ${SESSION_RECOVERY_MAX_SESSIONS}-session limit`
    );
  }
  const ids = new Set();
  let messageCount = 0;
  for (const session of sessions) {
    if (!isPlainObject(session)) {
      throw sessionRecoveryError(`${label} contains a non-object session`);
    }
    const id = validateRecoverySessionId(session.id);
    if (id == null) throw sessionRecoveryError(`${label} contains an unsafe session id`);
    if (ids.has(id)) throw sessionRecoveryError(`${label} contains a duplicate session id`);
    ids.add(id);
    // A missing messages property is a metadata-only session. Session bodies
    // are loaded lazily, so checkpoints must preserve that distinction from
    // an explicitly empty conversation.
    if (session.messages !== undefined && !Array.isArray(session.messages)) {
      throw sessionRecoveryError(`${label} contains an invalid message array`);
    }
    if (session.messages?.some((message) => !isPlainObject(message))) {
      throw sessionRecoveryError(`${label} contains a non-object message`);
    }
    messageCount += session.messages?.length || 0;
    if (messageCount > SESSION_RECOVERY_MAX_MESSAGES) {
      throw sessionRecoveryError(
        `${label} exceeds the ${SESSION_RECOVERY_MAX_MESSAGES}-message limit`
      );
    }
  }
}

function emptySessionFileError(path) {
  return Object.assign(new Error(`Session storage is empty in ${path}`), { code: 'EMPTY_SESSION_FILE', path });
}

// Startup recovery may only fill an interrupted first write. Re-open the
// original handle without create, and recheck under the writable lock in
// case another tab completed the file while the cloud payload was in flight.
export async function fillEmptySessionFile(path, data) {
  if (path === SESSION_FILE) {
    validateRecoverySessions(data, 'index');
  } else if (!isSessionBodyPath(path) || !parseHotFileBody(await expandSessionBody(data))) {
    throw new Error('Invalid session recovery file');
  }
  const parts = pathParts(path);
  const name = parts.pop();
  const dir = parts.length ? await getExistingDirectory(...parts) : await getRootDir();
  const handle = await dir.getFileHandle(name);
  const writable = await handle.createWritable({ mode: 'exclusive' });
  try {
    if ((await handle.getFile()).size !== 0) throw new Error('Session file changed during recovery');
    await writable.write(JSON.stringify(data, null, 2));
    await writable.close();
    invalidateSessionWriteSnapshot(path);
  } catch (error) {
    try { await writable.abort?.(); } catch { /* preserve the original error */ }
    throw error;
  }
}

async function loadSessionIndex(root) {
  let sessions = await readSessionJSON(root, SESSION_FILE);
  if (sessions === EMPTY_SESSION_JSON) throw emptySessionFileError(SESSION_FILE);
  const loadedPrimaryIndex = sessions !== MISSING_SESSION_JSON;
  if (sessions === MISSING_SESSION_JSON) {
    for (const legacyFile of LEGACY_CONVERSATION_FILES) {
      sessions = await readSessionJSON(root, legacyFile);
      if (sessions !== MISSING_SESSION_JSON) break;
    }
  }
  if (sessions === MISSING_SESSION_JSON) sessions = [];
  if (!Array.isArray(sessions)) {
    throw new Error(`${SESSION_FILE} must contain a JSON array`);
  }
  for (const session of sessions) {
    if (session?.id == null) {
      throw new Error(`${SESSION_FILE} contains a session without an id`);
    }
  }
  return { sessions, loadedPrimaryIndex };
}

/** Load only list metadata. Message bodies remain in OPFS until selected. */
export async function loadSessionMetadata() {
  const root = await getRootDir();
  await ensureSessionWriteCacheRoot(root);
  const { sessions, loadedPrimaryIndex } = await loadSessionIndex(root);
  sessionMetadataWriteSnapshot = loadedPrimaryIndex ? JSON.stringify(sessions) : null;
  return sessions;
}

// Compress one body at a time, including sessions never hydrated by React.
// Reopen the original handle for the commit so a concurrent deletion cannot
// recreate a session, and verify its contents after the expensive gzip step.
async function compressStoredSession(dir, id, signal) {
  const handle = await dir.getFileHandle(`${id}.json`);
  const file = await handle.getFile();
  if (/^\s*\{\s*"v"\s*:\s*2\s*,\s*"gzip"\s*:/.test(await file.slice(0, 64).text())) return false;
  const text = await file.text();
  const body = JSON.parse(text);
  if (isCompressedSessionBody(body)) return false;
  const content = JSON.stringify(await compressSessionBody(body), null, 2);
  if (signal?.aborted) return false;
  const writable = await handle.createWritable({ mode: 'exclusive' });
  try {
    const current = await handle.getFile();
    if (current.size !== file.size || current.lastModified !== file.lastModified
      || await current.text() !== text || signal?.aborted) {
      await writable.abort();
      return false;
    }
    await writable.write(content);
    await writable.close();
    return true;
  } catch (error) {
    try { await writable.abort?.(); } catch { /* preserve the original error */ }
    throw error;
  }
}

export async function compressHistoricalSessions(settings, { now = Date.now(), signal } = {}) {
  const { enabled, days } = normalizeSessionCompression(settings);
  const result = { compressed: 0, failed: 0 };
  if (!enabled || signal?.aborted) return result;
  if (!gzipSupported()) throw new Error('Gzip compression is unavailable');
  const cutoff = now - days * 86400000;
  const { sessions } = await loadSessionIndex(await getRootDir());
  let dir;
  try {
    dir = await getExistingDirectory(SESSIONS_DIR);
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return result;
    throw error;
  }
  const changedPaths = [];
  for (const session of sessions) {
    if (signal?.aborted) break;
    const created = sessionCreatedAt(session);
    if (created == null || created >= cutoff) continue;
    const id = validateRecoverySessionId(session.id);
    if (id == null) continue;
    try {
      if (await compressStoredSession(dir, id, signal)) {
        result.compressed += 1;
        changedPaths.push(`${SESSIONS_DIR}/${id}.json`);
      }
    } catch (error) {
      if (isMissingFileSystemEntry(error)) continue;
      result.failed += 1;
      console.warn(`Failed to compress session ${id}:`, error);
    }
  }
  // One notification for the batch. A format change must never clear a
  // deletion recorded while the scan was still processing other sessions.
  notifyOpfsMutation(changedPaths, 'compress');
  return result;
}

/**
 * Load the persisted session folder records. Entries with missing or unsafe
 * fields are skipped rather than fatal: sessions in a dropped folder simply
 * fall back to the implicit default folder.
 * @returns {Promise<Array<{id: string, name: string, createdAtMs?: number}>>}
 */
export async function loadSessionFolders() {
  const root = await getRootDir();
  const stored = await readJSON(root, FOLDERS_FILE);
  if (stored == null) return [];
  if (!Array.isArray(stored)) {
    throw new Error(`${FOLDERS_FILE} must contain a JSON array`);
  }
  const folders = [];
  const seenIds = new Set();
  for (const folder of stored) {
    if (!isPlainObject(folder)) continue;
    const id = typeof folder.id === 'string' ? folder.id.trim() : '';
    if (!id || id.includes('/') || seenIds.has(id)) continue;
    seenIds.add(id);
    folders.push({
      id,
      name: typeof folder.name === 'string' && folder.name.trim() ? folder.name : id,
      ...(Number.isFinite(folder.createdAtMs) ? { createdAtMs: folder.createdAtMs } : {}),
    });
  }
  return folders;
}

/** Persist the session folder records. */
export async function saveSessionFolders(folders) {
  const root = await getRootDir();
  const records = [];
  const seenIds = new Set();
  for (const folder of folders || []) {
    if (!isPlainObject(folder)) continue;
    const id = typeof folder.id === 'string' ? folder.id.trim() : '';
    const name = typeof folder.name === 'string' ? folder.name.trim() : '';
    if (!id || id.includes('/') || !name || seenIds.has(id)) continue;
    seenIds.add(id);
    records.push({
      id,
      name,
      ...(Number.isFinite(folder.createdAtMs) ? { createdAtMs: folder.createdAtMs } : {}),
    });
  }
  await writeJSON(root, FOLDERS_FILE, records);
  return records;
}

// Only the session and file-manager views project cloud files. Raw OPFS
// operations (notably the sync scanner and storage stats) stay local-only.
async function cloudIndex() {
  let state;
  try {
    const file = await readPathBlob('.sync/state.json');
    if (file.size) state = JSON.parse(await file.text());
  } catch (error) {
    if (!isMissingFileSystemEntry(error)) throw error;
  }
  const files = new Map();
  for (const [path, entry] of Object.entries(state?.files || {})) {
    if (entry?.cloud && !entry.deleted && cloudSessionId(path)) files.set(path, entry.cloud);
  }
  return { files, backendId: state?.backendId };
}

async function cloudBlob(path, index) {
  if (!cloudSessionId(path)) return null;
  index ||= await cloudIndex();
  if (index.downloads?.has(path)) return index.downloads.get(path);
  const ref = index.files.get(path);
  if (!ref) return null;
  const { readCloudSessionFile } = await import('../sync/syncManager.js');
  try {
    return await readCloudSessionFile(path, ref, index.backendId);
  } catch (cause) {
    const error = new Error('Cloud session read failed', { cause });
    error.code = 'CLOUD_SESSION_READ';
    throw error;
  }
}

async function deleteCloudPaths(paths, index) {
  if (!paths.length) return;
  const { recordCloudSessionDeletion } = await import('../sync/syncManager.js');
  await recordCloudSessionDeletion(paths, index.backendId);
  notifyOpfsMutation(paths, 'delete');
}

/**
 * Read one session's hot file: either the historical bare message array or a
 * versioned envelope whose chunks list references sealed gzip archives.
 */
async function readSessionHotBody(sessionDir, id, getIndex) {
  let index;
  const readBody = async (dir, path) => {
    const local = await readSessionJSON(dir, `${id}.json`);
    if (local !== MISSING_SESSION_JSON && local !== EMPTY_SESSION_JSON) return local;
    index ||= await getIndex();
    const file = await cloudBlob(path, index);
    if (file) return JSON.parse(await file.text());
    if (local === EMPTY_SESSION_JSON) throw emptySessionFileError(path);
    return MISSING_SESSION_JSON;
  };
  let parsed = await readBody(sessionDir, `${SESSIONS_DIR}/${id}.json`);
  const loadedPrimaryMessages = parsed !== MISSING_SESSION_JSON;
  if (!loadedPrimaryMessages) {
    parsed = await readBody(await getDirectory(LEGACY_MESSAGES_DIR), `${LEGACY_MESSAGES_DIR}/${id}.json`);
  }
  return { parsed: await expandSessionBody(parsed), compressed: isCompressedSessionBody(parsed), loadedPrimaryMessages, index };
}

/**
 * Load the archived chunk payloads referenced by a hot-file envelope. Chunks
 * are read strictly by envelope reference, never by directory scan, so an
 * orphaned write from an interrupted save stays invisible. A damaged chunk
 * skips with a warning instead of bricking the session load: its bytes stay
 * on disk for manual recovery and the next save re-plans the archive.
 */
async function loadArchiveChunks(id, envelopeChunks, index) {
  const payloads = [];
  const missing = [];
  if (!envelopeChunks.length) return { payloads, missing };
  let archiveDir;
  try {
    archiveDir = await getExistingDirectory(SESSIONS_DIR, id);
  } catch (error) {
    if (!isMissingFileSystemEntry(error)) throw error;
  }
  for (const entry of envelopeChunks) {
    const name = chunkFileName(entry.index);
    let file;
    if (archiveDir) {
      try {
        file = await (await archiveDir.getFileHandle(name)).getFile();
      } catch (error) {
        if (!isMissingFileSystemEntry(error)) throw error;
      }
    }
    const local = Boolean(file?.size);
    if (!local) {
      index ||= await cloudIndex();
      file = await cloudBlob(`${SESSIONS_DIR}/${id}/${name}`, index);
    }
    if (!file) {
      missing.push(entry);
      continue;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    try {
      const chunkMessages = JSON.parse(await gunzipText(bytes));
      if (!Array.isArray(chunkMessages)) throw new Error('chunk body is not a JSON array');
      payloads.push(chunkMessages);
    } catch (error) {
      if (!local) throw error;
      console.warn(`Session archive chunk ${SESSIONS_DIR}/${id}/${name} is unreadable; skipping`, error);
    }
  }
  return { payloads, missing };
}

async function readFullSessionMessages(sessionDir, id, getIndex = cloudIndex) {
  const { parsed, loadedPrimaryMessages, compressed, index } = await readSessionHotBody(sessionDir, id, getIndex);
  if (parsed === MISSING_SESSION_JSON) {
    return { messages: [], loadedPrimaryMessages: false, missing: [] };
  }
  const body = parseHotFileBody(parsed);
  if (!body) {
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Number.isSafeInteger(parsed.v)) {
      throw new Error(`Session messages for ${id} use unsupported archive format v${parsed.v}`);
    }
    throw new Error(`Session messages for ${id} must contain a JSON array`);
  }
  const { payloads, missing } = await loadArchiveChunks(id, body.chunks, index);
  const path = `${loadedPrimaryMessages ? SESSIONS_DIR : LEGACY_MESSAGES_DIR}/${id}.json`;
  const ref = index?.files.get(path);
  if (ref && missing.length) throw new Error(`Incomplete cloud session: ${id}`);
  return {
    cloud: ref && { path, hash: ref.hash, compressed, chunks: body.chunks.map((chunk) => chunkFileName(chunk.index)) },
    messages: mergeArchivedView(payloads, body.hotMessages),
    compressed,
    loadedPrimaryMessages,
    missing,
  };
}

/** Delete every chunk file under sessions/<id>/ and the empty directory. */
async function removeSessionArchiveDir(id) {
  let archiveDir;
  try {
    archiveDir = await getExistingDirectory(SESSIONS_DIR, id);
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return [];
    throw error;
  }
  const removed = [];
  for (const { name } of await listEntries(archiveDir)) {
    if (parseChunkFileName(name) == null) continue;
    if (await deleteEntry(archiveDir, name)) {
      removed.push(`${SESSIONS_DIR}/${id}/${name}`);
    }
  }
  await deleteEmptyPathTree(`${SESSIONS_DIR}/${id}`, { internal: true });
  return removed;
}

async function inspectSessionArchive(id) {
  let archiveDir;
  try {
    archiveDir = await getExistingDirectory(SESSIONS_DIR, id);
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return { dir: null, names: new Set() };
    throw error;
  }
  const names = new Set((await listEntries(archiveDir))
    .filter(({ name, kind }) => kind === 'file' && parseChunkFileName(name) != null)
    .map(({ name }) => name));
  return { dir: archiveDir, names };
}

/**
 * Persist one session's message body: the plain-JSON hot tail in
 * sessions/<id>.json plus immutable gzip chunks under sessions/<id>/.
 *
 * The hot file is written after the chunks it references, and stale chunks
 * are deleted only after the envelope that stopped referencing them (the
 * same publish-ordering rule as the session.json index), so a crash can
 * strand orphan chunk files but never a reference to a missing one. Chunks whose
 * envelope entry still matches the planned fingerprint are left untouched,
 * which keeps appends write-once for sealed history. Returns the written and
 * deleted paths so callers can notify sync hooks accurately.
 *
 * A referenced chunk that was missing when the session was read or is still
 * missing now defers the write unless this snapshot can reconstruct it. A
 * refresh must reconcile the draft against the restored history before retry.
 */
async function writeSessionBody(sessionDir, id, messages, baseline) {
  const cached = sessionMessageWriteSnapshots.get(id);
  const before = cached?.source.deref();
  sessionMessageWriteSnapshots.delete(id);
  const canArchive = gzipSupported();
  const ownedMessages = typeof globalThis.WeakRef === 'function' && isImmutableSessionData(messages);
  const hotPath = `${SESSIONS_DIR}/${id}.json`;
  const written = [];
  const deleted = [];

  // The current envelope identifies candidates for reuse. Check the actual
  // files too: the envelope and chunks can be written independently by sync.
  const previousText = (await readText(sessionDir, `${id}.json`)) || null;
  const stored = previousText ? JSON.parse(previousText) : null;
  const loadedCloud = cloudSessionViews.get(baseline) || cloudSessionViews.get(before);
  if (loadedCloud && previousText == null) {
    // A failed/pending refresh can leave React editing an older cloud head.
    // Preserve its draft in the recovery journal until it has been rebased.
    const current = await cloudIndex();
    if (current.files.get(loadedCloud.path)?.hash !== loadedCloud.hash) {
      return { written, deleted, deferred: true };
    }
  }
  const compressed = isCompressedSessionBody(stored)
    || (previousText == null && (cached?.compressed || loadedCloud?.compressed));
  const previousBody = await expandSessionBody(stored);
  const existingBody = parseHotFileBody(previousBody);
  const existingChunks = new Map((existingBody?.chunks || []).map((entry) => [entry.index, entry]));
  const { dir, names: diskChunkNames } = await inspectSessionArchive(id);
  let archiveDir = dir;
  let prefix = [];
  let offset = 0;
  if (canArchive && ownedMessages && before && cached.chunks?.length && messages.length >= before.length) {
    // A byte-capped last chunk also depends on the first message that did
    // not fit in it. Include that lookahead in the identity check.
    const prefixEnd = cached.archivedCount;
    let index = 0;
    while (index <= prefixEnd && messages[index] === before[index]) index += 1;
    if (index > prefixEnd && await verifyArchivePrefix(archiveDir, cached.chunks, existingChunks)) {
      prefix = cached.chunks;
      offset = prefixEnd;
    }
  }

  const plan = canArchive
    ? planSessionArchive(offset ? messages.slice(offset) : messages)
    : { hotMessages: messages, chunks: [], archivedCount: 0 };
  const canRestore = ({ index, count, fingerprint }) => {
    const planned = index < prefix.length ? prefix[index] : plan.chunks[index - prefix.length];
    return planned?.count === count && planned.fingerprint === fingerprint;
  };
  const stillMissing = [...existingChunks.values()].some(
    (entry) => !diskChunkNames.has(chunkFileName(entry.index)) && !canRestore(entry)
  );
  const missingAtRead = incompleteSessionViews.get(baseline) || [];
  if (stillMissing || missingAtRead.some((entry) => !canRestore(entry))) {
    console.warn(`Session ${id} body save deferred: re-read the referenced archive chunks before saving`);
    return { written, deleted, deferred: true };
  }

  const chunkEntries = [...prefix];
  const wantedNames = new Set(prefix.map((chunk) => chunkFileName(chunk.index)));
  if (plan.chunks.length && !archiveDir) archiveDir = await getDirectory(SESSIONS_DIR, id);
  for (const chunk of plan.chunks) {
    const { count, fingerprint, serialized } = chunk;
    const index = chunk.index + prefix.length;
    const name = chunkFileName(index);
    const existing = existingChunks.get(index);
    let bytes = null;
    let reuse = false;
    if (existing?.fingerprint === fingerprint && diskChunkNames.has(name)) {
      const file = await (await archiveDir.getFileHandle(name)).getFile();
      bytes = new Uint8Array(await file.arrayBuffer());
      // An envelope's fingerprint is a change hint, not proof of its file's contents.
      try { reuse = await gunzipText(bytes) === serialized; } catch { /* repair unreadable bytes */ }
    }
    if (!reuse) bytes = await gzipText(serialized);
    const digest = ownedMessages ? await hashBytes(bytes) : null;
    if (!reuse) {
      await writeText(archiveDir, name, bytes, { internal: true });
      written.push(`${SESSIONS_DIR}/${id}/${name}`);
    }
    wantedNames.add(name);
    chunkEntries.push({
      index,
      count,
      bytes: bytes.byteLength,
      fingerprint,
      digest,
    });
  }
  const text = formatHotFileBody({ chunks: chunkEntries, hotMessages: plan.hotMessages });
  if (text !== (compressed ? JSON.stringify(previousBody) : previousText)) {
    const content = compressed ? JSON.stringify(await compressSessionBody(JSON.parse(text))) : text;
    await writeSerializedJSON(sessionDir, `${id}.json`, content, { internal: true });
    written.push(hotPath);
  }
  if (loadedCloud && previousText == null) {
    for (const name of loadedCloud.chunks) {
      if (!wantedNames.has(name)) deleted.push(`${SESSIONS_DIR}/${id}/${name}`);
    }
  }
  // Never remove chunks before publishing the envelope that stops referencing them.
  if (!chunkEntries.length) {
    deleted.push(...(await removeSessionArchiveDir(id)));
  } else {
    for (const name of diskChunkNames) {
      if (wantedNames.has(name)) continue;
      if (await deleteEntry(archiveDir, name)) deleted.push(`${SESSIONS_DIR}/${id}/${name}`);
    }
  }
  return {
    written,
    deleted,
    snapshot: ownedMessages ? {
      source: new globalThis.WeakRef(messages),
      compressed,
      chunks: chunkEntries,
      archivedCount: offset + plan.archivedCount,
    } : null,
  };
}

async function verifyArchivePrefix(archiveDir, chunks, existingChunks) {
  if (!archiveDir) return false;
  for (const chunk of chunks) {
    const existing = existingChunks.get(chunk.index);
    if (existing?.fingerprint !== chunk.fingerprint || existing.count !== chunk.count) return false;
    try {
      const file = await (await archiveDir.getFileHandle(chunkFileName(chunk.index))).getFile();
      // OPFS timestamps and sizes alone cannot detect a same-size replacement.
      if (file.size !== chunk.bytes || await hashBlob(file) !== chunk.digest) return false;
    } catch (error) {
      if (isMissingFileSystemEntry(error)) return false;
      throw error;
    }
  }
  return true;
}

/** Load one session's message body on demand. The App shares its immutable view. */
export async function loadSessionMessages(sessionId, { immutable = false, refreshCloud = true } = {}) {
  const root = await getRootDir();
  await ensureSessionWriteCacheRoot(root);
  const id = String(sessionId);
  const sessionDir = await getDirectory(SESSIONS_DIR);
  const getIndex = async () => {
    const index = await cloudIndex();
    const path = `${SESSIONS_DIR}/${id}.json`;
    if (refreshCloud && index.files.has(path)) {
      const { openCloudSession } = await import('../sync/syncManager.js');
      index.downloads = await openCloudSession(path, index);
    }
    return index;
  };
  const { messages, loadedPrimaryMessages, missing, compressed, cloud } = await readFullSessionMessages(sessionDir, id, getIndex);
  const view = immutable ? immutableSessionData(messages) : messages;
  if (cloud) cloudSessionViews.set(view, cloud);
  if (missing.length) incompleteSessionViews.set(view, missing);
  if (loadedPrimaryMessages && typeof globalThis.WeakRef === 'function' && isImmutableSessionData(view)) {
    // shortcut: freshly reopened archives plan once on their first edit; seed proofs on read if this is too slow.
    sessionMessageWriteSnapshots.set(id, { source: new globalThis.WeakRef(view), compressed });
  }
  return view;
}

export function validateSessionRecoveryJournal(journal) {
  if (!isPlainObject(journal) || journal.version !== 1) {
    throw sessionRecoveryError('unsupported or missing version');
  }
  validateRecoverySessions(journal.baseline, 'baseline');
  validateRecoverySessions(journal.sessions, 'sessions');
  return journal;
}

export async function readSessionRecoveryJournal() {
  let file;
  try {
    file = await readPathBlob(SESSION_RECOVERY_FILE);
  } catch (error) {
    if (isMissingFileSystemEntry(error)) return null;
    throw error;
  }
  if (file.size > SESSION_RECOVERY_MAX_BYTES) {
    throw sessionRecoveryError(`file exceeds the ${SESSION_RECOVERY_MAX_BYTES}-byte limit`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw sessionRecoveryError('file is not valid UTF-8', error);
  }
  let journal;
  try {
    journal = JSON.parse(text);
  } catch (error) {
    throw sessionRecoveryError('file is not valid JSON', error);
  }
  validateSessionRecoveryJournal(journal);
  if (Array.isArray(journal.incompleteIds)) {
    const ids = new Set(journal.incompleteIds);
    for (const { id, messages } of journal.baseline) {
      if (Array.isArray(messages) && ids.has(id)) incompleteSessionViews.set(messages, []);
    }
  }
  return journal;
}

export async function writeSessionRecoveryJournal({ baseline, sessions }) {
  const journal = {
    version: 1,
    baseline,
    sessions,
  };
  validateSessionRecoveryJournal(journal);
  // A checkpoint already includes the last loaded messages. Associate only
  // their known versions, never the current (possibly newer) sync state.
  const cloudVersions = [];
  const incompleteIds = [];
  for (const { id, messages } of baseline) {
    if (incompleteSessionViews.has(messages)) incompleteIds.push(id);
    const version = cloudSessionViews.get(messages);
    if (version) cloudVersions.push({ id, hash: version.hash, compressed: version.compressed });
  }
  if (incompleteIds.length) journal.incompleteIds = incompleteIds;
  if (cloudVersions.length) journal.cloudVersions = cloudVersions;
  const text = JSON.stringify(journal);
  const byteLength = new TextEncoder().encode(text).byteLength;
  if (byteLength > SESSION_RECOVERY_MAX_BYTES) {
    throw sessionRecoveryError(`file exceeds the ${SESSION_RECOVERY_MAX_BYTES}-byte limit`);
  }
  await writePathText(SESSION_RECOVERY_FILE, text, { internal: true });
}

// Reuse an exact journal baseline for offline startup. A newer cloud head
// must still be read and reconciled, never replaced by a stale checkpoint.
export async function cloudRecoveryBodies(journal) {
  const result = new Map();
  if (!Array.isArray(journal?.cloudVersions)) return result;
  const { files } = await cloudIndex();
  const byId = new Map(journal.baseline.map(({ id, messages }) => [id, messages]));
  for (const version of journal.cloudVersions) {
    const messages = byId.get(version?.id);
    if (!Array.isArray(messages)) continue;
    const path = `${SESSIONS_DIR}/${version.id}.json`;
    if (!version.hash || files.get(path)?.hash !== version.hash || await pathFileExists(path, { nonEmpty: true })) continue;
    const view = immutableSessionData(messages);
    const chunks = [...files.keys()].filter((name) => name.startsWith(`${SESSIONS_DIR}/${version.id}/`))
      .map((name) => name.split('/').at(-1));
    cloudSessionViews.set(view, { path, hash: version.hash, compressed: version.compressed === true, chunks });
    result.set(version.id, view);
  }
  return result;
}

export async function clearSessionRecoveryJournal() {
  await deletePath(SESSION_RECOVERY_FILE, { internal: true });
}

/**
 * Load all sessions with their messages.
 * @returns {Promise<Array>}
 */
export async function loadSessions() {
  const root = await getRootDir();
  await ensureSessionWriteCacheRoot(root);
  const { sessions, loadedPrimaryIndex } = await loadSessionIndex(root);
  const sessionDir = await getDirectory(SESSIONS_DIR);

  let cloudFiles;
  const getIndex = () => (cloudFiles ||= cloudIndex());
  const loaded = new Array(sessions.length);
  let nextSessionIndex = 0;
  let loadError = null;
  const loadWorkers = Array.from(
    // file.text() and JSON.parse() temporarily hold both the serialized body
    // and parsed messages. Loading every session with Promise.all doubled the
    // peak for large histories, so keep that transient working set bounded.
    { length: Math.min(2, sessions.length) },
    async () => {
      while (!loadError && nextSessionIndex < sessions.length) {
        const index = nextSessionIndex;
        nextSessionIndex += 1;
        const session = sessions[index];
        try {
          const { messages } = await readFullSessionMessages(sessionDir, String(session.id), getIndex);
          loaded[index] = { ...session, messages };
        } catch (error) {
          loadError ||= error;
        }
      }
    }
  );
  await Promise.all(loadWorkers);
  if (loadError) throw loadError;

  sessionMetadataWriteSnapshot = loadedPrimaryIndex ? JSON.stringify(sessions) : null;
  return loaded;
}

/**
 * Save sessions, omitting bodies that are not loaded. A deferred result is
 * not a commit: refresh/reconcile before retrying. Some other bodies may have
 * landed, but the index is not published until every body is ready.
 */
export async function saveSessions(sessions, baseline = []) {
  const snapshot = snapshotSessions(sessions);
  const previousBodies = new Map(baseline.map(({ id, messages }) => [String(id), messages]));
  const root = await getRootDir();
  await ensureSessionWriteCacheRoot(root);
  const sessionDir = await getDirectory(SESSIONS_DIR);
  const nextSessionsById = new Map();
  const nextMessagesById = new Map();

  for (const session of snapshot) {
    if (session?.id != null) {
      const { messages: _messages, ...rest } = session;
      const id = String(session.id);
      nextSessionsById.set(id, rest);
      // Missing means this body was never loaded. Do not confuse it with an
      // explicitly empty conversation and overwrite the existing OPFS file.
      if (Object.prototype.hasOwnProperty.call(session, 'messages')) {
        nextMessagesById.set(id, session.messages || []);
      }
    }
  }

  const metadata = [...nextSessionsById.values()];
  const metadataSnapshot = JSON.stringify(metadata);
  const changedPaths = [];
  const deletedPaths = [];
  const metadataChanged = metadataSnapshot !== sessionMetadataWriteSnapshot;

  const messageEntries = [...nextMessagesById];
  const writtenMessageSnapshots = [];
  const deferredIds = [];
  let nextIndex = 0;
  let firstError = null;
  const workers = Array.from(
    // Bound the working set when several bodies need full archive plans.
    { length: Math.min(2, messageEntries.length) },
    async () => {
      while (!firstError && nextIndex < messageEntries.length) {
        const index = nextIndex;
        nextIndex += 1;
        const [id, messages] = messageEntries[index];
        try {
          if (messages === sessionMessageWriteSnapshots.get(id)?.source.deref()) continue;
          const result = await withSessionFileLock(id, () =>
            writeSessionBody(sessionDir, id, messages, previousBodies.get(id)));
          changedPaths.push(...result.written);
          deletedPaths.push(...result.deleted);
          if (result.deferred) deferredIds.push(id);
          else if (result.snapshot) writtenMessageSnapshots.push([id, result.snapshot]);
        } catch (err) {
          firstError ||= err;
        }
      }
    }
  );
  await Promise.all(workers);
  if (firstError) throw firstError;
  // Publish the index last. If the browser closes mid-save, an orphaned
  // message file is recoverable on retry; an index pointing at a missing new
  // message file would make that session appear empty and risk overwriting it.
  if (metadataChanged && !deferredIds.length) {
    await writeJSON(root, SESSION_FILE, metadata, { internal: true });
    changedPaths.unshift(SESSION_FILE);
  }

  notifyOpfsMutation(changedPaths, 'write');
  if (deletedPaths.length > 0) notifyOpfsMutation(deletedPaths, 'delete');
  if (changedPaths.includes(SESSION_FILE)) sessionMetadataWriteSnapshot = metadataSnapshot;
  for (const [id, writtenSnapshot] of writtenMessageSnapshots) {
    sessionMessageWriteSnapshots.set(id, writtenSnapshot);
  }
  return { deferred: deferredIds.length > 0, deferredIds };
}

/**
 * Delete a session.
 * @param {Array} sessions - All sessions
 * @param {string} sessionId - ID of session to delete
 * @returns {Array} Remaining sessions
 */
export async function deleteSession(sessions, sessionId) {
  const root = await getRootDir();
  await ensureSessionWriteCacheRoot(root);
  const sessionDir = await getDirectory(SESSIONS_DIR);
  const existingSessions = (await readJSON(root, SESSION_FILE)) || [];
  const remainingById = new Map();

  for (const session of existingSessions) {
    if (session?.id != null && String(session.id) !== String(sessionId)) {
      remainingById.set(String(session.id), session);
    }
  }

  for (const session of sessions) {
    if (session?.id != null && String(session.id) !== String(sessionId)) {
      const { messages: _messages, ...rest } = session;
      remainingById.set(String(session.id), rest);
    }
  }

  const remaining = [...remainingById.values()];
  const index = await cloudIndex();
  const cloudPaths = [...index.files.keys()].filter((path) => cloudSessionId(path) === String(sessionId));

  await writeJSON(
    root,
    SESSION_FILE,
    remaining,
    { localPath: SESSION_FILE }
  );
  try {
    if (await deleteEntry(sessionDir, `${sessionId}.json`)) {
      notifyOpfsMutation(`${SESSIONS_DIR}/${sessionId}.json`, 'delete');
    }
  } catch (error) {
    // The index write above is the deletion commit. A body that cannot be
    // cleaned immediately is an unreachable orphan; rejecting here would keep
    // the session in React and a later save could resurrect the index entry.
    console.warn(`Failed to clean deleted session body ${sessionId}:`, error);
  }
  try {
    const legacyDir = await getExistingDirectory(LEGACY_MESSAGES_DIR);
    if (await deleteEntry(legacyDir, `${sessionId}.json`)) {
      notifyOpfsMutation(`${LEGACY_MESSAGES_DIR}/${sessionId}.json`, 'delete');
    }
  } catch (error) {
    if (!isMissingFileSystemEntry(error)) {
      console.warn(`Failed to clean legacy deleted session body ${sessionId}:`, error);
    }
  }
  try {
    const removedChunkPaths = await removeSessionArchiveDir(sessionId);
    if (removedChunkPaths.length > 0) {
      notifyOpfsMutation(removedChunkPaths, 'delete');
    }
  } catch (error) {
    console.warn(`Failed to clean deleted session archive ${sessionId}:`, error);
  }

  await deleteCloudPaths(cloudPaths, index);
  sessionMetadataWriteSnapshot = JSON.stringify(remaining);
  sessionMessageWriteSnapshots.delete(String(sessionId));
  return remaining;
}

/**
 * Clear all data.
 */
export async function clearAll() {
  const root = await navigator.storage.getDirectory();
  try {
    await removeDirectoryEntry(root, ROOT_DIR, { recursive: true });
  } catch (error) {
    if (!isMissingFileSystemEntry(error)) throw error;
  }
  sessionMetadataWriteSnapshot = null;
  sessionMessageWriteSnapshots.clear();
  sessionWriteCacheRoot = null;
}

// ─── Export/Import ────────────────────────────────────────────────────────────

async function hasStoredSessionIndex(root) {
  for (const filename of SESSION_INDEX_FILES) {
    try {
      await root.getFileHandle(filename);
      return true;
    } catch (error) {
      if (!isMissingFileSystemEntry(error)) throw error;
    }
  }
  return false;
}

function canonicalSessionExport(sessions) {
  const metadata = [];
  const bodies = [];
  const ids = new Set();

  for (const session of sessions) {
    if (!isPlainObject(session) || !Object.prototype.hasOwnProperty.call(session, 'id')) {
      throw new ZipImportValidationError(
        'INVALID_CONTENT',
        'Stored session index contains a session without a safe object record',
        SESSION_FILE
      );
    }
    const id = validateSessionId(session.id, SESSION_FILE);
    if (ids.has(id)) {
      throw new ZipImportValidationError(
        'DUPLICATE_SESSION_ID',
        `Stored session index contains duplicate id "${id}"`,
        SESSION_FILE
      );
    }
    ids.add(id);
    validateSessionMessageArray(session.messages, `${SESSIONS_DIR}/${id}.json`);
    const { messages, ...sessionMetadata } = session;
    metadata.push(sessionMetadata);
    bodies.push({ id, messages });
  }

  return { metadata, bodies };
}

async function sessionExportSnapshot(root, options) {
  const hasIndex = await hasStoredSessionIndex(root);
  let storedSessions = null;
  let storedSessionError = null;

  if (hasIndex) {
    try {
      storedSessions = await loadSessions();
    } catch (error) {
      storedSessionError = error;
    }
  }

  // A journal can predate remote edits. Never present it as a complete
  // recovery backup when the current remote version could not be read.
  if (storedSessionError?.code === 'CLOUD_SESSION_READ') throw storedSessionError;
  if (options.materializeSessionRecovery === true) {
    const journal = await readSessionRecoveryJournal();
    if (journal) {
      const sessions = storedSessions == null
        ? journal.sessions
        : reconcileSessionRecoveryJournal(storedSessions, journal).sessions;
      return canonicalSessionExport(sessions);
    }
  }

  if (storedSessionError) throw storedSessionError;
  return storedSessions == null ? null : canonicalSessionExport(storedSessions);
}

function isRuntimeSessionStoragePath(path) {
  const normalized = normalizeLocalPath(path);
  const [topLevel] = normalized.split('/');
  return SESSION_INDEX_FILES.has(normalized)
    || topLevel === SESSIONS_DIR
    || topLevel === LEGACY_MESSAGES_DIR;
}

/**
 * Export all data to a zip file.
 * `materializeSessionRecovery` validates the private crash journal and writes
 * its recovered view as normal session index/body files; `.sync` itself is
 * never included in either export mode.
 * @param {{materializeSessionRecovery?: boolean, diagnostic?: object, onImportLimit?: Function}} [options]
 * @returns {Promise<Blob>}
 */
export async function exportToZip(options = {}) {
  const root = await getRootDir();
  const zip = new JSZip();
  const sessionSnapshot = await sessionExportSnapshot(root, options);
  if (options.materializeSessionRecovery && options.diagnostic) {
    // A comment is visible to diagnostic tools but never restored into OPFS.
    zip.comment = JSON.stringify(options.diagnostic);
  }
  let totalBytes = 0;
  let largest = 0;
  const encoder = new TextEncoder();
  function addFile(path, data, settings) {
    const bytes = typeof data === 'string' ? encoder.encode(data) : data;
    largest = Math.max(largest, bytes.byteLength);
    totalBytes += bytes.byteLength;
    zip.file(path, bytes, settings);
  }

  async function collect(dir, prefix = '') {
    for (const { name, kind } of await listEntries(dir)) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (isInternalSyncPath(path)) continue;
      // Session indexes and bodies are emitted from one validated snapshot
      // below. Skipping their raw files prevents an unreachable body left by an
      // interrupted save or best-effort cleanup from poisoning the backup.
      if (isRuntimeSessionStoragePath(path)) continue;
      if (kind === 'file') {
        const file = await (await dir.getFileHandle(name)).getFile();
        addFile(path, new Uint8Array(await file.arrayBuffer()));
      } else {
        await collect(await dir.getDirectoryHandle(name), path);
      }
    }
  }

  await collect(root);
  if (sessionSnapshot) {
    addFile(SESSION_FILE, JSON.stringify(sessionSnapshot.metadata, null, 2), {
      createFolders: false,
    });
    for (const { id, messages } of sessionSnapshot.bodies) {
      addFile(
        `${SESSIONS_DIR}/${id}.json`,
        JSON.stringify(messages, null, 2)
      );
    }
  }
  const backup = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  // Never withhold the only recovery copy. Warn if the user would be
  // unable to reimport it under the browser's safety limits.
  if (backup.size > ZIP_IMPORT_MAX_ARCHIVE_BYTES || totalBytes > ZIP_IMPORT_MAX_TOTAL_BYTES
      || largest > ZIP_IMPORT_MAX_FILE_BYTES || Object.keys(zip.files).length > ZIP_IMPORT_MAX_ENTRIES) {
    options.onImportLimit?.();
  }
  return backup;
}

function zipImportLimit(value, hardLimit, name) {
  if (value == null) return hardLimit;
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new ZipImportValidationError(
      'INVALID_LIMIT',
      `${name} must be a non-negative safe integer`
    );
  }
  // Callers may lower limits for more constrained environments, but cannot
  // raise the hard browser-safety caps.
  return Math.min(limit, hardLimit);
}

function zipImportLimits(options = {}) {
  return {
    maxEntries: zipImportLimit(options.maxEntries, ZIP_IMPORT_MAX_ENTRIES, 'maxEntries'),
    maxFileBytes: zipImportLimit(options.maxFileBytes, ZIP_IMPORT_MAX_FILE_BYTES, 'maxFileBytes'),
    maxTotalBytes: zipImportLimit(options.maxTotalBytes, ZIP_IMPORT_MAX_TOTAL_BYTES, 'maxTotalBytes'),
    maxArchiveBytes: zipImportLimit(
      options.maxArchiveBytes,
      ZIP_IMPORT_MAX_ARCHIVE_BYTES,
      'maxArchiveBytes'
    ),
  };
}

function zipPathError(code, path, reason) {
  return new ZipImportValidationError(code, `Unsafe ZIP entry path "${path}": ${reason}`, path);
}

function hasControlCharacter(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateZipEntryPath(path, isDirectory, source = 'name') {
  if (typeof path !== 'string' || path.length === 0) {
    throw zipPathError('UNSAFE_PATH', String(path || ''), `${source} is empty`);
  }
  if (hasControlCharacter(path)) {
    throw zipPathError('UNSAFE_PATH', path, `${source} contains control characters`);
  }
  if (path.includes('\\')) {
    throw zipPathError('UNSAFE_PATH', path, `${source} contains backslashes`);
  }
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    throw zipPathError('UNSAFE_PATH', path, `${source} is absolute`);
  }

  let comparablePath = path;
  if (isDirectory && comparablePath.endsWith('/')) comparablePath = comparablePath.slice(0, -1);
  if (!isDirectory && comparablePath.endsWith('/')) {
    throw zipPathError('UNSAFE_PATH', path, `${source} has a directory suffix`);
  }
  if (!comparablePath) {
    throw zipPathError('UNSAFE_PATH', path, `${source} does not name an entry`);
  }

  const parts = comparablePath.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw zipPathError('UNSAFE_PATH', path, `${source} contains empty or traversal components`);
  }
  if (parts[0].toLowerCase() === SYNC_DIR) {
    throw new ZipImportValidationError(
      'RESERVED_PATH',
      `ZIP entry targets the reserved ${SYNC_DIR} namespace: ${path}`,
      path
    );
  }
  const encoder = new TextEncoder();
  if (encoder.encode(comparablePath).byteLength > ZIP_IMPORT_MAX_PATH_BYTES) {
    throw zipPathError('UNSAFE_PATH', path, 'path is too long');
  }
  if (parts.length > ZIP_IMPORT_MAX_PATH_DEPTH) {
    throw zipPathError('UNSAFE_PATH', path, 'path is too deeply nested');
  }
  if (parts.some((part) => encoder.encode(part).byteLength > ZIP_IMPORT_MAX_SEGMENT_BYTES)) {
    throw zipPathError('UNSAFE_PATH', path, 'path component is too long');
  }
  return parts.join('/');
}

function declaredZipEntrySize(file, path) {
  const value = file?._data?.uncompressedSize;
  if (value == null) return null;
  const size = Number(value);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new ZipImportValidationError(
      'INVALID_SIZE',
      `ZIP entry has an invalid uncompressed size: ${path}`,
      path
    );
  }
  return size;
}

function zipSizeError(code, path, size, limit, label) {
  return new ZipImportValidationError(
    code,
    `ZIP ${label} exceeds the ${limit} byte limit at "${path}" (${size} bytes)`,
    path
  );
}

function readZipEntryBytes(file, path, declaredSize, acceptedBytes, limits) {
  const maximumForEntry = Math.min(limits.maxFileBytes, limits.maxTotalBytes - acceptedBytes);
  const initialSize = declaredSize ?? 0;

  return new Promise((resolve, reject) => {
    const helper = file.internalStream('uint8array');
    let output = new Uint8Array(initialSize);
    let total = 0;
    let settled = false;

    function finishWithError(error) {
      if (settled) return;
      settled = true;
      output = null;
      helper.pause();
      reject(error);
      // Pausing stops decompression promptly for archives whose central-directory
      // size is false or missing. JSZip does not expose a public cancel method.
    }

    helper
      .on('data', (chunk) => {
        if (settled) return;
        const bytes = chunk instanceof Uint8Array
          ? chunk
          : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        const nextTotal = total + bytes.byteLength;
        if (nextTotal > limits.maxFileBytes) {
          finishWithError(zipSizeError(
            'FILE_TOO_LARGE', path, nextTotal, limits.maxFileBytes, 'entry'
          ));
          return;
        }
        if (acceptedBytes + nextTotal > limits.maxTotalBytes) {
          finishWithError(zipSizeError(
            'TOTAL_TOO_LARGE', path, acceptedBytes + nextTotal, limits.maxTotalBytes, 'content'
          ));
          return;
        }
        if (nextTotal > maximumForEntry) {
          finishWithError(zipSizeError(
            'TOTAL_TOO_LARGE', path, acceptedBytes + nextTotal, limits.maxTotalBytes, 'content'
          ));
          return;
        }
        if (nextTotal > output.byteLength) {
          const expanded = new Uint8Array(Math.min(
            maximumForEntry,
            Math.max(nextTotal, Math.max(1, output.byteLength * 2))
          ));
          expanded.set(output.subarray(0, total));
          output = expanded;
        }
        output.set(bytes, total);
        total = nextTotal;
      })
      .on('error', (error) => finishWithError(error))
      .on('end', () => {
        if (settled) return;
        if (declaredSize != null && total !== declaredSize) {
          finishWithError(new ZipImportValidationError(
            'SIZE_MISMATCH',
            `ZIP entry uncompressed size does not match its metadata: ${path}`,
            path
          ));
          return;
        }
        settled = true;
        resolve(output.subarray(0, total));
      })
      .resume();
  });
}

function validateSessionId(value, path) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) {
    throw new ZipImportValidationError(
      'UNSAFE_SESSION_ID',
      `Session id must be a string or safe integer in ZIP entry: ${path}`,
      path
    );
  }
  const id = String(value);
  if (
    !id
    || id !== id.trim()
    || id === '.'
    || id === '..'
    || id.includes('/')
    || id.includes('\\')
    || hasControlCharacter(id)
    || new TextEncoder().encode(id).byteLength > MAX_SESSION_ID_BYTES
  ) {
    throw new ZipImportValidationError(
      'UNSAFE_SESSION_ID',
      `Session id cannot be represented safely as an OPFS file name in ZIP entry: ${path}`,
      path
    );
  }
  return id;
}

function validateSessionMessageArray(messages, path) {
  if (!Array.isArray(messages) || messages.some((message) => !isPlainObject(message))) {
    throw new ZipImportValidationError(
      'INVALID_CONTENT',
      `Session message data must be an array of objects in ZIP entry: ${path}`,
      path
    );
  }
}

function sessionBodyId(path) {
  const parts = path.split('/');
  if (![SESSIONS_DIR, LEGACY_MESSAGES_DIR].includes(parts[0])) return null;
  if (parts.length !== 2 || !parts[1].endsWith('.json')) {
    throw new ZipImportValidationError(
      'INVALID_SESSION_PATH',
      `Session storage contains an unsupported ZIP entry path: ${path}`,
      path
    );
  }
  const filenameId = parts[1].slice(0, -'.json'.length);
  return validateSessionId(filenameId, path);
}

function validatePreparedMergeableEntry(path, bytes) {
  const bodyId = sessionBodyId(path);
  if (!shouldMergeIncomingFile(path) && bodyId == null) return null;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ZipImportValidationError(
      'INVALID_CONTENT',
      `ZIP entry is not valid UTF-8 text: ${path}`,
      path
    );
  }
  const data = parseMergeableFile(path, text);
  const expectsArray = [
    FOLDERS_FILE,
    'session.json',
    'chat.json',
    'chats.json',
  ].includes(path) || /^(sessions|messages)\/[^/]+\.json$/.test(path);
  const valid = expectsArray ? Array.isArray(data) : isPlainObject(data);
  if (!valid) {
    throw new ZipImportValidationError(
      'INVALID_CONTENT',
      `ZIP entry has invalid structured content: ${path}`,
      path
    );
  }
  if (bodyId != null) validateSessionMessageArray(data, path);
  return SESSION_INDEX_FILES.has(path) ? data : null;
}

function validatePreparedSessionData(prepared) {
  const indexedIds = new Set();
  const bodyIds = new Set();
  let hasSessionIndex = false;

  for (const entry of prepared) {
    if (SESSION_INDEX_FILES.has(entry.path)) {
      hasSessionIndex = true;
      const idsInIndex = new Set();
      for (const session of entry.structuredData) {
        if (!isPlainObject(session)) {
          throw new ZipImportValidationError(
            'INVALID_CONTENT',
            `Session index entries must be objects in ZIP entry: ${entry.path}`,
            entry.path
          );
        }
        if (!Object.prototype.hasOwnProperty.call(session, 'id')) {
          throw new ZipImportValidationError(
            'UNSAFE_SESSION_ID',
            `Session index entry is missing an id in ZIP entry: ${entry.path}`,
            entry.path
          );
        }
        const id = validateSessionId(session.id, entry.path);
        if (idsInIndex.has(id)) {
          throw new ZipImportValidationError(
            'DUPLICATE_SESSION_ID',
            `Session index contains duplicate id "${id}" in ZIP entry: ${entry.path}`,
            entry.path
          );
        }
        idsInIndex.add(id);
        indexedIds.add(id);
        if (Object.prototype.hasOwnProperty.call(session, 'messages')) {
          validateSessionMessageArray(session.messages, entry.path);
        }
      }
      continue;
    }

    const id = sessionBodyId(entry.path);
    if (id != null) bodyIds.add(id);
  }

  if (bodyIds.size > 0 && !hasSessionIndex) {
    const [id] = bodyIds;
    throw new ZipImportValidationError(
      'INCONSISTENT_SESSION_DATA',
      `Session message body "${id}" has no session index in the ZIP archive`
    );
  }
  for (const id of indexedIds) {
    if (!bodyIds.has(id)) {
      throw new ZipImportValidationError(
        'INCONSISTENT_SESSION_DATA',
        `Session index id "${id}" has no matching message body in the ZIP archive`
      );
    }
  }
  for (const id of bodyIds) {
    if (!indexedIds.has(id)) {
      throw new ZipImportValidationError(
        'INCONSISTENT_SESSION_DATA',
        `Session message body "${id}" has no matching index entry in the ZIP archive`
      );
    }
  }
}

async function preflightZipImport(zip, options = {}) {
  const limits = zipImportLimits(options);
  const rawEntries = Object.entries(zip.files);
  if (rawEntries.length > limits.maxEntries) {
    throw new ZipImportValidationError(
      'TOO_MANY_ENTRIES',
      `ZIP contains ${rawEntries.length} entries; the limit is ${limits.maxEntries}`
    );
  }

  const entries = [];
  const pathKinds = new Map();
  let declaredTotal = 0;

  // Validate every name and all declared sizes before decompressing anything.
  for (const [path, file] of rawEntries) {
    const normalizedPath = validateZipEntryPath(path, file.dir, 'name');
    const fileNamePath = validateZipEntryPath(file.name, file.dir, 'file name');
    if (normalizedPath !== fileNamePath) {
      throw zipPathError('UNSAFE_PATH', path, 'JSZip entry names disagree');
    }
    if (file.unsafeOriginalName != null) {
      validateZipEntryPath(file.unsafeOriginalName, file.dir, 'unsafeOriginalName');
    }

    const kind = file.dir ? 'directory' : 'file';
    const existingKind = pathKinds.get(normalizedPath);
    if (existingKind && existingKind !== kind) {
      throw zipPathError('PATH_CONFLICT', path, 'the same path is both a file and directory');
    }
    pathKinds.set(normalizedPath, kind);

    if (file.dir) continue;
    const declaredSize = declaredZipEntrySize(file, normalizedPath);
    if (declaredSize != null && declaredSize > limits.maxFileBytes) {
      throw zipSizeError(
        'FILE_TOO_LARGE', normalizedPath, declaredSize, limits.maxFileBytes, 'entry'
      );
    }
    if (declaredSize != null) {
      declaredTotal += declaredSize;
      if (declaredTotal > limits.maxTotalBytes) {
        throw zipSizeError(
          'TOTAL_TOO_LARGE', normalizedPath, declaredTotal, limits.maxTotalBytes, 'content'
        );
      }
    }
    entries.push({ path: normalizedPath, file, declaredSize });
  }

  const filePaths = new Set(entries.map((entry) => entry.path));
  for (const path of filePaths) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const ancestor = parts.slice(0, i).join('/');
      if (filePaths.has(ancestor)) {
        throw zipPathError('PATH_CONFLICT', path, `file ancestor "${ancestor}" blocks the path`);
      }
    }
  }

  // Decompress and verify all actual sizes before opening OPFS for writes.
  const prepared = [];
  let actualTotal = 0;
  for (const entry of entries) {
    const bytes = await readZipEntryBytes(
      entry.file,
      entry.path,
      entry.declaredSize,
      actualTotal,
      limits
    );
    const structuredData = validatePreparedMergeableEntry(entry.path, bytes);
    actualTotal += bytes.byteLength;
    // Keep only the session indexes for cross-file validation. Retaining
    // both decoded JSON and inflated bytes here multiplies peak memory.
    prepared.push({ path: entry.path, file: entry.file, size: bytes.byteLength, structuredData });
  }
  validatePreparedSessionData(prepared);
  return prepared;
}

function isFileSystemTypeMismatch(error) {
  return error?.name === 'TypeMismatchError'
    || /is not a (?:file|directory)/i.test(String(error?.message || ''));
}

async function validateImportDestinationPaths(preparedEntries) {
  const root = await getRootDir();
  for (const { path } of preparedEntries) {
    const parts = path.split('/');
    const fileName = parts.pop();
    let dir = root;
    let parentMissing = false;
    for (const part of parts) {
      try {
        dir = await dir.getDirectoryHandle(part);
      } catch (error) {
        if (isFileSystemTypeMismatch(error)) {
          throw new ZipImportValidationError(
            'PATH_CONFLICT',
            `Existing file blocks ZIP path: ${path}`,
            path
          );
        }
        if (isMissingFileSystemEntry(error)) {
          parentMissing = true;
          break;
        }
        throw error;
      }
    }
    if (parentMissing) continue;
    try {
      await dir.getDirectoryHandle(fileName);
      throw new ZipImportValidationError(
        'PATH_CONFLICT',
        `Existing directory blocks ZIP file: ${path}`,
        path
      );
    } catch (error) {
      if (error instanceof ZipImportValidationError) throw error;
      if (isMissingFileSystemEntry(error) || isFileSystemTypeMismatch(error)) continue;
      throw error;
    }
  }
}

/**
 * Import data from a zip file.
 * @param {Blob} blob
 */
export async function importFromZip(blob, options = {}) {
  const limits = zipImportLimits(options);
  const archiveBytes = typeof Blob !== 'undefined' && blob instanceof Blob
    ? blob.size
    : (blob?.byteLength ?? null);
  if (
    archiveBytes != null
    && (!Number.isSafeInteger(Number(archiveBytes)) || Number(archiveBytes) > limits.maxArchiveBytes)
  ) {
    throw new ZipImportValidationError(
      'ARCHIVE_TOO_LARGE',
      `ZIP archive exceeds the ${limits.maxArchiveBytes} byte compressed-input limit`
    );
  }
  // Both passes must see identical input, including when a caller owns a
  // mutable Uint8Array. A File/Blob already provides a private snapshot.
  const zipInput = typeof Blob !== 'undefined' && blob instanceof Blob
    ? await blob.arrayBuffer()
    : new Uint8Array(blob instanceof ArrayBuffer ? blob.slice(0) : blob);
  const zip = await JSZip.loadAsync(zipInput);
  const preparedEntries = await preflightZipImport(zip, { ...options, ...limits });
  await validateImportDestinationPaths(preparedEntries);
  const importedPaths = [];

  try {
    // Message bodies precede their indexes so an interrupted import cannot
    // expose a new session whose message file has not been written yet.
    const orderedEntries = [...preparedEntries].sort((left, right) => {
      const indexWeight = (path) => (
        ['session.json', 'chat.json', 'chats.json'].includes(path) ? 1 : 0
      );
      return indexWeight(left.path) - indexWeight(right.path);
    });
    // Reinflate one validated entry at a time in commit order.
    let writtenBytes = 0;
    for (const { path, file, size } of orderedEntries) {
      const bytes = await readZipEntryBytes(file, path, size, writtenBytes, limits);
      writtenBytes += bytes.byteLength;
      const parts = path.split('/');
      const fileName = parts.pop();
      const dir = await getDirectory(...parts);
      if (shouldMergeIncomingFile(path)) {
        await writeIncomingText(
          dir,
          fileName,
          new TextDecoder().decode(bytes),
          path,
          { internal: true }
        );
      } else {
        await writeText(dir, fileName, bytes, { internal: true });
      }
      importedPaths.push(path);
    }
  } finally {
    // A quota or I/O failure can still occur after preflight. Always expose
    // completed writes so caches and sync state cannot silently miss them.
    notifyOpfsMutation(importedPaths, 'write');
  }
}

// ─── File Manager Operations ──────────────────────────────────────────────────

/**
 * Load files from a directory (depth 1).
 * @param {string} [dirName] - Directory name relative to root (undefined for root)
 * @returns {Promise<{id: string, name: string, type: string, children: Array}|Array>}
 */
export async function loadFiles(dirName) {
  const dir = dirName ? await getDirectory(...dirName.split('/')) : await getRootDir();
  const children = [];

  for (const { name, kind } of await listEntries(dir)) {
    if (kind === 'file') {
      const file = await (await dir.getFileHandle(name)).getFile();
      children.push({
        id: `file-${dirName || 'root'}-${name}`,
        name,
        type: 'file',
        size: file.size,
        lastModified: file.lastModified,
        fileName: name,
        category: dirName || 'root',
        parentDir: dirName,
      });
    } else {
      const subdir = await dir.getDirectoryHandle(name);
      const subChildren = [];
      for (const { name: subName, kind: subKind } of await listEntries(subdir)) {
        if (subKind === 'file') {
          const subFile = await (await subdir.getFileHandle(subName)).getFile();
          subChildren.push({
            id: `file-${dirName ? `${dirName}/${name}` : name}-${subName}`,
            name: subName,
            type: 'file',
            size: subFile.size,
            lastModified: subFile.lastModified,
            fileName: subName,
            category: dirName ? `${dirName}/${name}` : name,
            parentDir: dirName ? `${dirName}/${name}` : name,
          });
        } else {
          subChildren.push({
            id: `dir-${dirName ? `${dirName}/${name}` : name}-${subName}`,
            name: subName,
            type: 'directory',
            children: [],
            parentDir: dirName ? `${dirName}/${name}` : name,
          });
        }
      }
      children.push({
        id: `dir-${dirName || 'root'}-${name}`,
        name,
        type: 'directory',
        children: subChildren,
        parentDir: dirName,
      });
    }
  }

  if (!dirName || /^(sessions|messages)(\/|$)/.test(dirName)) {
    addCloudFiles(children, dirName, (await cloudIndex()).files);
  }

  // Return tree structure for root, array for subdirectories
  return dirName
    ? children
    : { id: 'root', name: '/', type: 'directory', children };
}

/**
 * Load contents of a directory (alias for loadFiles with dirName).
 * @param {string} dirName - Directory name relative to root
 * @returns {Promise<Array>}
 */

/**
 * Save a file to a directory.
 * @param {string} fileName - Name of the file
 * @param {Blob} blob - The file blob
 * @param {string} [dirName] - Directory name relative to root (undefined for 'files' default)
 */
export async function saveFile(fileName, blob, dirName) {
  const dir = dirName === null
    ? await getRootDir()
    : dirName
    ? await getDirectory(...pathParts(dirName))
    : await getDirectory('files');
  const localPath = dirName === null ? fileName : dirName ? `${normalizeLocalPath(dirName)}/${fileName}` : `files/${fileName}`;
  const id = cloudSessionId(localPath);
  const write = () => writeText(dir, fileName, blob, { localPath });
  return id ? withSessionFileLock(id, write) : write();
}

/**
 * Delete a file or directory.
 * @param {string} fileName
 * @param {string} category - 'root', 'sessions', 'uploads', or directory path (e.g. 'folder/subfolder')
 * @param {boolean} isDirectory - whether to delete recursively
 */
export async function deleteFile(fileName, category, isDirectory = false) {
  const dir =
    category === 'root' || category === null
      ? await getRootDir()
      : category === 'sessions'
      ? await getDirectory('sessions')
      : category === 'messages'
      ? await getDirectory('messages')
      : category === 'files'
      ? await getDirectory('files')
      : category
      ? await getDirectory(...category.split('/').filter(Boolean))
      : await getDirectory('files');

  const localPath = category === 'root' || category === null
    ? fileName
    : category ? `${normalizeLocalPath(category)}/${fileName}` : `files/${fileName}`;
  const index = /^(sessions|messages)(\/|$)/.test(localPath) ? await cloudIndex() : null;
  const cloudPaths = index ? [...index.files.keys()].filter((path) =>
    path === localPath || (isDirectory && path.startsWith(`${localPath}/`))) : [];
  try {
    await removeDirectoryEntry(dir, fileName, { recursive: isDirectory });
  } catch (error) {
    if (!cloudPaths.length || !isMissingFileSystemEntry(error)) throw error;
  }
  await deleteCloudPaths(cloudPaths, index);
  if (!cloudPaths.includes(localPath)) notifyOpfsMutation(localPath, 'delete');
}

async function localEntryExists(dirHandle, name) {
  try {
    await dirHandle.getFileHandle(name);
    return true;
  } catch { /* ignore */ }

  try {
    await dirHandle.getDirectoryHandle(name);
    return true;
  } catch { /* ignore */ }

  return false;
}

async function copyLocalDirectory(sourceDir, targetDir) {
  for (const { name, kind } of await listEntries(sourceDir)) {
    if (kind === 'directory') {
      const sourceChild = await sourceDir.getDirectoryHandle(name);
      const targetChild = await targetDir.getDirectoryHandle(name, { create: true });
      await copyLocalDirectory(sourceChild, targetChild);
      continue;
    }

    const file = await (await sourceDir.getFileHandle(name)).getFile();
    await writeText(targetDir, name, file, { internal: true });
  }
}

/**
 * Move a file or directory to an existing target directory.
 * @param {string} sourcePath - Path relative to OPFS root
 * @param {string} targetDirName - Target directory path relative to OPFS root
 * @param {boolean} isDirectory - Whether the source is a directory
 * @returns {Promise<{success: boolean, message: string}>}
 */
export async function moveFile(sourcePath, targetDirName, isDirectory = false) {
  const safeSourcePath = normalizeLocalPath(sourcePath);
  const safeTargetDir = normalizeLocalPath(targetDirName);
  const sourceParts = pathParts(safeSourcePath);
  const sourceName = sourceParts.pop();

  if (!sourceName) throw new Error('Source path is required');

  const sourceParentPath = sourceParts.join('/');
  if (sourceParentPath === safeTargetDir) {
    return { success: true, message: 'Already in target directory' };
  }

  if (isDirectory && (safeTargetDir === safeSourcePath || safeTargetDir.startsWith(`${safeSourcePath}/`))) {
    throw new Error('Cannot move a directory into itself');
  }

  const targetPath = normalizeLocalPath(safeTargetDir ? `${safeTargetDir}/${sourceName}` : sourceName);
  if (targetPath === safeSourcePath) {
    return { success: true, message: 'Already in target directory' };
  }

  const sourceParent = sourceParts.length > 0
    ? await getExistingDirectory(...sourceParts)
    : await getRootDir();
  const targetParent = safeTargetDir
    ? await getExistingDirectory(...pathParts(safeTargetDir))
    : await getRootDir();

  if (await localEntryExists(targetParent, sourceName)) {
    throw new Error('Destination already exists');
  }

  let targetCreated = false;
  try {
    if (isDirectory) {
      const sourceDir = await sourceParent.getDirectoryHandle(sourceName);
      const targetDir = await targetParent.getDirectoryHandle(sourceName, { create: true });
      targetCreated = true;
      await copyLocalDirectory(sourceDir, targetDir);
      await removeDirectoryEntry(sourceParent, sourceName, { recursive: true });
      notifyOpfsMutation(safeSourcePath, 'delete');
      notifyOpfsMutation(targetPath, 'mkdir');
      return { success: true, message: 'Directory moved' };
    }

    const file = await (await sourceParent.getFileHandle(sourceName)).getFile();
    await writeText(targetParent, sourceName, file, { internal: true });
    targetCreated = true;
    await removeDirectoryEntry(sourceParent, sourceName);
    notifyOpfsMutation(safeSourcePath, 'delete');
    notifyOpfsMutation(targetPath, 'write');
    return { success: true, message: 'File moved' };
  } catch (err) {
    if (targetCreated) {
      try { await removeDirectoryEntry(targetParent, sourceName, { recursive: true }); } catch { /* ignore cleanup */ }
    }
    throw err;
  }
}

/**
 * Get a file as Blob.
 * @param {string} fileName
 * @param {string} category - 'root', 'sessions', 'uploads', or directory name
 * @returns {Promise<Blob>}
 */
export async function getFileBlob(fileName, category) {
  const dir =
    category === 'root' || category === null
      ? await getRootDir()
      : category === 'sessions'
      ? await getDirectory('sessions')
      : category === 'messages'
      ? await getDirectory('messages')
      : category === 'files'
      ? await getDirectory('files')
      : category
      ? await getDirectory(...pathParts(category))
      : await getDirectory('files');

  try {
    const fileHandle = await dir.getFileHandle(fileName);
    return await fileHandle.getFile();
  } catch (error) {
    if (isMissingFileSystemEntry(error)) {
      const cloud = await cloudBlob(`${category}/${fileName}`);
      if (cloud) return cloud;
    }
    throw error;
  }
}

/**
 * Create a new file in a directory.
 * @param {string} fileName - Name of the file to create
 * @param {string} [dirName] - Directory name relative to root (undefined for root)
 * @returns {Promise<void>}
 */
export async function createFile(fileName, dirName) {
  const dir = dirName ? await getDirectory(...pathParts(dirName)) : await getRootDir();
  await writeText(dir, fileName, '', { localPath: dirName ? `${normalizeLocalPath(dirName)}/${fileName}` : fileName });
}

/**
 * Create a new directory.
 * @param {string} dirName - Name of the directory to create
 * @param {string} [parentDirName] - Parent directory name relative to root (undefined for root)
 * @returns {Promise<void>}
 */
export async function createDirectory(dirName, parentDirName) {
  const parentDir = parentDirName ? await getDirectory(...pathParts(parentDirName)) : await getRootDir();
  await parentDir.getDirectoryHandle(dirName, { create: true });
  notifyOpfsMutation(parentDirName ? `${normalizeLocalPath(parentDirName)}/${dirName}` : dirName, 'mkdir');
}

/**
 * Read text content from a file.
 * @param {string} fileName - Name of the file to read
 * @param {string} [dirName] - Directory name relative to root (undefined for root)
 * @returns {Promise<string>}
 */
export async function readFileContent(fileName, dirName) {
  if (cloudSessionId(`${dirName}/${fileName}`)) return (await getFileBlob(fileName, dirName)).text();
  const dir = dirName ? await getDirectory(...pathParts(dirName)) : await getRootDir();
  return (await (await dir.getFileHandle(fileName)).getFile()).text();
}

/**
 * Save text content to a file.
 * @param {string} fileName - Name of the file to save
 * @param {string} content - Text content to save
 * @param {string} [dirName] - Directory name relative to root (undefined for root)
 * @returns {Promise<void>}
 */
export async function saveFileContent(fileName, content, dirName) {
  const dir = dirName ? await getDirectory(...pathParts(dirName)) : await getRootDir();
  const localPath = dirName ? `${normalizeLocalPath(dirName)}/${fileName}` : fileName;
  const id = cloudSessionId(localPath);
  const write = () => writeText(dir, fileName, content, { localPath });
  return id ? withSessionFileLock(id, write) : write();
}

// ─── Memory Operations ────────────────────────────────────────────────────────

const MEMORY_DIR = 'memory';

/**
 * Read a memory file from OPFS.
 * @param {string} filename - MEMORY.md or USER.md
 * @returns {Promise<string>}
 */
export async function readMemoryFile(filename) {
  try {
    const dir = await getDirectory(MEMORY_DIR);
    return await readText(dir, filename);
  } catch {
    return null;
  }
}

/**
 * Write a memory file to OPFS (overwrite).
 * @param {string} filename - MEMORY.md or USER.md
 * @param {string} content
 */
export async function writeMemoryFile(filename, content) {
  const dir = await getDirectory(MEMORY_DIR);
  await writeText(dir, filename, content, { localPath: `${MEMORY_DIR}/${filename}` });
}

/**
 * Delete a memory file.
 * @param {string} filename - MEMORY.md or USER.md
 */
export async function deleteMemoryFile(filename) {
  try {
    const dir = await getDirectory(MEMORY_DIR);
    if (await deleteEntry(dir, filename)) {
      notifyOpfsMutation(`${MEMORY_DIR}/${filename}`, 'delete');
    }
  } catch (error) {
    if (!isMissingFileSystemEntry(error)) throw error;
  }
}

// ─── Skill Operations ─────────────────────────────────────────────────────────

const SKILLS_DIR = 'skills';

/**
 * List all skill directories.
 * @returns {Promise<Array<{ name: string }>>}
 */
export async function listSkillDirs() {
  try {
    const dir = await getDirectory(SKILLS_DIR);
    const skills = [];
    for (const { name, kind } of await listEntries(dir)) {
      if (kind === 'directory') {
        skills.push({ name });
      }
    }
    return skills;
  } catch {
    return [];
  }
}

/**
 * Read a file from a skill directory.
 * @param {string} skillName - Skill directory name
 * @param {string} filename - File to read (e.g., SKILL.md)
 * @returns {Promise<string|null>}
 */
export async function readSkillFile(skillName, filename) {
  try {
    const dir = await getDirectory(SKILLS_DIR, skillName);
    return await readText(dir, filename);
  } catch {
    return null;
  }
}

/**
 * Write a file to a skill directory.
 * @param {string} skillName - Skill directory name
 * @param {string} filename - File to write (e.g., SKILL.md)
 * @param {string} content
 */
export async function writeSkillFile(skillName, filename, content) {
  const dir = await getDirectory(SKILLS_DIR, skillName);
  await writeText(dir, filename, content, { localPath: `${SKILLS_DIR}/${skillName}/${filename}` });
}

/**
 * List files in a skill's references directory.
 * @param {string} skillName
 * @returns {Promise<Array<{ name: string }>>}
 */
export async function listSkillRefs(skillName) {
  try {
    const dir = await getDirectory(SKILLS_DIR, skillName, 'references');
    const refs = [];
    for (const { name, kind } of await listEntries(dir)) {
      if (kind === 'file') refs.push({ name });
    }
    return refs;
  } catch {
    return [];
  }
}

/**
 * Read a reference file from a skill.
 * @param {string} skillName
 * @param {string} filename
 * @returns {Promise<string|null>}
 */
export async function readSkillRef(skillName, filename) {
  try {
    const dir = await getDirectory(SKILLS_DIR, skillName, 'references');
    return await readText(dir, filename);
  } catch {
    return null;
  }
}

// ─── Agent Workspace Operations ───────────────────────────────────────────────

const WORKSPACE_DIR = 'workspace';

/**
 * Resolve the workspace directory name for an agent (uses the stable agent ID).
 * @param {string} agentId
 * @returns {Promise<string>}
 */
async function resolveWorkspaceName(agentId) {
  try {
    return await getWorkspaceDirName(agentId);
  } catch {
    return agentId;
  }
}

/**
 * Get a directory handle within an agent's workspace.
 * @param {string} agentId
 * @param  {...string} pathParts
 * @returns {Promise<FileSystemDirectoryHandle>}
 */
export async function getAgentDir(agentId, ...pathParts) {
  const name = await resolveWorkspaceName(agentId);
  return getDirectory(WORKSPACE_DIR, name, ...pathParts);
}

/**
 * Get the memory directory for an agent.
 * @param {string} agentId
 * @returns {Promise<FileSystemDirectoryHandle>}
 */
export async function getAgentMemoryDir(agentId) {
  const name = await resolveWorkspaceName(agentId);
  return getDirectory(WORKSPACE_DIR, name, 'memory');
}

/**
 * Get the skills directory for an agent.
 * @param {string} agentId
 * @returns {Promise<FileSystemDirectoryHandle>}
 */
async function getAgentSkillsDir(agentId) {
  const name = await resolveWorkspaceName(agentId);
  return getDirectory(WORKSPACE_DIR, name, 'skills');
}

/**
 * Get the files directory for an agent.
 * @param {string} agentId
 * @returns {Promise<FileSystemDirectoryHandle>}
 */
export async function getAgentFilesDir(agentId) {
  const name = await resolveWorkspaceName(agentId);
  return getDirectory(WORKSPACE_DIR, name, 'files');
}

/**
 * Read the agent's AGENTS.md identity file.
 * @param {string} agentId
 * @returns {Promise<string|null>}
 */
export async function readAgentAgentsFile(agentId) {
  const dir = await getAgentDir(agentId);
  // readText already handles missing files. An I/O failure must never
  // authorize writing a fresh template over an existing identity.
  return readText(dir, 'AGENTS.md');
}

/**
 * Write the agent's AGENTS.md identity file.
 * @param {string} agentId
 * @param {string} content
 */
export async function writeAgentAgentsFile(agentId, content) {
  const dir = await getAgentDir(agentId);
  const name = await resolveWorkspaceName(agentId);
  await writeText(dir, 'AGENTS.md', content, { localPath: `${WORKSPACE_DIR}/${name}/AGENTS.md` });
}

// Agent-scoped memory operations

export async function readAgentMemoryFile(agentId, filename) {
  try {
    const dir = await getAgentMemoryDir(agentId);
    return await readText(dir, filename);
  } catch {
    return null;
  }
}

export async function writeAgentMemoryFile(agentId, filename, content) {
  const dir = await getAgentMemoryDir(agentId);
  const name = await resolveWorkspaceName(agentId);
  await writeText(dir, filename, content, { localPath: `${WORKSPACE_DIR}/${name}/memory/${filename}` });
}

export async function deleteAgentMemoryFile(agentId, filename) {
  try {
    const dir = await getAgentMemoryDir(agentId);
    if (await deleteEntry(dir, filename)) {
      const name = await resolveWorkspaceName(agentId);
      notifyOpfsMutation(`${WORKSPACE_DIR}/${name}/memory/${filename}`, 'delete');
    }
  } catch (error) {
    if (!isMissingFileSystemEntry(error)) throw error;
  }
}

// Agent-scoped skill operations

export async function listAgentSkillDirs(agentId) {
  try {
    const dir = await getAgentSkillsDir(agentId);
    const skills = [];
    for (const { name, kind } of await listEntries(dir)) {
      if (kind === 'directory') {
        skills.push({ name });
      }
    }
    return skills;
  } catch {
    return [];
  }
}

export async function readAgentSkillFile(agentId, skillName, filename) {
  try {
    const dir = await getAgentSkillsDir(agentId);
    const skillDir = await dir.getDirectoryHandle(skillName);
    return await readText(skillDir, filename);
  } catch {
    return null;
  }
}

export async function writeAgentSkillFile(agentId, skillName, filename, content) {
  return withAgentWorkspaceMutation(agentId, 'skills', async () => {
    const dir = await getAgentSkillsDir(agentId);
    const skillDir = await dir.getDirectoryHandle(skillName, { create: true });
    const name = await resolveWorkspaceName(agentId);
    await writeText(skillDir, filename, content, { localPath: `${WORKSPACE_DIR}/${name}/skills/${skillName}/${filename}` });
  });
}

export async function listAgentSkillRefs(agentId, skillName) {
  try {
    const dir = await getAgentSkillsDir(agentId);
    const skillDir = await dir.getDirectoryHandle(skillName);
    const refsDir = await skillDir.getDirectoryHandle('references');
    const refs = [];
    for (const { name, kind } of await listEntries(refsDir)) {
      if (kind === 'file') refs.push({ name });
    }
    return refs;
  } catch {
    return [];
  }
}

export async function readAgentSkillRef(agentId, skillName, filename) {
  try {
    const dir = await getAgentSkillsDir(agentId);
    const skillDir = await dir.getDirectoryHandle(skillName);
    const refsDir = await skillDir.getDirectoryHandle('references');
    return await readText(refsDir, filename);
  } catch {
    return null;
  }
}

export async function writeAgentSkillRef(agentId, skillName, filename, content) {
  return withAgentWorkspaceMutation(agentId, 'skills', async () => {
    const dir = await getAgentSkillsDir(agentId);
    const skillDir = await dir.getDirectoryHandle(skillName, { create: true });
    const refsDir = await skillDir.getDirectoryHandle('references', { create: true });
    const name = await resolveWorkspaceName(agentId);
    await writeText(refsDir, filename, content, { localPath: `${WORKSPACE_DIR}/${name}/skills/${skillName}/references/${filename}` });
  });
}

// Agent-scoped file operations

export async function listAgentFiles(agentId, path = '') {
  const safePath = normalizeWorkspaceRelativePath(path, { allowEmpty: true });
  const dir = safePath
    ? await getAgentDir(agentId, 'files', ...pathParts(safePath))
    : await getAgentFilesDir(agentId);
  const children = [];
  for (const { name, kind } of await listEntries(dir)) {
    if (kind === 'file') {
      const file = await (await dir.getFileHandle(name)).getFile();
      children.push({
        id: `file-${agentId}-${safePath ? `${safePath}/` : ''}${name}`,
        name,
        type: 'file',
        size: file.size,
        lastModified: file.lastModified,
      });
    } else {
      children.push({
        id: `dir-${agentId}-${safePath ? `${safePath}/` : ''}${name}`,
        name,
        type: 'directory',
        children: [],
      });
    }
  }
  return children;
}

export async function readAgentFile(agentId, path) {
  const safePath = normalizeWorkspaceRelativePath(path);
  const parts = pathParts(safePath);
  const fileName = parts.pop();
  const dir = parts.length > 0
    ? await getAgentDir(agentId, 'files', ...parts)
    : await getAgentFilesDir(agentId);
  return await readText(dir, fileName);
}

export async function readAgentFileBlob(agentId, path) {
  const safePath = normalizeWorkspaceRelativePath(path);
  const parts = pathParts(safePath);
  const fileName = parts.pop();
  const dir = parts.length > 0
    ? await getAgentDir(agentId, 'files', ...parts)
    : await getAgentFilesDir(agentId);
  const fileHandle = await dir.getFileHandle(fileName);
  return fileHandle.getFile();
}

export async function getAgentFileInfo(agentId, path) {
  const safePath = normalizeWorkspaceRelativePath(path);
  const parts = pathParts(safePath);
  const fileName = parts.pop();
  const dir = parts.length > 0
    ? await getAgentDir(agentId, 'files', ...parts)
    : await getAgentFilesDir(agentId);
  const fileHandle = await dir.getFileHandle(fileName);
  const file = await fileHandle.getFile();
  return {
    name: file.name,
    type: file.type,
    size: file.size,
    lastModified: file.lastModified,
  };
}

export async function writeAgentFile(agentId, path, content) {
  const safePath = normalizeWorkspaceRelativePath(path);
  return withAgentWorkspaceMutation(agentId, 'files', async () => {
    const parts = pathParts(safePath);
    const fileName = parts.pop();
    const dir = parts.length > 0
      ? await getAgentDir(agentId, 'files', ...parts)
      : await getAgentFilesDir(agentId);
    const name = await resolveWorkspaceName(agentId);
    await writeText(dir, fileName, content, { localPath: `${WORKSPACE_DIR}/${name}/files/${safePath}` });
  });
}
