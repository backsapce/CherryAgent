function timestampFromGeneratedId(id) {
  const value = parseInt(String(id || '').slice(0, 8), 36);
  const min = new Date('2000-01-01T00:00:00Z').getTime();
  const max = new Date('2100-01-01T00:00:00Z').getTime();
  return Number.isFinite(value) && value >= min && value <= max ? value : 0;
}

function sessionTimestamp(session) {
  if (Number.isFinite(session?.updatedAtMs)) return session.updatedAtMs;
  let latest = timestampFromGeneratedId(session?.id);
  for (const message of session?.messages || []) {
    latest = Math.max(latest, timestampFromGeneratedId(message.id));
  }
  return latest;
}

// Only an explicitly incomplete archive can need an older prefix restored.
export const incompleteSessionViews = new WeakMap();

// Deterministic tie breaker for metadata with identical edit times.
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map(
    (key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`
  ).join(',')}}`;
}

export function sessionDataChanged(left, right) {
  if (left === right) return false;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return true;
  // Compare immutable snapshots without serializing large transcripts or
  // inline images. Reused parts of the history only need an identity check.
  if (Array.isArray(left)) {
    return !Array.isArray(right) || left.length !== right.length
      || left.some((item, i) => sessionDataChanged(item, right[i]));
  }
  const keys = Object.keys(left);
  return Array.isArray(right) || keys.length !== Object.keys(right).length
    || keys.some((key) => !Object.hasOwn(right, key) || sessionDataChanged(left[key], right[key]));
}

// Compare versions of one conversation. A server cursor only orders
// snapshots of the same run. Device clocks may disagree after reconnecting.
export function compareSessionVersions(left, right) {
  const a = left?.remoteRun;
  const b = right?.remoteRun;
  if (a?.id && a.id === b?.id) {
    const progress = (Number(a.sequence) || 0) - (Number(b.sequence) || 0);
    if (progress) return progress;
    if (a.replyId === b.replyId) {
      const finished = (run) => ['idle', 'completed', 'error', 'aborted', 'interrupted'].includes(run.status);
      if (finished(a) !== finished(b)) return finished(a) ? 1 : -1;
    }
  }
  const lastLeft = left?.messages?.at(-1);
  const lastRight = right?.messages?.at(-1);
  if (lastLeft?.id && lastLeft.id === lastRight?.id) {
    const progress = (Number(lastLeft.remoteEventSequence) || 0) - (Number(lastRight.remoteEventSequence) || 0);
    if (progress) return progress;
  }
  const editedAt = (session) => Math.max(sessionTimestamp(session), Number(session?.manualTitleAtMs) || 0,
    Number(session?.autoTitleGeneratedAtMs) || 0);
  return editedAt(left) - editedAt(right);
}

export function sessionMetadataOnly(session) {
  if (!Object.hasOwn(session, 'messages')) return session;
  const { messages: _messages, ...metadata } = session;
  return metadata;
}

// A deferred save can have been made while an earlier archive chunk
// was missing. If the exact old tail is still present, restore its missing
// prefix. This is a completed read, not a second edit to the conversation.
function recoverMissingPrefix(baseline, current, saved) {
  const original = baseline?.messages;
  if (!incompleteSessionViews.has(original) || !original?.length
    || saved.messages.length <= original.length || current.messages.length <= original.length) return;
  const count = saved.messages.length - original.length;
  if (sessionDataChanged(original, saved.messages.slice(count))
    || sessionDataChanged(original, current.messages.slice(0, original.length))) return;
  return { ...current, messages: [...saved.messages.slice(0, count), ...current.messages] };
}

// The index alone can settle a stale recovery journal when another device
// already advanced the same conversation. There is no need to download a
// cloud-only transcript to discard a strictly older checkpoint.
function savedVersionWins(saved, current, baseline) {
  if (!saved || !current) return false;
  const metadata = sessionMetadataOnly(saved);
  if (baseline && !sessionDataChanged(metadata, sessionMetadataOnly(baseline))) return false;
  return compareSessionVersions(metadata, sessionMetadataOnly(current)) > 0;
}

function selectSession(baseline, current, saved, bodyChanged) {
  const order = compareSessionVersions(current, saved);
  const storedBodyChanged = Array.isArray(saved.messages) && sessionDataChanged(saved.messages, baseline?.messages);
  const storedMetadataChanged = !baseline || sessionDataChanged(sessionMetadataOnly(saved), sessionMetadataOnly(baseline));
  if (!storedBodyChanged && !storedMetadataChanged) {
    if (order < 0 && current.remoteRun?.id && current.remoteRun.id === saved.remoteRun?.id) return saved;
    return bodyChanged || !saved.messages ? current : { ...current, messages: saved.messages };
  }
  if (storedBodyChanged && bodyChanged) {
    const complete = recoverMissingPrefix(baseline, current, saved);
    if (complete) return complete;
  }
  const localWins = order > 0 || (!order && stableStringify(sessionMetadataOnly(current))
    > stableStringify(sessionMetadataOnly(saved)));
  if (!localWins && (!bodyChanged || saved.messages)) return saved;
  // A lazily unloaded body is unknown. A metadata edit must never turn it
  // into an empty history or write an unchanged stale body back over a pull.
  if (!bodyChanged) return saved.messages ? { ...current, messages: saved.messages } : sessionMetadataOnly(current);
  return localWins ? current : { ...saved, messages: current.messages };
}

function sessionsById(sessions) {
  const byId = new Map();
  for (const session of sessions || []) {
    if (session?.id != null) byId.set(String(session.id), session);
  }
  return byId;
}

export function sessionCreatedAt(session) {
  if (Number.isFinite(session?.createdAtMs)) return session.createdAtMs;
  return timestampFromGeneratedId(session?.id) || null;
}

export function sortSessions(sessions, sortBy = 'updatedAt') {
  const timestamp = sortBy === 'createdAt'
    ? sessionCreatedAt
    : sessionTimestamp;
  return [...(sessions || [])].sort((a, b) => timestamp(b) - timestamp(a));
}

const immutableNodes = new WeakSet();
const NOT_JSON_DATA = Symbol('not-json-data');

function copySessionData(value, ancestors) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || value === undefined) return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value || 0 : null;
  if (typeof value !== 'object') return NOT_JSON_DATA;
  if (immutableNodes.has(value)) return value;
  const array = Array.isArray(value);
  if (
    Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)
    || 'toJSON' in value
    || ancestors.has(value)
  ) return NOT_JSON_DATA;

  const copy = array ? [] : {};
  ancestors.add(value);
  const copyProperty = (key) => {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property || !Object.hasOwn(property, 'value')) return false;
    const child = copySessionData(property.value, ancestors);
    if (child === NOT_JSON_DATA) return false;
    if (array) copy.push(child === undefined ? null : child);
    else if (child !== undefined) Object.defineProperty(copy, key, { value: child, enumerable: true });
    return true;
  };
  if (array) {
    for (let i = 0; i < value.length; i += 1) if (!copyProperty(i)) return NOT_JSON_DATA;
  } else {
    for (const key of Object.keys(value)) if (!copyProperty(key)) return NOT_JSON_DATA;
  }
  ancestors.delete(value);
  Object.freeze(copy);
  immutableNodes.add(copy);
  return copy;
}

