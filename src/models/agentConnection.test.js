import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { setImmediate } from 'node:timers/promises';

// Browser-global mocks, mirroring agent.test.js: agentConnection resolves
// WebSocket URLs against window.location and talks to WebSocket instances.
const originalWindow = globalThis.window;

class MockWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    super();
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.sent = [];
    this.binaryType = 'blob';
    MockWebSocket.instances.push(this);
  }

  send(data) {
    this.sent.push(data);
  }

  close() {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    queueMicrotask(() => this.emitClose());
  }

  // Test drivers -----------------------------------------------------------
  static instances = [];
  static reset() {
    MockWebSocket.instances = [];
  }

  serverOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  serverMessage(value) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }));
  }

  serverBinary(streamId, text, final) {
    const bytes = new TextEncoder().encode(text);
    const frame = new Uint8Array(5 + bytes.byteLength);
    const view = new DataView(frame.buffer);
    view.setUint32(0, streamId);
    frame[4] = final ? 0x01 : 0x00;
    frame.set(bytes, 5);
    this.dispatchEvent(new MessageEvent('message', { data: frame.buffer }));
  }

  emitClose(code, reason) {
    this.readyState = MockWebSocket.CLOSED;
    const event = new Event('close');
    if (code !== undefined) event.code = code;
    if (reason !== undefined) event.reason = reason;
    this.dispatchEvent(event);
  }

  sentJson() {
    return this.sent.filter((entry) => typeof entry === 'string').map((entry) => JSON.parse(entry));
  }

  sentRequest(type) {
    const matches = this.sentJson().filter((message) => message.type === type);
    return matches[matches.length - 1];
  }
}

function installBrowserMocks() {
  globalThis.window = { location: { href: 'https://localhost:5173/' } };
  MockWebSocket.reset();
}

function restoreBrowserMocks() {
  globalThis.window = originalWindow;
}

async function replySubscribeOk(socket, type = 'run.subscribe') {
  await new Promise((resolve) => setTimeout(resolve, 0));
  const request = socket.sentRequest(type);
  if (request) socket.serverMessage({ id: request.id, ok: true, data: { subscribed: true } });
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function authenticatedConn(getToken = () => 'token-1') {
  const conn = new (await import('../models/agentConnection.js')).AgentWsConnection('http://localhost:3099/agent', {
    getToken,
    WebSocketImpl: MockWebSocket,
  });
  const promise = conn.ready();
  welcome(MockWebSocket.instances[0]);
  await promise;
  return conn;
}

function welcome(socket) {
  socket.serverOpen();
  socket.serverMessage({
    id: socket.sentRequest('hello').id,
    ok: true,
    data: { authenticated: true, needsAuth: false, capabilities: { wsProtocol: 1 } },
  });
}

async function heartbeatFixture(t) {
  installBrowserMocks();
  const originalDocument = globalThis.document;
  const page = new EventTarget();
  globalThis.document = page;
  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    restoreBrowserMocks();
  });
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const conn = await authenticatedConn();
  t.after(() => conn.close());
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  const visibility = (state) => {
    page.visibilityState = state;
    page.dispatchEvent(new Event('visibilitychange'));
  };
  const listeners = () => getEventListeners(page, 'visibilitychange').length;
  return { conn, socket: MockWebSocket.instances[0], tick, visibility, listeners };
}

