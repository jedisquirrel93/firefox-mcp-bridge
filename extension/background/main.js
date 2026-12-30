// Background entry point: keeps the WebSocket to the local MCP server open,
// authenticates both sides with the shared token, and dispatches incoming commands.

import { applyBundledConfig, getSettings } from './settings.js';
import { clientProof, makeNonce, serverProofIsValid } from './auth.js';
import { dispatch } from './commands.js';
import { currentSession, endSession } from './session.js';
import { resolvePrompt, getSessionDecisions, forgetSessionDecision } from './sites.js';
import { onWindowsChange, setWindow, startWindows, windowIds, windowIsOn } from './windows.js';

const PROTOCOL_VERSION = 2;
const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;

/** @type {WebSocket | null} */
let ws = null;
let backoff = MIN_BACKOFF_MS;
let reconnectTimer = null;
let activeCommands = 0;
let status = { state: 'starting', detail: '' };

// ------------------------------------------------------------ status/badge

const BADGES = {
  connected: { text: 'ON', color: '#2e7d32' },
  busy: { text: 'ON', color: '#e8710a' },
  connecting: { text: '…', color: '#757575' },
  'bad-token': { text: '!', color: '#c62828' },
  'untrusted-server': { text: '!', color: '#c62828' },
  'needs-token': { text: '?', color: '#c62828' },
  disabled: { text: '', color: '#757575' },
  starting: { text: '', color: '#757575' },
};

function setStatus(state, detail = '') {
  status = { state, detail };
  renderBadge();
}

function renderBadge() {
  const key = status.state === 'connected' && activeCommands > 0 ? 'busy' : status.state;
  const { text, color } = BADGES[key] ?? BADGES.disabled;
  browser.browserAction.setBadgeText({ text });
  browser.browserAction.setBadgeBackgroundColor({ color });
  browser.browserAction.setTitle({ title: `MCP Bridge for Firefox: ${status.state}${status.detail ? ` (${status.detail})` : ''}` });
  // Windows that are switched off say so while the bridge is connected.
  // null goes back to the badge above.
  for (const windowId of windowIds()) {
    const off = status.state === 'connected' && !windowIsOn(windowId);
    const ignoreClosed = () => {};
    browser.browserAction.setBadgeText({ windowId, text: off ? 'OFF' : null }).catch(ignoreClosed);
    browser.browserAction.setBadgeBackgroundColor({ windowId, color: off ? BADGES.disabled.color : null }).catch(ignoreClosed);
    browser.browserAction.setTitle({ windowId, title: off ? 'MCP Bridge for Firefox: off in this window' : null }).catch(ignoreClosed);
  }
}

onWindowsChange(renderBadge);

// ------------------------------------------------------- console capture
// Only hook page consoles while connected, so nothing runs in pages when
// the bridge is off.

let captureWanted = false;
let captureScript = null;
let captureChange = Promise.resolve();

/**
 * Changes run one at a time: registering isn't instant, and if the bridge is
 * switched off meanwhile, the script must still end up unregistered.
 */
function setConsoleCapture(wanted) {
  captureWanted = wanted;
  captureChange = captureChange
    .then(async () => {
      if (captureWanted && !captureScript) {
        captureScript = await browser.contentScripts.register({
          matches: ['<all_urls>'],
          js: [{ file: '/content/console-capture.js' }],
          runAt: 'document_start',
        });
      } else if (!captureWanted && captureScript) {
        const script = captureScript;
        captureScript = null;
        await script.unregister();
      }
    })
    .catch((e) => console.warn('console capture unavailable', e));
}

// -------------------------------------------------------------- connection

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
}

function retrySlowly() {
  backoff = MAX_BACKOFF_MS;
  scheduleReconnect();
}

/** Drop the connection, cancel running commands, and return the new session's id. */
function disconnect() {
  const session = endSession();
  clearTimeout(reconnectTimer);
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }
  setConsoleCapture(false);
  return session;
}

async function connect() {
  const session = disconnect();
  const { enabled, token, port } = await getSettings();
  if (session !== currentSession()) return; // a newer connect() took over
  if (!enabled) return setStatus('disabled');
  if (!token) return setStatus('needs-token', 'paste the token from the MCP server');

  setStatus('connecting', `ws://127.0.0.1:${port}`);
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  ws = socket;

  const clientNonce = makeNonce();
  let serverVerified = false;
  let ready = false;

  socket.onopen = () => socket.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, nonce: clientNonce }));

  socket.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg?.type === 'challenge' && !serverVerified) {
      const valid = await serverProofIsValid({ token, port, clientNonce, serverNonce: msg.nonce, proof: msg.proof });
      if (ws !== socket) return;
      if (!valid) {
        // Something else is on this port, or the tokens differ.
        socket.onclose = null;
        disconnect();
        setStatus('untrusted-server', `the program on port ${port} doesn't know the token`);
        retrySlowly();
        return;
      }
      serverVerified = true;
      const proof = await clientProof({ token, port, clientNonce, serverNonce: msg.nonce });
      if (ws === socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'auth', proof, version: browser.runtime.getManifest().version }));
      }
      return;
    }
    // Ignore everything else until the server has proved it knows the token.
    if (!serverVerified || ws !== socket) return;
    if (msg.type === 'welcome') {
      ready = true;
      backoff = MIN_BACKOFF_MS;
      setStatus('connected', `port ${port}`);
      setConsoleCapture(true);
      return;
    }
    if (ready && msg.type === 'request') handleRequest(socket, msg);
  };

  socket.onclose = (event) => {
    if (ws !== socket) return;
    ws = null;
    endSession();
    setConsoleCapture(false);
    if (event.code === 4003) {
      // Rejected: probably a server too old for this handshake. Anything on
      // the port could send this code, so don't give up for good.
      setStatus('bad-token', 'rejected by the MCP server; check the token and that both parts are up to date');
      retrySlowly();
      return;
    }
    setStatus('connecting', 'MCP server not reachable; retrying');
    scheduleReconnect();
  };
}

async function handleRequest(socket, { id, method, params }) {
  activeCommands++;
  renderBadge();
  let reply;
  try {
    reply = { type: 'response', id, result: await dispatch(method, params) };
  } catch (err) {
    reply = { type: 'response', id, error: { message: err.message || String(err), code: err.code || 'ERROR' } };
  } finally {
    activeCommands--;
    renderBadge();
  }
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(reply));
}

// ------------------------------------------------- messages from our pages

browser.runtime.onMessage.addListener((msg, sender) => {
  // Only accept messages from this extension's own pages.
  if (sender.id !== browser.runtime.id || !sender.url?.startsWith(browser.runtime.getURL(''))) return;
  switch (msg?.type) {
    case 'getStatus':
      return Promise.resolve({ ...status, session: getSessionDecisions(), windowOn: windowIsOn(msg.windowId) });
    case 'setWindow':
      setWindow(msg.windowId, msg.on);
      return Promise.resolve(true);
    case 'reconnect':
      backoff = MIN_BACKOFF_MS;
      connect();
      return Promise.resolve(true);
    case 'siteDecision':
      resolvePrompt(msg.id, msg.decision);
      return Promise.resolve(true);
    case 'forgetSession':
      forgetSessionDecision(msg.origin);
      return Promise.resolve(true);
  }
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if ('enabled' in changes || 'token' in changes || 'port' in changes) {
    backoff = MIN_BACKOFF_MS;
    connect();
  }
});

// ------------------------------------------------------------------- start

await applyBundledConfig();
await startWindows();
connect();
