// WebSocket bridge between the MCP server and the Firefox extension.
//
// Security model:
//   * Listens on 127.0.0.1 only, so nothing off this machine can connect.
//   * Rejects any handshake whose Origin isn't a moz-extension:// URL. This
//     stops web pages from connecting: a browser always sends the page's
//     real origin on WebSocket handshakes and scripts cannot forge it.
//   * Both sides prove they know a shared token within HELLO_TIMEOUT_MS,
//     without ever sending it (see proofFor). Programs other than browsers
//     can fake an Origin, and could also grab the port before this server
//     does, so neither side trusts the other until this is done.
//   * Few unauthenticated connections are allowed, and only tiny messages.
//   * Only one authenticated extension is connected at a time. A newer
//     authenticated connection replaces the older one.

import { EventEmitter } from 'node:events';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';

export const PROTOCOL_VERSION = 2;
const HELLO_TIMEOUT_MS = 5000;
const DEFAULT_CALL_TIMEOUT_MS = 30000;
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
 * @param {{ token: string, side: 'server' | 'client', port: number, clientNonce: string, serverNonce: string }} p
 */
export function proofFor({ token, side, port, clientNonce, serverNonce }) {
  return createHmac('sha256', token).update(['fmb2', side, port, clientNonce, serverNonce].join('|')).digest('hex');
}

const isHex64 = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const proofsMatch = (a, b) => isHex64(a) && isHex64(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function isAllowedOrigin(origin) {
  return typeof origin === 'string' && /^moz-extension:\/\/[0-9a-f-]+$/i.test(origin);
}

export class Bridge extends EventEmitter {
  /**
   * @param {{ token: string, port?: number, host?: string, log?: (msg: string) => void }} opts
   */
  constructor({ token, port = 8765, host = '127.0.0.1', log = () => {} }) {
    super();
    if (!token || token.length < 32) throw new Error('Bridge token must be at least 32 characters');
    this.token = token;
    this.port = port;
    this.host = host;
    this.log = log;
    this.client = null; // the authenticated WebSocket
    this.clientInfo = null;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.nextId = 1;
    this.wss = null;
    this.unauthenticated = 0;
    this.startError = null;
  }

  /** Start listening. Resolves with the bound port. */
  start() {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: this.host,
        port: this.port,
        maxPayload: MAX_PAYLOAD_BYTES,
        verifyClient: ({ origin }, done) => {
          if (isAllowedOrigin(origin)) return done(true);
          this.log(`Rejected connection from origin ${origin ?? '(none)'}`);
          done(false, 403, 'Forbidden origin');
        },
      });
      wss.once('listening', () => {
        this.wss = wss;
        this.port = wss.address().port;
        this.log(`Bridge listening on ws://${this.host}:${this.port}`);
        resolve(this.port);
      });
      wss.once('error', (err) => {
        this.startError = err;
        reject(err);
      });
      wss.on('connection', (ws) => this.#onConnection(ws));
    });
  }

  async stop() {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new BridgeError('Bridge stopped', 'STOPPED'));
      this.pending.delete(id);
    }
    if (!this.wss) return;
    for (const ws of this.wss.clients) ws.terminate();
    await new Promise((r) => this.wss.close(() => r()));
    this.wss = null;
  }

  get connected() {
    return this.client !== null && this.client.readyState === this.client.OPEN;
  }

  #onConnection(ws) {
    let authenticated = false;
    let clientNonce = null;
    const serverNonce = randomBytes(32).toString('hex');

    let counted = true;
    const uncount = () => {
      if (counted) this.unauthenticated--;
      counted = false;
    };
    ws.on('close', uncount);
    ws.on('error', (err) => this.log(`Socket error: ${err.message}`));
    if (++this.unauthenticated > MAX_UNAUTHENTICATED) {
      ws.terminate();
      return;
    }
    const reject = (code, reason) => {
      this.log(`Rejected connection: ${reason}`);
      ws.close(code, reason);
    };
    const helloTimer = setTimeout(() => {
      if (!authenticated) ws.close(4001, 'Authentication timeout');
    }, HELLO_TIMEOUT_MS);

    ws.on('message', (raw) => {
      if (ws.readyState !== ws.OPEN) return; // already rejected
      if (!authenticated && raw.length > MAX_HANDSHAKE_BYTES) return reject(4002, 'Handshake message too large');
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        ws.close(4002, 'Invalid JSON');
        return;
      }

      if (!authenticated) {
        const proof = (side) => proofFor({ token: this.token, side, port: this.port, clientNonce, serverNonce });
        if (clientNonce === null) {
          if (msg?.type !== 'hello' || msg.protocol !== PROTOCOL_VERSION || !isHex64(msg.nonce)) {
            return reject(4003, 'Unsupported handshake; update the Firefox extension');
          }
          clientNonce = msg.nonce;
          ws.send(JSON.stringify({ type: 'challenge', nonce: serverNonce, proof: proof('server') }));
          return;
        }
        if (msg?.type !== 'auth' || !proofsMatch(msg.proof, proof('client'))) return reject(4003, 'Bad token');
        authenticated = true;
        uncount();
        clearTimeout(helloTimer);
        if (this.client && this.client !== ws) this.client.close(4004, 'Replaced by newer connection');
        this.client = ws;
        this.clientInfo = { extensionVersion: String(msg.version ?? 'unknown').slice(0, 20) };
        ws.send(JSON.stringify({ type: 'welcome', protocol: PROTOCOL_VERSION }));
        this.log(`Extension connected (v${this.clientInfo.extensionVersion})`);
        this.emit('connected', this.clientInfo);
        return;
      }

      if (msg?.type === 'response') this.#onResponse(msg);
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (this.client === ws) {
        this.client = null;
        this.clientInfo = null;
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new BridgeError('Extension disconnected before replying', 'DISCONNECTED'));
          this.pending.delete(id);
        }
        this.log('Extension disconnected');
        this.emit('disconnected');
      }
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
  call(method, params = {}, timeoutMs = DEFAULT_CALL_TIMEOUT_MS) {
    if (this.startError) {
      const inUse = this.startError.code === 'EADDRINUSE';
      return Promise.reject(
        new BridgeError(
          inUse
            ? `Port ${this.port} is already in use, probably by another Claude Code session running this server. Close that session or set FMB_PORT to a different port (and update the extension to match).`
            : `Bridge failed to start: ${this.startError.message}`,
          inUse ? 'PORT_IN_USE' : 'START_FAILED',
        ),
      );
    }
    if (!this.connected) {
      return Promise.reject(
        new BridgeError(
          'The Firefox extension is not connected. Check that Firefox is running, the extension is installed and enabled, and its token matches (run `node server/src/index.js --print-token`).',
          'NOT_CONNECTED',
        ),
      );
    }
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
