import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';
import { Bridge, isAllowedOrigin, PROTOCOL_VERSION, proofFor } from '../src/bridge.js';

const TOKEN = 'a'.repeat(64);
const EXT_ORIGIN = 'moz-extension://0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';

function connect(port, origin = EXT_ORIGIN) {
  return new WebSocket(`ws://127.0.0.1:${port}`, { origin });
}

async function connectAndAuth(port, token = TOKEN) {
  const { ws, challenge } = await hello(port);
  ws.send(JSON.stringify({ type: 'auth', proof: clientProof(port, challenge, token), version: 'test' }));
  const [raw] = await messageOrClose(ws);
  return { ws, welcome: JSON.parse(raw.toString()) };
}

/** The next message, or an error if the connection closes first. */
function messageOrClose(ws) {
  return new Promise((resolve, reject) => {
    ws.once('message', (...args) => resolve(args));
    ws.once('close', (code) => reject(new Error(`closed with ${code}`)));
  });
}

const NONCE = 'c'.repeat(64);

/** Connect and get as far as the server's challenge. */
async function hello(port) {
  const ws = connect(port);
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, nonce: NONCE }));
  const [raw] = await messageOrClose(ws);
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
    for (const o of ['https://evil.example', 'http://127.0.0.1:8765', 'null', '', 'moz-extension://x/../']) {
      assert.equal(isAllowedOrigin(o), false, String(o));
    }
  });
});

