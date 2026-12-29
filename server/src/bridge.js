// WebSocket bridge between the MCP server and the Firefox extension.
//
// Security model:
//   * Listens on 127.0.0.1 only, so nothing off this machine can connect.
//   * Rejects any handshake with an Origin other than moz-extension://. This
//     stops web pages from connecting: a browser always sends the page's
//     real origin on WebSocket handshakes and scripts cannot forge it.
//   * Both sides prove they know a shared token within HELLO_TIMEOUT_MS,
//     without ever sending it (see proofFor). Programs other than browsers
//     can fake an Origin, and could also grab the port before this server
//     does, so neither side trusts the other until this is done.
//   * Connections with no Origin can only come from non-browser programs. All
//     they can do is ask for the port, after proving they know the token.
//   * Few unauthenticated connections are allowed, and only tiny messages.
//     Those without an Origin have their own limit, so they can't use up
//     the extension's.
//   * Only one authenticated extension is connected at a time. A newer
//     authenticated connection replaces the older one.
//
// Sharing the port: every MCP client session starts its own server, but only
// one can listen. The first keeps the port, so the extension stays connected.
// A session that needs Firefox asks the holder to hand the port over, which it
// does unless it's in the middle of a call. Sessions without the port also
// check now and then whether it has become free.

import { EventEmitter } from 'node:events';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import WebSocket, { WebSocketServer } from 'ws';

export const PROTOCOL_VERSION = 2;
const HELLO_TIMEOUT_MS = 5000;
const DEFAULT_CALL_TIMEOUT_MS = 30000;
const TAKEOVER_TIMEOUT_MS = 15_000; // how long to wait for a busy session
const PEER_TIMEOUT_MS = 2000;
// How soon to try the port again, by what its holder answered.
const RETRY_MS = { yielding: 20, busy: 250, unknown: 500 };
const STANDBY_INTERVAL_MS = 5000;
// The extension waits up to 30 s between attempts to connect.
const CONNECT_WAIT_MS = 35_000;
const MAX_UNAUTHENTICATED = 8;
const MAX_HANDSHAKE_BYTES = 1024;
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024; // screenshots can be large

export class BridgeError extends Error {
  constructor(message, code = 'BRIDGE_ERROR') {
    super(message);
    this.code = code;
  }
}

/**
 * Proof of knowing the token. `side` stops one side's proof being replayed as
 * the other's; `port` stops an impostor relaying to the real server on
 * another port. extension/background/auth.js has the matching code.
 * @param {{ token: string, side: 'server' | 'client' | 'peer', port: number, clientNonce: string, serverNonce: string }} p
 */
export function proofFor({ token, side, port, clientNonce, serverNonce }) {
  return createHmac('sha256', token).update(['fmb2', side, port, clientNonce, serverNonce].join('|')).digest('hex');
}

