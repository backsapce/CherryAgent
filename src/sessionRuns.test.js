import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionRunOutcome,
  createSessionRunRegistry,
  getSessionRunStatus,
  getViewedRunOutcome,
  markSessionRunRead,
} from './sessionRuns.js';

test('session runs start, abort, and finish independently', async () => {
  const snapshots = [];
  const registry = createSessionRunRegistry({
    onChange: (ids) => snapshots.push([...ids].sort()),
  });

  const first = registry.begin('session-a', { streamingContent: '' });
  const second = registry.begin('session-b', { streamingContent: '' });

  assert.ok(first);
  assert.ok(second);
  assert.notStrictEqual(first.controller, second.controller);
  assert.equal(registry.begin('session-a'), null);

  const firstCompletion = registry.abort('session-a');
  assert.equal(first.controller.signal.aborted, true);
  assert.equal(second.controller.signal.aborted, false);
  assert.equal(registry.has('session-b'), true);

  assert.equal(registry.finish('session-a', first), true);
  await firstCompletion;
  assert.deepEqual([...registry.runningSessionIds()], ['session-b']);
  assert.equal(registry.finish('session-b', second), true);
  assert.deepEqual(snapshots, [
    ['session-a'],
    ['session-a', 'session-b'],
    ['session-b'],
    [],
  ]);
});

test('a stale completion cannot clear a newer run for the same session', () => {
  const registry = createSessionRunRegistry();
  const first = registry.begin('session-a');
  assert.equal(registry.finish('session-a', first), true);

  const second = registry.begin('session-a');
  assert.equal(registry.finish('session-a', first), false);
  assert.strictEqual(registry.get('session-a'), second);
  assert.equal(registry.finish('session-a', second), true);
});

test('a terminal state update queued by the current run survives later cleanup', () => {
  const registry = createSessionRunRegistry();
  const run = registry.begin('session-a');
  const queued = [];
  let state = { remoteStatus: 'running', toolStatus: 'running' };

  assert.equal(registry.enqueueIfCurrent('session-a', run, () => {
    queued.push((current) => ({
      ...current,
      remoteStatus: 'waiting',
      toolStatus: 'completed',
    }));
  }), true);
  assert.equal(registry.finish('session-a', run), true);

  // React functional updaters can run after finish() because state updates are
  // batched. Ownership was established at enqueue time, so the terminal state
  // must still be applied.
  for (const update of queued) state = update(state);
  assert.deepEqual(state, { remoteStatus: 'waiting', toolStatus: 'completed' });

  const replacement = registry.begin('session-a');
  assert.equal(registry.enqueueIfCurrent('session-a', run, () => queued.push(() => state)), false);
  assert.equal(registry.finish('session-a', replacement), true);
});

test('a replacement run update remains newer than an already queued terminal update', () => {
  const registry = createSessionRunRegistry();
  const queued = [];
  let state = { remoteStatus: 'running-old' };
  const first = registry.begin('session-a');

  registry.enqueueIfCurrent('session-a', first, () => {
    queued.push((current) => ({ ...current, remoteStatus: 'waiting-old' }));
  });
  registry.finish('session-a', first);

  const replacement = registry.begin('session-a');
  registry.enqueueIfCurrent('session-a', replacement, () => {
    queued.push((current) => ({ ...current, remoteStatus: 'running-new' }));
  });

  for (const update of queued) state = update(state);
  assert.equal(state.remoteStatus, 'running-new');
  registry.finish('session-a', replacement);
});

test('abortAll signals every active session and returns every completion', async () => {
  const registry = createSessionRunRegistry();
  const first = registry.begin('session-a');
  const second = registry.begin('session-b');

  const completions = registry.abortAll();
  assert.equal(first.controller.signal.aborted, true);
  assert.equal(second.controller.signal.aborted, true);
  assert.equal(completions.length, 2);

  registry.finish('session-a', first);
  registry.finish('session-b', second);
  await Promise.all(completions);
});


test('history shows the latest outcome until that session is opened', () => {
  const completed = { lastRunOutcome: createSessionRunOutcome('reply-a', 'completed') };
  const failed = { lastRunOutcome: createSessionRunOutcome('reply-b', 'error') };

  assert.equal(getSessionRunStatus({}, false), null);
  assert.equal(getSessionRunStatus(completed, true), 'running');
  assert.equal(getSessionRunStatus(completed, false), 'completed');
  assert.equal(getSessionRunStatus(failed, false), 'error');

  const read = markSessionRunRead(completed, completed.lastRunOutcome);
  assert.equal(getSessionRunStatus(read, false), null);
  assert.equal(getSessionRunStatus(JSON.parse(JSON.stringify(read)), false), null);
  assert.equal(getSessionRunStatus(failed, false), 'error');
  assert.equal(getSessionRunStatus(markSessionRunRead(failed, failed.lastRunOutcome), false), null);
});

test('results arriving in the open session stay read after switching away and reloading', () => {
  const open = { id: 'a', messages: [{ id: 'reply-a' }] };
  const background = { id: 'b', lastRunOutcome: createSessionRunOutcome('reply-b', 'completed') };
  assert.equal(getViewedRunOutcome(open, { running: true }), null);

  for (const status of ['completed', 'error']) {
    const finished = { ...open, lastRunOutcome: createSessionRunOutcome('reply-a', status) };
    const viewed = getViewedRunOutcome(finished, { running: false });
    const read = markSessionRunRead(finished, viewed);
    assert.equal(read.readRunOutcome, finished.lastRunOutcome);
    assert.equal(getViewedRunOutcome(read, { running: false }), null);
    assert.equal(getSessionRunStatus(JSON.parse(JSON.stringify(read)), false), null);
    assert.equal(getSessionRunStatus(background, false), 'completed');
  }
});

test('only a loaded session showing a terminal result can acknowledge it', () => {
  const metadata = { lastRunOutcome: createSessionRunOutcome('reply-a', 'completed') };
  const session = { ...metadata, messages: [{ id: 'reply-a' }] };
  assert.equal(getViewedRunOutcome(undefined, {}), null);
  assert.equal(getViewedRunOutcome(metadata, {}), null);
  assert.equal(getViewedRunOutcome(session, { loading: true }), null);
  assert.equal(getViewedRunOutcome(session, { running: true }), null);
  assert.equal(getViewedRunOutcome({ ...session, remoteRun: { status: 'waiting' } }, {}), null);
  assert.equal(getViewedRunOutcome(session, { loading: false }), metadata.lastRunOutcome);
});

test('a stale acknowledgement cannot clear a newer wake-up result', () => {
  const previous = createSessionRunOutcome('reply-a', 'completed', 10);
  const latest = createSessionRunOutcome('reply-a', 'completed', 20);
  const session = { messages: [{ id: 'reply-a' }], lastRunOutcome: latest, readRunOutcome: previous };

  assert.strictEqual(markSessionRunRead(session, undefined), session);
  assert.strictEqual(markSessionRunRead(session, previous), session);
  assert.equal(getSessionRunStatus(session, false), 'completed');
  assert.equal(getViewedRunOutcome(session, {}), latest);
});

test('history distinguishes a detached running sandbox from a scheduled wait', () => {
  assert.equal(getSessionRunStatus({ remoteRun: { status: 'running' } }, false), 'running');
  assert.equal(getSessionRunStatus({ remoteRun: { status: 'waiting' } }, true), null);
  assert.equal(getSessionRunStatus({ remoteRun: { status: 'aborted' } }, false), null);
});
