import {
  cloudRecoveryBodies, loadSessionMessages, loadSessionMetadata, readSessionRecoveryJournal,
} from './vfs/opfs.js';
import { immutableSessionData, reconcileSessionRecoveryJournal, recoveryBodyIds, sortSessions } from './sessionRefresh.js';
import { APP_VERSION } from './utils/updateCheck.js';

export async function loadStoredSessionBodies(ids, bodies = new Map()) {
  for (const id of ids) bodies.set(id, await loadSessionMessages(id, { immutable: true, refreshCloud: false }));
  return bodies;
}

export function withStoredSessionBodies(metadata, bodies) {
  return immutableSessionData(sortSessions(metadata.map((session) => (
    bodies.has(session.id) ? { ...session, messages: bodies.get(session.id) } : session
  ))));
}

const ioErrors = new Set(['AbortError', 'NetworkError', 'NotReadableError', 'TimeoutError', 'UnknownError']);

// Only fixed fields go in the ZIP comment. Provider messages, raw stacks,
// session titles, object keys and URLs may contain credentials or user data.
export function startupFailure(error, stage, saved = [], journal = null) {
  const cloud = error?.code === 'CLOUD_SESSION_READ';
  const source = cloud ? error.cause : error;
  const status = source?.$metadata?.httpStatusCode;
  const category = cloud ? 'cloud' : ioErrors.has(source?.name) ? 'storage' : stage;
  const diagnostic = {
    version: APP_VERSION, time: new Date().toISOString(), stage, category,
    online: globalThis.navigator?.onLine,
    error: ioErrors.has(source?.name) || ['TypeError', 'SyntaxError', 'SecurityError', 'QuotaExceededError'].includes(source?.name)
      ? source.name : 'Error',
    status: Number.isInteger(status) ? status : undefined,
    frames: String(source?.stack || '').split('\n').slice(1, 7)
      .map((line) => line.match(/\.jsx?:(\d+:\d+)\)?$/)?.[1]).filter(Boolean),
    indexedSessions: saved.length,
    journal: Boolean(journal),
    cloudVersions: Array.isArray(journal?.cloudVersions) ? journal.cloudVersions.length : 0,
  };
  return {
    diagnostic,
    // Keep the private local path out of the exported diagnostic.
    ...(error?.code === 'EMPTY_SESSION_FILE' ? { emptySessionPath: error.path } : {}),
    titles: saved.map(({ title }) => typeof title === 'string' ? title : ''),
  };
}

// Always retry a complete read. Never promote a partial set of bodies to a
// persistence baseline or consume a checkpoint until reconciliation succeeds.
export async function loadStartupSessions() {
  for (let attempt = 0; ; attempt++) {
    let stage = 'index';
    let saved = [];
    let journal = null;
    try {
      saved = await loadSessionMetadata();
      stage = 'journal';
      try {
        journal = await readSessionRecoveryJournal();
      } catch (error) {
        // Invalid content is ignorable, but a transient read failure must
        // not let a later automatic save discard an unread checkpoint.
        if (error.code !== 'INVALID_SESSION_JOURNAL') throw error;
        console.warn('Ignoring invalid session recovery journal:', error);
      }
      stage = 'bodies';
      const ids = recoveryBodyIds(journal, saved);
      const bodies = await cloudRecoveryBodies(journal);
      const unread = saved.map(({ id }) => id).filter((id) => ids.has(String(id)) && !bodies.has(id));
      await loadStoredSessionBodies(unread, bodies);
      stage = 'merge';
      const baseline = withStoredSessionBodies(saved, bodies);
      const sessions = journal
        ? immutableSessionData(reconcileSessionRecoveryJournal(baseline, journal).sessions)
        : baseline;
      return { baseline, sessions, hasJournal: Boolean(journal) };
    } catch (cause) {
      const failure = startupFailure(cause, stage, saved, journal);
      const { category, status, online } = failure.diagnostic;
      const retryCloud = category === 'cloud' && online !== false
        && (!status || status >= 500 || status === 429 || status === 408);
      if (attempt === 0 && (retryCloud || category === 'storage')) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      throw Object.assign(new Error(`Session startup failed during ${stage}`, { cause }), { failure });
    }
  }
}
