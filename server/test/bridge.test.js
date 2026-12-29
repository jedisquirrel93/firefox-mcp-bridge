import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { Bridge, isAllowedOrigin, PROTOCOL_VERSION, proofFor } from '../src/bridge.js';

const TOKEN = 'a'.repeat(64);
const EXT_ORIGIN = 'moz-extension://0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';

function connect(port, origin = EXT_ORIGIN) {
  return new WebSocket(`ws://127.0.0.1:${port}`, { origin });
}

async function connectAndAuth(port, token = TOKEN) {
  const { ws, challenge } = await hello(port);
  ws.send(JSON.stringify({ type: 'auth', proof: clientProof(port, challenge, token), version: 'test' }));
  const [raw] = await once(ws, 'message');
  return { ws, welcome: JSON.parse(raw.toString()) };
}

const NONCE = 'c'.repeat(64);

/** Connect and get as far as the server's challenge. */
async function hello(port) {
  const ws = connect(port);
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, nonce: NONCE }));
  const [raw] = await once(ws, 'message');
  return { ws, challenge: JSON.parse(raw.toString()) };
}

const clientProof = (port, challenge, token = TOKEN) =>
  proofFor({ token, side: 'client', port, clientNonce: NONCE, serverNonce: challenge.nonce });

/** Make a socket answer every request with the given handler. */
function serve(ws, handler) {
  ws.on('message', async (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type !== 'request') return;
    try {
      ws.send(JSON.stringify({ type: 'response', id: msg.id, result: await handler(msg.method, msg.params) }));
    } catch (err) {
      ws.send(JSON.stringify({ type: 'response', id: msg.id, error: { message: err.message, code: 'TEST' } }));
    }
  });
}

describe('isAllowedOrigin', () => {
  test('accepts extension origins', () => assert.ok(isAllowedOrigin(EXT_ORIGIN)));
  test('rejects web pages and missing origins', () => {
    for (const o of ['https://evil.example', 'http://127.0.0.1:8765', 'null', '', undefined, 'moz-extension://x/../']) {
      assert.equal(isAllowedOrigin(o), false, String(o));
    }
  });
});

describe('Bridge', () => {
  let bridge;
  let port;

  beforeEach(async () => {
    bridge = new Bridge({ token: TOKEN, port: 0 });
    port = await bridge.start();
  });
  afterEach(() => bridge.stop());

  test('refuses short tokens', () => {
    assert.throws(() => new Bridge({ token: 'short' }), /at least 32/);
  });

  test('rejects connections from web origins at the handshake', async () => {
    const ws = connect(port, 'https://evil.example');
    const [, res] = await once(ws, 'unexpected-response');
    assert.equal(res.statusCode, 403);
  });

  test('closes connections that prove the wrong token', async () => {
    const { ws, challenge } = await hello(port);
    ws.send(JSON.stringify({ type: 'auth', proof: clientProof(port, challenge, 'b'.repeat(64)) }));
    const [code] = await once(ws, 'close');
    assert.equal(code, 4003);
    assert.equal(bridge.connected, false);
  });

  test('proves it knows the token without sending it', async () => {
    const { ws, challenge } = await hello(port);
    assert.equal(challenge.proof, proofFor({ token: TOKEN, side: 'server', port, clientNonce: NONCE, serverNonce: challenge.nonce }));
    assert.ok(!JSON.stringify(challenge).includes(TOKEN));
    ws.close();
  });

  test('rejects reflected, replayed and relayed proofs', async () => {
    const first = await hello(port);
    const old = clientProof(port, first.challenge);
    first.ws.close();
    const attempts = [
      (c) => c.proof, // the server's own proof sent back
      () => old, // a proof from an earlier connection
      (c) => clientProof(port + 1, c), // made for a server on another port
      () => undefined,
      () => ['a'],
    ];
    for (const make of attempts) {
      const { ws, challenge } = await hello(port);
      assert.notEqual(challenge.nonce, first.challenge.nonce);
      ws.send(JSON.stringify({ type: 'auth', proof: make(challenge) }));
      const [code] = await once(ws, 'close');
      assert.equal(code, 4003);
    }
    assert.equal(bridge.connected, false);
  });

  test('a rejected connection cannot try again', async () => {
    const { ws, challenge } = await hello(port);
    ws.send(JSON.stringify({ type: 'auth', proof: 'd'.repeat(64) }));
    ws.send(JSON.stringify({ type: 'auth', proof: clientProof(port, challenge) }));
    await once(ws, 'close');
    assert.equal(bridge.connected, false);
  });

  test('refuses oversized messages and connection floods before authentication', async () => {
    const big = connect(port);
    await once(big, 'open');
    big.send('x'.repeat(5000));
    const [code] = await once(big, 'close');
    assert.equal(code, 4002);

    const flood = Array.from({ length: 20 }, () => connect(port));
    flood.forEach((ws) => ws.on('error', () => {}));
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(flood.filter((ws) => ws.readyState === WebSocket.OPEN).length <= 8);
    const gone = flood.map((ws) => ws.readyState === WebSocket.CLOSED || once(ws, 'close'));
    flood.forEach((ws) => ws.terminate());
    await Promise.all(gone);
    await new Promise((r) => setTimeout(r, 50));
    const { ws } = await connectAndAuth(port);
    assert.ok(bridge.connected, 'the real extension can still connect afterwards');
    ws.close();
  });

  test('closes connections that send a request before authenticating', async () => {
    const ws = connect(port);
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'response', id: 1, result: 'sneaky' }));
    const [code] = await once(ws, 'close');
    assert.equal(code, 4003);
  });

  test('authenticates and round-trips a call', async () => {
    const { ws, welcome } = await connectAndAuth(port);
    assert.equal(welcome.type, 'welcome');
    assert.ok(bridge.connected);
    serve(ws, (method, params) => ({ echoed: method, params }));
    const result = await bridge.call('list_tabs', { x: 1 });
    assert.deepEqual(result, { echoed: 'list_tabs', params: { x: 1 } });
    ws.close();
  });

  test('passes extension errors through with their message', async () => {
    const { ws } = await connectAndAuth(port);
    serve(ws, () => {
      throw new Error('Site not allowed');
    });
    await assert.rejects(bridge.call('click'), { message: 'Site not allowed', code: 'TEST' });
    ws.close();
  });

  test('times out when the extension does not reply', async () => {
    const { ws } = await connectAndAuth(port);
    await assert.rejects(bridge.call('screenshot', {}, 50), { code: 'TIMEOUT' });
    ws.close();
  });

  test('rejects pending calls when the extension disconnects', async () => {
    const { ws } = await connectAndAuth(port);
    const pending = bridge.call('navigate', {}, 5000);
    ws.close();
    await assert.rejects(pending, { code: 'DISCONNECTED' });
  });

  test('explains when nothing is connected', async () => {
    await assert.rejects(bridge.call('list_tabs'), { code: 'NOT_CONNECTED' });
  });

  test('a newer authenticated connection replaces the old one', async () => {
    const first = await connectAndAuth(port);
    const closed = once(first.ws, 'close');
    const second = await connectAndAuth(port);
    const [code] = await closed;
    assert.equal(code, 4004);
    serve(second.ws, () => 'from second');
    assert.equal(await bridge.call('list_tabs'), 'from second');
    second.ws.close();
  });

  test('reports a clear error when the port is taken', async () => {
    const other = new Bridge({ token: TOKEN, port });
    await assert.rejects(other.start(), { code: 'EADDRINUSE' });
    await assert.rejects(other.call('list_tabs'), { code: 'PORT_IN_USE' });
  });
});
