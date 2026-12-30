const $ = (id) => document.getElementById(id);

const STATUS_TEXT = {
  connected: 'Connected to the MCP server',
  connecting: 'Waiting for the MCP server…',
  'bad-token': 'Rejected. Check the token, and update the server if it is older.',
  'untrusted-server': "Not connected: the program on this port doesn't know the token",
  'needs-token': 'Paste the token from the MCP server below',
  disabled: 'Bridge is off',
  starting: 'Starting…',
};

let windowId; // the window this menu belongs to

async function load() {
  ({ id: windowId } = await browser.windows.getCurrent());
  const s = await browser.storage.local.get(['enabled', 'newWindowsOff', 'token', 'port', 'alwaysAllowed']);
  $('enabled').checked = s.enabled ?? true;
  $('new-windows-off').checked = s.newWindowsOff ?? false;
  $('token').value = s.token ?? '';
  $('port').value = s.port ?? 8765;
  renderSites($('allowed'), s.alwaysAllowed ?? [], removeAlways, 'None yet');
  await refreshStatus();
}

async function refreshStatus() {
  const status = await browser.runtime.sendMessage({ type: 'getStatus', windowId });
  $('window-on').checked = status.windowOn;
  $('status').dataset.state = status.state;
  $('status-text').textContent = STATUS_TEXT[status.state] ?? status.state;
  const session = Object.entries(status.session ?? {}).map(([origin, d]) => ({ origin, tag: d === 'allow' ? 'allowed' : 'denied' }));
  renderSites($('session'), session, forgetSession, 'No decisions this session');
}

function renderSites(list, items, onRemove, emptyText) {
  list.replaceChildren();
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = emptyText;
    list.append(li);
    return;
  }
  for (const item of items) {
    const origin = typeof item === 'string' ? item : item.origin;
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = origin === 'tabs:' ? 'Tab list (see, switch, close)' : origin;
    if (item.tag) {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = ` (${item.tag})`;
      name.append(tag);
    }
    const btn = document.createElement('button');
    btn.textContent = 'Remove';
    btn.addEventListener('click', () => onRemove(origin));
    li.append(name, btn);
    list.append(li);
  }
}

async function removeAlways(origin) {
  const { alwaysAllowed = [] } = await browser.storage.local.get('alwaysAllowed');
  await browser.storage.local.set({ alwaysAllowed: alwaysAllowed.filter((o) => o !== origin) });
  await browser.runtime.sendMessage({ type: 'forgetSession', origin });
  load();
}

async function forgetSession(origin) {
  await browser.runtime.sendMessage({ type: 'forgetSession', origin });
  refreshStatus();
}

$('enabled').addEventListener('change', async (e) => {
  await browser.storage.local.set({ enabled: e.target.checked });
  setTimeout(refreshStatus, 300);
});

$('window-on').addEventListener('change', async (e) => {
  await browser.runtime.sendMessage({ type: 'setWindow', windowId, on: e.target.checked });
  refreshStatus();
});

$('new-windows-off').addEventListener('change', (e) => browser.storage.local.set({ newWindowsOff: e.target.checked }));

$('save').addEventListener('click', async () => {
  const port = Number($('port').value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    $('port').setCustomValidity('Use a port between 1024 and 65535');
    $('port').reportValidity();
    return;
  }
  $('port').setCustomValidity('');
  await browser.storage.local.set({ token: $('token').value.trim(), port });
  await browser.runtime.sendMessage({ type: 'reconnect' });
  setTimeout(refreshStatus, 500);
});

$('show-token').addEventListener('click', () => {
  $('token').type = $('token').type === 'password' ? 'text' : 'password';
});

load().then(() => setInterval(refreshStatus, 1500));