describe('Bridge', () => {
  let bridge;
  let port;

  beforeEach(async () => {
    bridge = new Bridge({ token: TOKEN, port: 0, connectWaitMs: 0 });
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

  test('checks the origin on old WebSocket versions too', async () => {
    for (const name of ['Origin', 'Sec-WebSocket-Origin']) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { protocolVersion: 8, headers: { [name]: 'https://evil.example' } });
      const outcome = await Promise.race([
        once(ws, 'unexpected-response').then(([, res]) => res.statusCode),
        once(ws, 'open').then(() => 'connected'),
      ]);
      ws.on('error', () => {});
      ws.terminate();
      assert.equal(outcome, 403, name);
    }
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

  test('programs that send no Origin cannot crowd out the extension', async () => {
    const idle = Array.from({ length: 20 }, () => new WebSocket(`ws://127.0.0.1:${port}`));
    idle.forEach((ws) => ws.on('error', () => {}));
    await new Promise((r) => setTimeout(r, 200));
    try {
      const { ws } = await connectAndAuth(port);
      assert.ok(bridge.connected);
      ws.close();
    } finally {
      idle.forEach((ws) => ws.terminate());
    }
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

  test('explains when something else has the port', async () => {
    const squatter = createServer(() => {}).listen(0, '127.0.0.1');
    await once(squatter, 'listening');
    const other = new Bridge({ token: TOKEN, port: squatter.address().port, takeoverTimeoutMs: 0 });
    try {
      await assert.rejects(other.start(), { code: 'EADDRINUSE' });
      await assert.rejects(other.call('list_tabs'), { code: 'PORT_IN_USE' });
    } finally {
      await other.stop();
      squatter.closeAllConnections();
      squatter.close();
    }
  });
});

describe('sharing the port between sessions', () => {
  const all = [];
  const make = (opts = {}) => {
    const b = new Bridge({ token: TOKEN, port, connectWaitMs: 3000, ...opts });
    all.push(b);
    return b;
  };
  let port;
  let extension;

  /** Behaves like the extension: always reconnects to whoever has the port. */
  function fakeExtension(handler, token = TOKEN) {
    const self = { on: true, token };
    (async () => {
      while (self.on) {
        try {
          const { ws, challenge } = await hello(port);
          self.ws = ws;
          serve(ws, handler); // before authenticating: a request can follow at once
          const closed = once(ws, 'close');
          ws.send(JSON.stringify({ type: 'auth', proof: clientProof(port, challenge, self.token) }));
          await closed;
        } catch {
          /* nobody listening, or handed over mid-handshake */
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    })();
    return self;
  }

  beforeEach(async () => {
    const first = new Bridge({ token: TOKEN, port: 0, connectWaitMs: 3000 });
    port = await first.start();
    all.push(first);
  });
  afterEach(async () => {
    if (extension) extension.on = false;
    extension?.ws?.terminate();
    extension = null;
    await Promise.all(all.splice(0).map((b) => b.stop()));
  });

  test('the session in use takes the port from an idle one, and back again', async () => {
    extension = fakeExtension((m) => m);
    const [a] = all;
    const b = make();
    assert.equal(await a.call('one'), 'one');
    assert.equal(await b.call('two'), 'two');
    assert.equal(a.wss, null);
    assert.equal(await a.call('three'), 'three');
    assert.equal(b.wss, null);
  });

  test('six sessions calling at once all get answers', async () => {
    extension = fakeExtension((m) => m);
    const six = [all[0], ...Array.from({ length: 5 }, () => make())];
    const answers = await Promise.all(six.map((b, i) => b.call(`call${i}`)));
    assert.deepEqual(answers, ['call0', 'call1', 'call2', 'call3', 'call4', 'call5']);
  });

  test('a busy session is not interrupted', async () => {
    extension = fakeExtension(async (m) => {
      if (m === 'slow') await new Promise((r) => setTimeout(r, 600));
      return m;
    });
    const [a] = all;
    const slow = a.call('slow');
    await assert.rejects(make({ takeoverTimeoutMs: 100 }).call('impatient'), { code: 'BUSY' });
    const patient = make().call('patient');
    assert.equal(await slow, 'slow');
    assert.equal(await patient, 'patient');
  });

  test('nobody can take the port without the token', async () => {
    const [a] = all;
    await assert.rejects(make({ token: 'b'.repeat(64), takeoverTimeoutMs: 0 }).call('x'), { code: 'PORT_IN_USE' });
    assert.ok(a.wss, 'still listening');

    const peerHello = async (origin) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : {});
      await once(ws, 'open');
      ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, nonce: NONCE }));
      const [raw] = await once(ws, 'message');
      return { ws, c: JSON.parse(raw.toString()) };
    };
    const prove = (side, c) => proofFor({ token: TOKEN, side, port, clientNonce: NONCE, serverNonce: c.nonce });
    const attempts = [
      [undefined, (c) => ({ type: 'yield', proof: c.proof })], // reflected
      [undefined, (c) => ({ type: 'yield', proof: prove('client', c) })], // the extension's proof reused
      [undefined, (c) => ({ type: 'yield' })],
      [undefined, (c) => ({ type: 'auth', proof: prove('client', c) })], // a non-browser posing as the extension
      [EXT_ORIGIN, (c) => ({ type: 'yield', proof: prove('peer', c) })], // an extension asking for the port
    ];
    for (const [origin, make] of attempts) {
      const { ws, c } = await peerHello(origin);
      ws.send(JSON.stringify(make(c)));
      const [code] = await once(ws, 'close');
      assert.equal(code, 4003);
      assert.ok(a.wss, 'still listening');
      assert.equal(a.connected, false);
    }
  });

  test('a replaced token works without a restart, and shuts out the old one', async () => {
    await all.pop().stop();
    let token = TOKEN;
    const a = make({ token: () => token, connectWaitMs: 1000 });
    await a.start();
    extension = fakeExtension((m) => m);
    assert.equal(await a.call('before'), 'before');
    token = 'e'.repeat(64);
    await assert.rejects(a.call('old token'), { code: 'NOT_CONNECTED' });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(a.connected, false);
    extension.token = token;
    extension.ws.terminate();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await a.call('after'), 'after');
  });

  test('a token replaced during the handshake shuts out the old one too', async () => {
    await all.pop().stop();
    let token = TOKEN;
    const a = make({ token: () => token });
    await a.start();
    const waiting = assert.rejects(a.call('private'), { code: 'NOT_CONNECTED' });
    const { ws, challenge } = await hello(port);
    const received = [];
    serve(ws, (method) => received.push(method));
    token = 'e'.repeat(64);
    ws.send(JSON.stringify({ type: 'auth', proof: clientProof(port, challenge) }));
    await waiting;
    assert.deepEqual(received, []);
  });

  test('gives up in time if the port never comes free', { timeout: 5000 }, async () => {
    // Knows the token and always agrees, but never lets go.
    const holder = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(holder, 'listening');
    const held = holder.address().port;
    holder.on('connection', (ws) =>
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        const proof = () => proofFor({ token: TOKEN, side: 'server', port: held, clientNonce: msg.nonce, serverNonce: NONCE });
        ws.send(JSON.stringify(msg.type === 'yield' ? { type: 'yielding' } : { type: 'challenge', nonce: NONCE, proof: proof() }));
      }),
    );
    try {
      await assert.rejects(make({ port: held, takeoverTimeoutMs: 200 }).call('x'), { code: 'BUSY' });
    } finally {
      holder.close();
    }
  });

  test('a session stopped while waiting leaves the port alone', async () => {
    extension = fakeExtension(async (m) => {
      if (m === 'slow') await new Promise((r) => setTimeout(r, 400));
      return m;
    });
    const [a] = all;
    const slow = a.call('slow');
    const b = make();
    const waiting = assert.rejects(b.call('x'), { code: 'STOPPED' });
    await new Promise((r) => setTimeout(r, 100));
    await b.stop();
    assert.equal(await slow, 'slow');
    await waiting;
    assert.ok(a.wss, 'still listening');
  });

  test('a second request during a handover is told to wait', async () => {
    const [a] = all;
    const { wss } = a;
    a.wss = null; // as it is between agreeing and closing
    try {
      await assert.rejects(make({ takeoverTimeoutMs: 0 }).call('x'), { code: 'BUSY' });
    } finally {
      a.wss = wss;
    }
  });
});