const isHex64 = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const proofsMatch = (a, b) => isHex64(a) && isHex64(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The Origin a client sent, under its current or its old header name. Browsers always send one. */
const originOf = (req) => req.headers.origin ?? req.headers['sec-websocket-origin'];

export function isAllowedOrigin(origin) {
  return typeof origin === 'string' && /^moz-extension:\/\/[0-9a-f-]+$/i.test(origin);
}

export class Bridge extends EventEmitter {
  /**
   * @param {{ token: string | (() => string), port?: number, host?: string, log?: (msg: string) => void,
   *   connectWaitMs?: number, takeoverTimeoutMs?: number }} opts
   *   `token` may be a function, so a replaced token works without a restart.
   */
  constructor({
    token,
    port = 8765,
    host = '127.0.0.1',
    log = () => {},
    connectWaitMs = CONNECT_WAIT_MS,
    takeoverTimeoutMs = TAKEOVER_TIMEOUT_MS,
  }) {
    super();
    this.getToken = () => {
      const t = typeof token === 'function' ? token() : token;
      if (typeof t !== 'string' || t.length < 32) throw new Error('Bridge token must be at least 32 characters');
      return t;
    };
    this.getToken();
    this.connectWaitMs = connectWaitMs;
    this.takeoverTimeoutMs = takeoverTimeoutMs;
    this.clientToken = null; // the token the extension proved it knows
    this.listeningSince = 0;
    this.activeCalls = 0;
    this.binding = null; // in-progress attempt to get the port
    this.standbyTimer = null;
    this.stopped = false;
    this.port = port;
    this.host = host;
    this.log = log;
    this.client = null; // the authenticated WebSocket
    this.clientInfo = null;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.nextId = 1;
    this.wss = null;
    this.unauthenticated = { client: 0, peer: 0 }; // connections, by side
  }

  /** Listen on the port. Resolves with its number, or rejects if it's taken. */
  start() {
    if (this.stopped) return Promise.reject(new BridgeError('Bridge stopped', 'STOPPED'));
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: this.host,
        port: this.port,
        maxPayload: MAX_PAYLOAD_BYTES,
        verifyClient: ({ req }, done) => {
          const origin = originOf(req);
          if (origin === undefined || isAllowedOrigin(origin)) return done(true);
          this.log(`Rejected connection from origin ${origin}`);
          done(false, 403, 'Forbidden origin');
        },
      });
      wss.once('listening', () => {
        if (this.stopped) {
          wss.close();
          return reject(new BridgeError('Bridge stopped', 'STOPPED'));
        }
        this.wss = wss;
        this.listeningSince = Date.now();
        this.port = wss.address().port;
        this.log(`Bridge listening on ws://${this.host}:${this.port}`);
        resolve(this.port);
      });
      wss.once('error', reject);
      wss.on('connection', (ws, req) => (originOf(req) === undefined ? this.#onPeer(ws) : this.#onConnection(ws)));
    });
  }

  /** While another session has the port, keep checking whether it's free. */
  standBy() {
    this.standbyTimer = setInterval(() => {
      if (!this.wss && !this.binding) this.start().catch(() => {});
    }, STANDBY_INTERVAL_MS);
    this.standbyTimer.unref();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.standbyTimer);
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new BridgeError('Bridge stopped', 'STOPPED'));
      this.pending.delete(id);
    }
    await this.#release();
  }

  /** Stop listening and drop every connection. */
  async #release() {
    const wss = this.wss;
    if (!wss) return;
    this.wss = null;
    for (const ws of wss.clients) ws.terminate();
    await new Promise((r) => wss.close(() => r()));
  }

  /** Get the port, asking another session to hand it over if need be. */
  #ensureListening() {
    if (this.wss) return Promise.resolve();
    this.binding ??= this.#takePort().finally(() => (this.binding = null));
    return this.binding;
  }

  async #takePort() {
    const deadline = Date.now() + this.takeoverTimeoutMs;
    let answer = null;
    while (!this.wss) {
      try {
        await this.start();
        return;
      } catch (err) {
        if (err.code === 'STOPPED') throw err;
        if (err.code !== 'EADDRINUSE') throw new BridgeError(`Bridge failed to start: ${err.message}`, 'START_FAILED');
      }
      if (answer && Date.now() > deadline) {
        throw answer === 'unknown'
          ? new BridgeError(
              `Port ${this.port} is in use by something that isn't an up-to-date copy of this server with the same token. If you have older Claude Code sessions open, restart them. Otherwise set FMB_PORT to a different port (and update the extension to match).`,
              'PORT_IN_USE',
            )
          : new BridgeError('Another session is using Firefox right now. Try again when it has finished.', 'BUSY');
      }
      answer = await this.#askForPort();
      if (answer === 'yielding') this.log('Another session handed over the port');
      await sleep(RETRY_MS[answer]);
    }
  }

  /**
   * Ask whoever has the port to hand it over.
   * @returns {Promise<'yielding' | 'busy' | 'unknown'>}
   */
  #askForPort() {
    return new Promise((resolve) => {
      const token = this.getToken();
      const clientNonce = randomBytes(32).toString('hex');
      const ws = new WebSocket(`ws://${this.host}:${this.port}`, { maxPayload: MAX_HANDSHAKE_BYTES, handshakeTimeout: PEER_TIMEOUT_MS });
      const done = (answer) => {
        clearTimeout(timer);
        resolve(answer);
        ws.terminate();
      };
      const timer = setTimeout(() => done('unknown'), PEER_TIMEOUT_MS);
      let verified = false;
      ws.on('error', () => done('unknown'));
      ws.on('close', () => done('unknown'));
      ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, nonce: clientNonce })));
      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return done('unknown');
        }
        if (!verified) {
          const nonces = { token, port: this.port, clientNonce, serverNonce: msg?.nonce };
          if (msg?.type !== 'challenge' || !isHex64(msg.nonce) || !proofsMatch(msg.proof, proofFor({ ...nonces, side: 'server' }))) {
            return done('unknown');
          }
          verified = true;
          ws.send(JSON.stringify({ type: 'yield', proof: proofFor({ ...nonces, side: 'peer' }) }));
          return;
        }
        done(msg?.type === 'yielding' || msg?.type === 'busy' ? msg.type : 'unknown');
      });
    });
  }

  get connected() {
    return this.client !== null && this.client.readyState === this.client.OPEN;
  }

  /**
   * Run our side of the handshake, then hand over to `onVerified`.
   * @param {'client' | 'peer'} side  Which proof this connection may offer.
   * @param {string} type  Type of the message that carries it.
   * @param {(msg: object, token: string) => ((msg: object) => void) | void} onVerified
   *   Returns the handler for later messages, if there may be any.
   */
  #handshake(ws, side, type, onVerified) {
    let onMessage = null;
    let verified = false;
    let clientNonce = null;
    let token = null;
    const serverNonce = randomBytes(32).toString('hex');

    let counted = true;
    const uncount = () => {
      if (counted) this.unauthenticated[side]--;
      counted = false;
    };
    ws.on('close', uncount);
    ws.on('error', (err) => this.log(`Socket error: ${err.message}`));
    if (++this.unauthenticated[side] > MAX_UNAUTHENTICATED) {
      ws.terminate();
      return;
    }
    const reject = (code, reason) => {
      this.log(`Rejected connection: ${reason}`);
      ws.close(code, reason);
    };
    const helloTimer = setTimeout(() => {
      if (!verified) ws.close(4001, 'Authentication timeout');
    }, HELLO_TIMEOUT_MS);
    ws.on('close', () => clearTimeout(helloTimer));

    ws.on('message', (raw) => {
      if (ws.readyState !== ws.OPEN) return; // already rejected
      if (!verified && raw.length > MAX_HANDSHAKE_BYTES) return reject(4002, 'Handshake message too large');
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return reject(4002, 'Invalid JSON');
      }
      if (verified) {
        onMessage?.(msg);
        return;
      }

      const proof = (of) => proofFor({ token, side: of, port: this.port, clientNonce, serverNonce });
      if (clientNonce === null) {
        if (msg?.type !== 'hello' || msg.protocol !== PROTOCOL_VERSION || !isHex64(msg.nonce)) {
          return reject(4003, 'Unsupported handshake; update the Firefox extension');
        }
        try {
          token = this.getToken();
        } catch (err) {
          this.log(`Can't read the token: ${err.message}`);
          return reject(4001, 'Token unavailable');
        }
        clientNonce = msg.nonce;
        ws.send(JSON.stringify({ type: 'challenge', nonce: serverNonce, proof: proof('server') }));
        return;
      }
      if (msg?.type !== type || !proofsMatch(msg.proof, proof(side))) return reject(4003, 'Bad token');
      verified = true;
      clearTimeout(helloTimer);
      uncount();
      onMessage = onVerified(msg, token);
    });
  }

  /** Another copy of this server, asking for the port. */
  #onPeer(ws) {
    this.#handshake(ws, 'peer', 'yield', () => {
      // No wss: already handing it to someone else.
      if (this.activeCalls > 0 || !this.wss) {
        ws.send(JSON.stringify({ type: 'busy' }));
        return;
      }
      this.log('Handing the port to another session');
      // Stop accepting calls right away, but let the answer go out first.
      const wss = this.wss;
      this.wss = null;
      ws.send(JSON.stringify({ type: 'yielding' }), () => {
        for (const c of wss.clients) c.terminate();
        wss.close();
      });
    });
  }

  /** The extension (or something claiming to be). */
  #onConnection(ws) {
    this.#handshake(ws, 'client', 'auth', (hello, token) => {
      if (this.client && this.client !== ws) this.client.close(4004, 'Replaced by newer connection');
      this.client = ws;
      this.clientToken = token;
      this.clientInfo = { extensionVersion: String(hello.version ?? 'unknown').slice(0, 20) };
      ws.send(JSON.stringify({ type: 'welcome', protocol: PROTOCOL_VERSION }));
      this.log(`Extension connected (v${this.clientInfo.extensionVersion})`);
      this.emit('connected', this.clientInfo);
      return (msg) => {
        if (msg?.type === 'response') this.#onResponse(msg);
      };
    });

    ws.on('close', () => {
      if (this.client !== ws) return;
      this.client = null;
      this.clientInfo = null;
      this.clientToken = null;
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new BridgeError('Extension disconnected before replying', 'DISCONNECTED'));
        this.pending.delete(id);
      }
      this.log('Extension disconnected');
      this.emit('disconnected');
    });
  }

  #onResponse(msg) {
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new BridgeError(msg.error.message ?? 'Unknown error', msg.error.code ?? 'EXTENSION_ERROR'));
    else p.resolve(msg.result);
  }

  /**
   * Send a command to the extension and wait for its reply.
   * @param {string} method
   * @param {object} [params]
   * @param {number} [timeoutMs]
   */
  async call(method, params = {}, timeoutMs = DEFAULT_CALL_TIMEOUT_MS) {
    if (this.stopped) throw new BridgeError('Bridge stopped', 'STOPPED');
    this.activeCalls++;
    try {
      await this.#ensureListening();
      await this.#waitForExtension();
      // A replaced token takes effect at once: whoever only knows the old one is out.
      if (this.clientToken !== this.getToken()) {
        this.client.close(4003, 'Token replaced');
        throw new BridgeError(
          "The token has been replaced. Paste the new one into the extension's settings (run `node server/src/index.js --print-token`).",
          'NOT_CONNECTED',
        );
      }
      return await this.#send(method, params, timeoutMs);
    } finally {
      this.activeCalls--;
    }
  }

  /** Right after getting the port, give the extension time to find us. */
  async #waitForExtension() {
    const ms = this.listeningSince + this.connectWaitMs - Date.now();
    if (!this.connected && ms > 0) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.off('connected', done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        this.on('connected', done);
      });
    }
    if (!this.connected) {
      throw new BridgeError(
        'The Firefox extension is not connected. Check that Firefox is running, the extension is installed and enabled, and its token matches (run `node server/src/index.js --print-token`).',
        'NOT_CONNECTED',
      );
    }
  }

  #send(method, params, timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError(`Timed out after ${timeoutMs} ms waiting for "${method}"`, 'TIMEOUT'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.client.send(JSON.stringify({ type: 'request', id, method, params }));
    });
  }
}