test('connection performs hello and resolves requests by id', async () => {
  installBrowserMocks();
  try {
    const { AgentWsConnection } = await import('../models/agentConnection.js');
    const conn = new AgentWsConnection('http://localhost:3099/agent', {
      getToken: () => 'token-1',
      WebSocketImpl: MockWebSocket,
    });
    const promise = conn.request('ping', { x: 1 }, { timeoutMs: 2_000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const socket = MockWebSocket.instances[0];
    assert.equal(socket.url, 'wss://localhost:5173/agent/ws');
    socket.serverOpen();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const hello = socket.sentJson()[0];
    assert.equal(hello.type, 'hello');
    assert.equal(hello.payload.token, 'token-1');
    socket.serverMessage({ id: hello.id, ok: true, data: { authenticated: true } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const request = socket.sentRequest('ping');
    assert.deepEqual(request.payload, { x: 1 });
    socket.serverMessage({ id: request.id, ok: true, data: { pong: true } });
    assert.deepEqual(await promise, { pong: true });
    assert.equal(conn.state, 'connected');
    conn.close();
  } finally {
    restoreBrowserMocks();
  }
});

test('welcome with needsAuth leaves the connection usable but unauthenticated', async () => {
  installBrowserMocks();
  try {
    const { AgentWsConnection } = await import('../models/agentConnection.js');
    const conn = new AgentWsConnection('http://localhost:3099/agent', {
      getToken: () => null,
      WebSocketImpl: MockWebSocket,
    });
    const promise = conn.ready();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const socket = MockWebSocket.instances[0];
    socket.serverOpen();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const hello = socket.sentJson()[0];
    socket.serverMessage({ id: hello.id, ok: true, data: { authenticated: false, needsAuth: true } });
    const welcome = await promise;
    assert.equal(welcome.needsAuth, true);
    assert.equal(conn.state, 'needsAuth');
    conn.close();
  } finally {
    restoreBrowserMocks();
  }
});

test('requests on a needsAuth connection fail fast with 401 instead of being sent', async () => {
  installBrowserMocks();
  try {
    const { AgentWsConnection } = await import('../models/agentConnection.js');
    const conn = new AgentWsConnection('http://localhost:3099/agent', {
      getToken: () => null,
      WebSocketImpl: MockWebSocket,
    });
    const ready = conn.ready();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const socket = MockWebSocket.instances[0];
    socket.serverOpen();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const hello = socket.sentJson()[0];
    socket.serverMessage({ id: hello.id, ok: true, data: { authenticated: false, needsAuth: true } });
    await ready;

    // A run.start carrying image attachments is megabytes of JSON. Sent over
    // an unauthenticated socket the server would kill the whole connection
    // with 1009 (pre-auth frame cap), surfacing as a misleading
    // "Agent server connection closed". It must reject locally instead.
    const bigPayload = { runId: 'run-1', images: [{ dataUrl: 'x'.repeat(5 * 1024 * 1024) }] };
    const rejected = conn.request('run.start', bigPayload, { timeoutMs: 2_000 });
    const error = await rejected.then(() => null, (err) => err);
    assert.equal(error.code, 401);
    assert.equal(error.status, 401);
    assert.match(error.message, /requires authentication/);
    // Only the hello ever hit the wire.
    assert.equal(socket.sentJson().length, 1);
    assert.equal(socket.sentJson()[0].type, 'hello');
    assert.equal(conn.state, 'needsAuth');
    conn.close();
  } finally {
    restoreBrowserMocks();
  }
});

test('a successful connect reply authenticates the live connection', async () => {
  installBrowserMocks();
  try {
    const { AgentWsConnection } = await import('../models/agentConnection.js');
    const conn = new AgentWsConnection('http://localhost:3099/agent', {
      getToken: () => null,
      WebSocketImpl: MockWebSocket,
    });
    const ready = conn.ready();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const socket = MockWebSocket.instances[0];
    socket.serverOpen();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const hello = socket.sentJson()[0];
    socket.serverMessage({ id: hello.id, ok: true, data: { authenticated: false, needsAuth: true } });
    await ready;
    assert.equal(conn.state, 'needsAuth');

    const connect = conn.request('connect', { token: 'temp-token' }, { timeoutMs: 2_000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const connectRequest = socket.sentRequest('connect');
    socket.serverMessage({ id: connectRequest.id, ok: true, data: { token: 'long-lived' } });
    assert.deepEqual(await connect, { token: 'long-lived' });
    assert.equal(conn.state, 'connected');

    // Post-connect requests flow over the same socket without a reconnect.
    const ping = conn.request('ping', {}, { timeoutMs: 2_000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const pingRequest = socket.sentRequest('ping');
    assert.ok(pingRequest, 'ping request reached the socket after connect');
    socket.serverMessage({ id: pingRequest.id, ok: true, data: {} });
    await ping;
    conn.close();
  } finally {
    restoreBrowserMocks();
  }
});

test('error replies map to coded errors and 5xx is retryable', async () => {
  installBrowserMocks();
  try {
    const conn = await authenticatedConn();
    const socket = MockWebSocket.instances[0];
    const rejected = conn.request('run.start', {}, { timeoutMs: 2_000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const request = socket.sentRequest('run.start');
    socket.serverMessage({ id: request.id, ok: false, error: 'Conflict', code: 409 });
    const error = await rejected.then(() => null, (err) => err);
    assert.equal(error.code, 409);
    assert.equal(error.retryable, undefined);

    const retryable = conn.request('run.start', {}, { timeoutMs: 2_000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const request2 = socket.sentRequest('run.start');
    socket.serverMessage({ id: request2.id, ok: false, error: 'Boom', code: 500 });
    const error2 = await retryable.then(() => null, (err) => err);
    assert.equal(error2.retryable, true);
    conn.close();
  } finally {
    restoreBrowserMocks();
  }
});

test('unanswered requests time out with TimeoutError', async () => {
  installBrowserMocks();
  try {
    const conn = await authenticatedConn();
    const rejected = conn.request('ping', {}, { timeoutMs: 30 });
    const error = await rejected.then(() => null, (err) => err);
    assert.equal(error.name, 'TimeoutError');
    assert.equal(error.code, 'AGENT_REQUEST_TIMEOUT');
    conn.close();
  } finally {
    restoreBrowserMocks();
  }
});

test('two missed 10s heartbeats with 5s deadlines notify subscribers even if close stalls', async (t) => {
  const { conn, socket, tick, listeners } = await heartbeatFixture(t);
  conn.keepAlive();
  t.mock.method(socket, 'close', () => { socket.readyState = MockWebSocket.CLOSING; });
  const errors = [];
  const sub = conn.subscribe({
    request: 'run.subscribe',
    onData: () => {},
    onError: (error) => errors.push(error),
  });
  await setImmediate();
  socket.serverMessage({ id: socket.sentRequest('run.subscribe').id, ok: true });
  await sub.ready;

  await tick(9_999);
  assert.equal(socket.sentRequest('ping'), undefined);
  await tick(1);
  const first = socket.sentRequest('ping');
  assert.ok(first);
  await tick(5_000);
  assert.equal(conn.state, 'connected');
  await tick(5_000);
  assert.notEqual(socket.sentRequest('ping').id, first.id);
  const pending = assert.rejects(conn.request('job.get'), { code: 'AGENT_CONNECTION_LOST' });
  await tick(4_999);
  assert.equal(errors.length, 0);
  assert.equal(socket.readyState, MockWebSocket.OPEN);
  await tick(1);
  assert.equal(socket.readyState, MockWebSocket.CLOSING);
  assert.equal(listeners(), 0);
  assert.equal(conn.state, 'connecting');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'AGENT_CONNECTION_LOST');
  await pending;

  await tick(1_000); // First reconnect delay includes jitter.
  const next = MockWebSocket.instances[1];
  welcome(next);
  socket.emitClose();
  assert.equal(conn.state, 'connected');
  assert.equal(listeners(), 1);
  assert.equal(errors.length, 1);
});

test('visible pages probe immediately and share one in-flight ping with the interval', async (t) => {
  const { conn, socket, tick, visibility, listeners } = await heartbeatFixture(t);
  assert.equal(listeners(), 1);
  visibility('hidden');
  await tick(9_000);
  assert.equal(socket.sentRequest('ping'), undefined);
  visibility('visible');
  await tick(0);
  const ping = socket.sentRequest('ping');
  assert.ok(ping);
  visibility('hidden');
  visibility('visible');
  await tick(1_000);
  assert.equal(socket.sentRequest('ping').id, ping.id);
  socket.serverMessage({ id: ping.id, ok: true });
  await tick(0);
  visibility('visible');
  await tick(0);
  assert.notEqual(socket.sentRequest('ping').id, ping.id);
  conn.close();
  assert.equal(listeners(), 0);
  visibility('visible');
  await tick(10_000);
  assert.equal(MockWebSocket.instances.length, 1);
});

test('queued uploads do not count as missed heartbeats and success breaks a failure streak', async (t) => {
  const { conn, socket, tick } = await heartbeatFixture(t);
  const miss = async () => {
    await tick(5_000);
    await tick(5_000);
  };
  socket.bufferedAmount = 1024 * 1024;
  await tick(5_000);
  await miss();
  await miss();
  socket.bufferedAmount = 0;
  await miss();
  assert.equal(conn.state, 'connected');
  await tick(5_000);
  socket.serverMessage({ id: socket.sentRequest('ping').id, ok: true });
  await tick(5_000);
  await miss();
  assert.equal(conn.state, 'connected');
  await miss();
  assert.equal(conn.state, 'closed');
});

test('a dropped socket cannot affect a replacement while its ping rejection is pending', async (t) => {
  const { conn, socket, tick, visibility, listeners } = await heartbeatFixture(t);
  await tick(10_000);
  await tick(5_000);
  await tick(5_000);
  socket.emitClose();
  assert.equal(listeners(), 0);
  const ready = conn.ready();
  const next = MockWebSocket.instances[1];
  welcome(next);
  visibility('visible');
  await ready;
  await tick(0);
  const ping = next.sentRequest('ping');
  assert.ok(ping);
  assert.equal(listeners(), 1);
  visibility('visible');
  await tick(5_000);
  assert.equal(next.sentRequest('ping').id, ping.id);
  assert.equal(conn.state, 'connected');
  await tick(5_000);
  await tick(5_000);
  assert.equal(conn.state, 'closed');
  assert.equal(listeners(), 0);
});

test('connection loss fails pending requests and subscriptions', async () => {
  installBrowserMocks();
  try {
    const conn = await authenticatedConn();
    const socket = MockWebSocket.instances[0];
    const rejected = conn.request('job.get', { job_id: 'j1' }, { timeoutMs: 5_000 });
    const subErrors = [];
    const sub = conn.subscribe({
      request: 'run.subscribe',
      payload: { runId: 'run-1' },
      onData: () => {},
      onError: (error) => subErrors.push(error),
    });
    await replySubscribeOk(socket);
    await sub.ready;
    socket.emitClose();
    const error = await rejected.then(() => null, (err) => err);
    assert.equal(error.code, 'AGENT_CONNECTION_LOST');
    assert.equal(subErrors.length, 1);
    assert.equal(subErrors[0].code, 'AGENT_CONNECTION_LOST');
    assert.equal(conn.state, 'closed');
    conn.close();
  } finally {
    restoreBrowserMocks();
  }
});

test('close code and reason surface in connection-lost errors', async () => {
  installBrowserMocks();
  try {
    const conn = await authenticatedConn();
    const socket = MockWebSocket.instances[0];
    const rejected = conn.request('run.start', { runId: 'run-1' }, { timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.emitClose(1009, 'WebSocket frame too large');
    const error = await rejected.then(() => null, (err) => err);
    assert.equal(error.code, 'AGENT_CONNECTION_LOST');
    assert.match(error.message, /Agent server connection closed \(1009: WebSocket frame too large\)/);
    conn.close();
  } finally {
    restoreBrowserMocks();
  }
});

test('subscription pushes are routed by sub id and can be unsubscribed', async () => {
  installBrowserMocks();
  try {
    const conn = await authenticatedConn();
    const socket = MockWebSocket.instances[0];
    const pushes = [];
    const sub = conn.subscribe({
      request: 'run.subscribe',
      payload: { runId: 'run-1' },
      onData: (type, data) => pushes.push({ type, data }),
    });
    await replySubscribeOk(socket);
    await sub.ready;
    const subId = socket.sentRequest('run.subscribe').payload.sub;
    socket.serverMessage({ type: 'run.events', sub: subId, data: { events: [1] } });
    socket.serverMessage({ type: 'run.events', sub: 'other-sub', data: { events: [2] } });
    assert.deepEqual(pushes, [{ type: 'run.events', data: { events: [1] } }]);
    sub.unsubscribe();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(socket.sentRequest('unsubscribe').payload.sub, subId);
    socket.serverMessage({ type: 'run.events', sub: subId, data: { events: [3] } });
    assert.equal(pushes.length, 1);
    conn.close();
  } finally {
    restoreBrowserMocks();
  }
});

test('binary streams reassemble in order and resolve on the final chunk', async () => {
  installBrowserMocks();
  try {
    const conn = await authenticatedConn();
    const socket = MockWebSocket.instances[0];
    const received = conn.receiveStream(77);
    socket.serverBinary(77, 'hello ', false);
    socket.serverBinary(77, 'world', true);
    const chunks = await received;
    const text = chunks.map((chunk) => new TextDecoder().decode(chunk)).join('');
    assert.equal(text, 'hello world');
    conn.close();
  } finally {
    restoreBrowserMocks();
  }
});

test('a new request after a drop opens a fresh connection', async () => {
  installBrowserMocks();
  try {
    const conn = await authenticatedConn();
    const first = MockWebSocket.instances[0];
    first.emitClose();
    const promise = conn.request('ping', {}, { timeoutMs: 2_000 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = MockWebSocket.instances[1];
    assert.notEqual(second, first);
    second.serverOpen();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const hello = second.sentJson()[0];
    second.serverMessage({ id: hello.id, ok: true, data: { authenticated: true } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const request = second.sentRequest('ping');
    second.serverMessage({ id: request.id, ok: true, data: {} });
    await promise;
    conn.close();
  } finally {
    restoreBrowserMocks();
  }
});

test('getAgentConnection shares instances per resolved URL and reset clears them', async () => {
  installBrowserMocks();
  try {
    const mod = await import('../models/agentConnection.js');
    const a = mod.getAgentConnection('http://localhost:3099/agent');
    const b = mod.getAgentConnection('/agent');
    assert.equal(a, b);
    const other = mod.getAgentConnection('https://example.com/agent');
    assert.notEqual(other, a);
    mod.resetAgentConnections();
    assert.notEqual(mod.getAgentConnection('http://localhost:3099/agent'), a);
  } finally {
    restoreBrowserMocks();
  }
});

test('resolveAgentWsUrl maps remote origins onto the served endpoint', async () => {
  installBrowserMocks();
  try {
    const { resolveAgentWsUrl } = await import('../models/agentConnection.js');
    // Bare origin: the server only serves /agent/ws, never /ws.
    assert.equal(
      resolveAgentWsUrl('https://cherry-sandbox.example.com:6060'),
      'wss://cherry-sandbox.example.com:6060/agent/ws',
    );
    assert.equal(
      resolveAgentWsUrl('https://cherry-sandbox.example.com:6060/'),
      'wss://cherry-sandbox.example.com:6060/agent/ws',
    );
    // Explicit /agent suffix keeps resolving to the canonical endpoint.
    assert.equal(
      resolveAgentWsUrl('https://cherry-sandbox.example.com:6060/agent'),
      'wss://cherry-sandbox.example.com:6060/agent/ws',
    );
    // Non-agent paths stay proxy-mounted prefixes.
    assert.equal(
      resolveAgentWsUrl('https://proxy.example.com/prefix'),
      'wss://proxy.example.com/prefix/ws',
    );
  } finally {
    restoreBrowserMocks();
  }
});

test('resolveAgentWsUrl collapses loopback:3099 only when the page origin proxies /agent', async () => {
  installBrowserMocks();
  try {
    const { resolveAgentWsUrl } = await import('../models/agentConnection.js');
    const at = (pageHref) => {
      globalThis.window = { location: { href: pageHref } };
    };

    // Dev server: https loopback page must ride its /agent proxy (an https
    // page cannot open ws://localhost:3099 directly in every browser).
    at('https://localhost:5173/');
    assert.equal(resolveAgentWsUrl('http://localhost:3099'), 'wss://localhost:5173/agent/ws');
    assert.equal(resolveAgentWsUrl('http://127.0.0.1:3099'), 'wss://localhost:5173/agent/ws');
    assert.equal(resolveAgentWsUrl(''), 'wss://localhost:5173/agent/ws');

    // Self-hosted front over plain http (e.g. the docker cherry-agent image
    // on :3098): the browser can reach the loopback directly, so an explicit
    // URL must be honored instead of collapsing onto an origin that has no
    // /agent route.
    at('http://localhost:3098/');
    assert.equal(resolveAgentWsUrl('http://localhost:3099'), 'ws://localhost:3099/agent/ws');
    assert.equal(resolveAgentWsUrl('http://127.0.0.1:3099/agent'), 'ws://127.0.0.1:3099/agent/ws');
    // Empty or same-origin /agent URLs still resolve to the page origin; that
    // origin is expected to proxy /agent (the image ships the proxy).
    assert.equal(resolveAgentWsUrl(''), 'ws://localhost:3098/agent/ws');
    assert.equal(resolveAgentWsUrl('/agent'), 'ws://localhost:3098/agent/ws');
    assert.equal(resolveAgentWsUrl('http://localhost:3098/agent'), 'ws://localhost:3098/agent/ws');

    // Hosted build (GitHub Pages): no same-origin proxy exists at all, so the
    // only endpoint that can work is the direct loopback connection.
    at('https://backsapce.github.io/CherryAgent/');
    assert.equal(resolveAgentWsUrl('http://localhost:3099'), 'ws://localhost:3099/agent/ws');
    assert.equal(resolveAgentWsUrl('http://localhost:3099/agent'), 'ws://localhost:3099/agent/ws');

    // An http loopback page on the dev port also connects directly.
    at('http://localhost:5173/');
    assert.equal(resolveAgentWsUrl('http://localhost:3099'), 'ws://localhost:3099/agent/ws');
  } finally {
    restoreBrowserMocks();
  }
});