/** Own plain session data without walking any previously owned subtrees. */
export function immutableSessionData(value) {
  try {
    const copy = copySessionData(value, new WeakSet());
    if (copy !== NOT_JSON_DATA) return copy;
  } catch { /* foreign objects still take the normal serialization path */ }
  return value;
}

export function isImmutableSessionData(value) {
  return immutableNodes.has(value);
}

/** Capture an isolated snapshot, sharing only data we already own and froze. */
export function snapshotSessions(sessions) {
  return isImmutableSessionData(sessions) ? sessions : JSON.parse(JSON.stringify(sessions || []));
}

/**
 * Reconcile freshly loaded storage with the current React state.
 *
 * Stored data is authoritative for sessions that still match the last
 * successfully persisted snapshot. Only genuinely unsaved local additions,
 * edits, and deletions are overlaid on top of it.
 */
export function reconcileStoredSessions(savedSessions, currentSessions, persistedSessions) {
  const savedById = sessionsById(savedSessions);
  const currentById = sessionsById(currentSessions);
  const persistedById = sessionsById(persistedSessions);

  // A session removed from memory but still present in the last persisted
  // snapshot represents a local deletion that has not been saved yet.
  for (const id of persistedById.keys()) {
    if (!currentById.has(id)) savedById.delete(id);
  }

  // Overlay only sessions whose current value has never been persisted or has
  // changed since its last successful persistence.
  for (const [id, current] of currentById) {
    const persisted = persistedById.get(id);
    const bodyChanged = Array.isArray(current.messages)
      && sessionDataChanged(current.messages, persisted?.messages);
    if (!persisted || bodyChanged || sessionDataChanged(
      sessionMetadataOnly(current), sessionMetadataOnly(persisted)
    )) {
      const saved = savedById.get(id);
      if (saved) {
        savedById.set(id, selectSession(persisted, current, saved, bodyChanged));
      } else if (!Array.isArray(current.messages) && Array.isArray(persisted?.messages)) {
        // A real metadata edit can survive a whole-session deletion. Retain
        // the last known body if it was only evicted locally.
        savedById.set(id, { ...current, messages: persisted.messages });
      } else {
        savedById.set(id, current);
      }
    }
  }

  const sessions = sortSessions([...savedById.values()]);
  const sortedSaved = sortSessions(savedSessions || []);
  return {
    sessions,
    needsPersist: sessionDataChanged(sessions, sortedSaved),
  };
}

// A checkpoint taken during sync can contain every open conversation. Only
// actual message edits need a durable body for version selection. Leave
// unchanged bodies lazy, especially when their cloud versions have advanced.
export function recoveryBodyIds(journal, stored) {
  const baseline = sessionsById(journal?.baseline);
  const saved = sessionsById(stored);
  const ids = new Set();
  for (const current of journal?.sessions || []) {
    const key = String(current.id);
    if (savedVersionWins(saved.get(key), current, baseline.get(key))) continue;
    if (Array.isArray(current.messages) && sessionDataChanged(current.messages, baseline.get(key)?.messages)) {
      ids.add(key);
    }
  }
  return ids;
}

/**
 * Replay a crash journal without letting an old checkpoint roll back a session
 * that was durably created after the journal's baseline was captured. Session
 * IDs are globally generated, so a matching durable ID represents the same
 * session. Its newer/equal durable timestamp wins; a genuinely newer journal
 * still participates in normal version selection.
 */
export function reconcileSessionRecoveryJournal(savedSessions, journal) {
  const savedById = sessionsById(savedSessions);
  const baselineById = sessionsById(journal?.baseline);
  const recoverableSessions = [];
  for (const session of journal?.sessions || []) {
    const id = String(session.id);
    const saved = savedById.get(id);
    if (
      !baselineById.has(id)
      && saved
      && compareSessionVersions(saved, session) >= 0
    ) continue;
    recoverableSessions.push(!saved?.messages && savedVersionWins(saved, session, baselineById.get(id))
      ? saved : session);
  }
  return reconcileStoredSessions(
    savedSessions,
    recoverableSessions,
    journal?.baseline || []
  );
}
