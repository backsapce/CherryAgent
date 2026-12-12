import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { registerPreviewHistory } from './previewHistory.js';

function openPreview() {
  const target = new EventTarget();
  const calls = { pushes: 0, backs: 0, closes: 0 };
  target.location = new URL('https://example.org/chat?q=1#message');
  const history = target.history = {
    state: null,
    pushState(state, _title, url) {
      calls.pushes++;
      this.state = state;
      if (url != null) target.location = new URL(url, target.location);
    },
    back() { calls.backs++; },
  };
  const cleanup = registerPreviewHistory(target, () => calls.closes++);
  const listeners = () => getEventListeners(target, 'popstate').length;
  return { target, history, calls, cleanup, listeners };
}

test('opening pushes one entry without changing the URL', async () => {
  const { target, calls, cleanup } = openPreview();
  assert.equal(calls.pushes, 0);
  await Promise.resolve();
  assert.equal(calls.pushes, 1);
  assert.equal(target.location.href, 'https://example.org/chat?q=1#message');
  cleanup();
});

test('browser Back closes once and cleanup skips further navigation', async () => {
  const { target, history, calls, cleanup } = openPreview();
  await Promise.resolve();
  history.state = null;
  target.dispatchEvent(Object.assign(new Event('popstate'), { state: null }));
  assert.equal(calls.closes, 1);
  cleanup();
  target.dispatchEvent(new Event('popstate'));
  assert.equal(calls.closes, 1);
  assert.equal(calls.backs, 0);
});

test('manual cleanup goes back once and removes the listener', async () => {
  const { calls, cleanup, listeners } = openPreview();
  await Promise.resolve();
  assert.equal(listeners(), 1);
  cleanup();
  assert.equal(listeners(), 0);
  assert.equal(calls.backs, 1);
  assert.equal(calls.closes, 0);
});

test('immediate StrictMode cleanup cancels pending registration', async () => {
  const { calls, cleanup, listeners } = openPreview();
  cleanup();
  await Promise.resolve();
  assert.equal(listeners(), 0);
  assert.deepEqual(calls, { pushes: 0, backs: 0, closes: 0 });
});

test('cleanup leaves unrelated history state alone', async () => {
  const { history, calls, cleanup, listeners } = openPreview();
  await Promise.resolve();
  history.pushState({ page: 'settings' }, '');
  cleanup();
  assert.equal(calls.backs, 0);
  assert.equal(listeners(), 0);
});
