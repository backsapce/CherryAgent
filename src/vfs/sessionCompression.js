import { Buffer } from 'buffer';
import { gzipJson, gunzipJson } from './compression.js';
import { parseHotFileBody } from './sessionArchive.js';

export const SESSION_COMPRESSION_DAYS = [1, 3, 7, 15, 30, 60, 90];

export function normalizeSessionCompression(value) {
  const days = Number(value?.days);
  return {
    enabled: value?.enabled === true,
    days: SESSION_COMPRESSION_DAYS.includes(days) ? days : 15,
  };
}

// Keep the existing structured path. A rename would create a sync tombstone
// for the session itself. The payload contains the entire previous body (bare
// messages or v1 tail with references to already compressed chunks).
export function isCompressedSessionBody(value) {
  return value?.v === 2 && typeof value.gzip === 'string';
}

export async function compressSessionBody(body) {
  if (!parseHotFileBody(body)) throw new Error('Invalid session body for compression');
  const bytes = await gzipJson(body);
  return { v: 2, gzip: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64') };
}

export async function expandSessionBody(value, maxBytes) {
  if (!isCompressedSessionBody(value)) return value;
  const body = await gunzipJson(Buffer.from(value.gzip, 'base64'), maxBytes);
  if (!parseHotFileBody(body)) throw new Error('Invalid compressed session body');
  return body;
}
