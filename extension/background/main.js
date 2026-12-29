// Background entry point: keeps the WebSocket to the local MCP server open,
// authenticates with the shared token, and dispatches incoming commands.

import { applyBundledConfig, getSettings } from './settings.js';
import { dispatch } from './commands.js';
import { resolvePrompt, getSessionDecisions, forgetSessionDecision } from './sites.js';

const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;

/** @type {WebSocket | null} */
let ws = null;
let backoff = MIN_BACKOFF_MS;
let reconnectTimer = null;
let consoleScript = null;
let activeCommands = 0;
let status = { state: 'starting', detail: '' };

// ------------------------------------------------------------ status/badge

const BADGES = {
  connected: { text: 'ON', color: '#2e7d32' },
  busy: { text: 'ON', color: '#e8710a' },
  connecting: { text: '…', color: '#757575' },
  'bad-token': { text: '!', color: '#c62828' },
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
}

// ------------------------------------------------------- console capture
// Only hook page consoles while connected, so nothing runs in pages when
// the bridge is off.

async function enableConsoleCapture() {
  if (consoleScript) return;
  consoleScript = await browser.contentScripts.register({
    matches: ['<all_urls>'],
    js: [{ file: '/content/console-capture.js' }],
    runAt: 'document_start',
  });
}

async function disableConsoleCapture() {
  const s = consoleScript;
  consoleScript = null;
  await s?.unregister();
}

// -------------------------------------------------------------- connection

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
}

function disconnect() {
  clearTimeout(reconnectTimer);
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }
  disableConsoleCapture();
}

async function connect() {
  disconnect();
  const { enabled, token, port } = await getSettings();
  if (!enabled) return setStatus('disabled');
  if (!token) return setStatus('needs-token', 'paste the token from the MCP server');

  setStatus('connecting', `ws://127.0.0.1:${port}`);
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  ws = socket;

  socket.onopen = () => {
    socket.send(
      JSON.stringify({
        type: 'hello',
        token,
        version: browser.runtime.getManifest().version,
        userAgent: navigator.userAgent,
      }),
    );
  };

  socket.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === 'welcome') {
      backoff = MIN_BACKOFF_MS;
      setStatus('connected', `port ${port}`);
      enableConsoleCapture().catch((e) => console.warn('console capture unavailable', e));
      return;
    }
    if (msg.type === 'request') handleRequest(socket, msg);
  };

  socket.onclose = (event) => {
    if (ws !== socket) return;
    ws = null;
    disableConsoleCapture();
    if (event.code === 4003) {
      // Wrong token: retrying won't help until the user fixes it.
      setStatus('bad-token', 'token rejected by the MCP server');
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
      return Promise.resolve({ ...status, session: getSessionDecisions() });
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
connect();
