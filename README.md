# MCP Bridge for Firefox

[![Tests](https://github.com/jedisquirrel93/firefox-mcp-bridge/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/jedisquirrel93/firefox-mcp-bridge/actions/workflows/tests.yml?query=branch%3Amain)

Let an AI assistant such as [Claude Code](https://claude.com/claude-code), or any other
[Model Context Protocol](https://modelcontextprotocol.io) client, read and control your
**Firefox** tabs. It can navigate, read pages, click, type, scroll, take screenshots and
read console logs. Every site needs your permission first, and so does your tab list.

It works with your existing Firefox: no Chromium, no Google services, and nothing runs in
your pages unless the bridge is connected.

![Demo: Claude Code asks for permission, then searches Wikipedia in Firefox and reports a fun fact](docs/demo.gif)

```
┌─────────────┐  stdio (MCP)  ┌──────────────┐  WebSocket on 127.0.0.1  ┌───────────────────┐
│ Claude Code │ ────────────▶ │  MCP server  │ ◀──────────────────────▶ │ Firefox extension │──▶ tabs
│ (any client)│ ◀──────────── │  (Node.js)   │   origin check + token    │  (WebExtension)   │
└─────────────┘               └──────────────┘                           └───────────────────┘
```

## Why I built this

I wanted to connect an AI assistant to my browser without relying on a Google-based one,
because I care about privacy and not being tracked. It was also an experiment: how well could
I build a real extension by working with an AI model?

Claude wrote most of the code. I chose the idea and direction, and kept pushing on testing and
safety. I'm now studying the code in depth, and I plan to keep testing and improving it.

## Tools

| Tool | What it does |
| --- | --- |
| `list_tabs`, `new_tab`, `select_tab`, `close_tab` | Manage tabs |
| `navigate` | Load a URL (or `back` / `forward` / `reload`) and wait for it to finish |
| `read_page` | List links, buttons and fields with short refs like `[e12]`, and/or return the page text |
| `click` | Click by ref, or at x/y coordinates taken from a screenshot |
| `type`, `select_option`, `press_key` | Fill in forms |
| `scroll` | Scroll the page or bring an element into view |
| `screenshot` | Capture the visible area, scaled to CSS pixels so coordinates match `click` |
| `wait_for` | Wait for text to appear, or for a fixed time |
| `console_logs` | Read the page's console output and uncaught errors |

Example `read_page` output:

```
Bridge test fixture
http://127.0.0.1:41233/
Viewport 1366x623, scrolled to y=0 of 3120

Interactive elements (6):
[e1] textbox(text) "Full name" value="Ada Lovelace"
[e2] textbox(password) "Password"
[e3] select "Colour" options=[Red | Green | *Blue]
[e4] button "Sign up"
[e5] editable "Notes"
[e6] link "Go to page two" → /page2.html
```

## Setup

Requires Node.js 20+ and Firefox 142+.

```sh
git clone https://github.com/jedisquirrel93/firefox-mcp-bridge.git
cd firefox-mcp-bridge
npm install
```

**1. Register the MCP server with Claude Code**

```sh
claude mcp add -s user firefox -- node "$PWD/server/src/index.js"
```

**2. Install the extension**

Download [`mcp-bridge-for-firefox.xpi`](https://github.com/jedisquirrel93/firefox-mcp-bridge/releases/latest/download/mcp-bridge-for-firefox.xpi)
from the latest release. It's signed by Mozilla, so it stays installed. In Firefox, press
**Ctrl+O** (**Cmd+O** on macOS), choose the file, and click **Add**.

To update, install the new file the same way, without removing the old version first.
Removing it deletes your saved token and site permissions.

<details>
<summary>Running from source, or signing your own build</summary>

- *For development:* open `about:debugging#/runtime/this-firefox` → **Load Temporary
  Add-on** → choose `extension/manifest.json`. Firefox removes it again on restart.
- *To sign a modified version:* change the add-on `id` in `extension/manifest.json` to your
  own, create API keys at <https://addons.mozilla.org/developers/addon/api/key/>, then:

  ```sh
  WEB_EXT_API_KEY=... WEB_EXT_API_SECRET=... npm run sign
  ```

  The signed `.xpi` appears in `dist/`.

</details>

**3. Connect them**

```sh
node server/src/index.js --print-token
```

Click the extension's toolbar button, paste the token, and hit **Save**. The badge turns
green (**ON**) whenever Claude Code is running.

You can have several Claude Code sessions open: whichever one needs Firefox takes over the
connection, once any action in progress has finished. They share your permissions too: a
site you allow is allowed for all of them, and *Allow this session* lasts until Firefox
closes.

**Keeping a window to yourself:** open the toolbar menu in that window and untick *Allow in
this window*. Its badge changes to **OFF**, and the client can't see or use its tabs. To work
the other way round, tick *New windows start switched off* and allow only the windows you
choose. Choices for individual windows last until Firefox restarts or the extension updates.

To replace the token, delete `~/.config/firefox-mcp-bridge/token`, print the new one and
save it in the extension. The old token stops working at the next request, with no restart
needed.

## Security model

Browser control is powerful, so the design assumes other software, and the web pages
you visit, may try to hijack it.

- **Local only.** The WebSocket listens on `127.0.0.1`, never on the network.
- **Web pages can't connect.** Browsers attach the page's real `Origin` to WebSocket
  handshakes, so the server rejects any origin that isn't `moz-extension://`. A program that
  sends no origin can only ask to take over the port, and has to prove it knows the token.
- **Both sides prove who they are.** The extension and server share a 256-bit token, kept
  in `~/.config/firefox-mcp-bridge/token` with mode `0600`. Each proves it knows the token
  with an HMAC over fresh random values, and the token itself is never sent. A program that
  grabs the port first learns nothing and can't issue commands. A second session has to
  prove the same thing before the first will hand over the port.
- **Per-site consent.** The first time the client touches a site, Firefox shows a prompt:
  *Deny*, *Allow this session* or *Always allow*. Focus starts on *Deny*, and closing the
  window or waiting 60 seconds also counts as deny. Decisions can be revoked from the
  toolbar popup. Only one prompt opens at a time, its wording can't be influenced by the
  client, and the buttons that grant access ignore clicks for the first second.
- **Consent can't drift to another site.** A tab may navigate while a prompt is open, so
  the page's origin is checked again inside the page, in the same script as the action.
- **Your tab list is private too.** Listing, switching and closing tabs is a separate
  permission, because titles and addresses reveal what you have open. If a link or redirect
  leads to a site you haven't allowed, the client is told only which site it is.
- **Windows can be switched off.** Tabs in a window that's off are left out of the tab list,
  and every tool refuses them, even on sites you always allow. The check goes by the window a
  tab is in now, and is repeated just before each action. A tab dragged out into its own
  window stays off.
- **Sensitive fields are off-limits.** `type` refuses fields that look like passwords,
  payment cards, one-time codes or other secrets, and `read_page` hides their values, even
  after a "show password" button reveals them.
- **Page text is marked as untrusted.** It reaches the client inside a randomly named fence
  with a warning not to follow instructions in it.
- **Web pages only.** Local files, Firefox's own pages and the start page can't be read or
  captured.
- **The off switch is immediate.** Switching the bridge off, or losing the connection,
  cancels anything still waiting on a prompt.
- **Nothing runs when it's off.** Console capture is registered only while connected,
  and the page agent is injected only when a command needs it. Private windows are
  excluded unless you allow the add-on in them.
- **Visible state.** The toolbar badge shows connected (green), busy (orange) or a
  problem (red).

### What it doesn't protect against

- **Prompt injection, fully.** A page you allow can still try to talk the AI into something.
  The fence helps, but the AI can act on any site you've allowed, signed in as you. Prefer
  *Allow this session*, and be wary of *Always allow* for email, banking or admin sites.
- **Windows after a restart.** Firefox gives windows new ids when it restarts, so windows
  you switched off come back on, unless *New windows start switched off* is ticked.
- **Screenshots.** They show whatever is on screen, including secrets a page displays.
- **Unusual secret fields.** Detection goes by type, name and label, so an oddly named field
  can be missed.
- **Malware running as you.** It can read the token file, or your Firefox profile directly.

Found a problem? Please report it privately through the repository's **Security** tab.

## Design notes

- **Manifest V2, on purpose.** Firefox still fully supports MV2. A persistent background
  page keeps one long-lived WebSocket open, whereas Firefox's MV3 event pages can be
  suspended when idle, which would drop the connection.
- **Isolated page agent.** `content/agent.js` runs in the extension's content-script
  world, so page scripts can't see or tamper with it. Element refs are kept in a
  `WeakMap`, so they stay stable across reads and don't leak removed nodes.
- **Console capture with `exportFunction`.** Content scripts can't normally see the
  page's `console`. Firefox's `exportFunction` lets the extension install a wrapper that
  page code calls directly. One subtlety: the arguments must be passed back with
  `Reflect.apply` rather than `Function.prototype.apply`, because page code isn't allowed
  to read arrays created on the extension side. The end-to-end test caught this.
- **Framework-friendly typing.** Values are set through the prototype's `value` setter so
  React and similar libraries notice the change. Rich-text editors get
  `execCommand('insertText')`, with a direct DOM fallback when the window isn't focused.
- **Screenshots in CSS pixels.** Captures are scaled to the viewport size, so a point
  read off the image can be passed straight to `click`, and the image stays small. Windows
  wider than 1600 px are scaled down further, and `click` converts positions back.

## Limitations

- **Synthetic input.** Firefox extensions have no equivalent of Chrome's `debugger` API,
  so clicks and keys are dispatched from JavaScript (`isTrusted: false`). Most sites
  accept them. Some reject them: file pickers, some canvas apps, and anti-bot checks.
- **No dialogs.** `alert()` and similar boxes have to be answered by you. The client is told
  when a click seems to have opened one.
- **Top frame only.** Content inside `<iframe>`s isn't read or controlled yet.
- **Visible area only.** Screenshots cover what's on screen. Scroll to see more.
- Firefox doesn't let extensions script internal pages (`about:`, `addons.mozilla.org`).

## Development

```sh
npm test            # server unit tests: auth, origin checks, routing, MCP schemas
npm run test:e2e    # full stack in headless Firefox (set HEADFUL=1 to watch)
npm run lint        # Mozilla's add-on linter
npm run dev         # launch Firefox with the extension, auto-reloading on changes
```

GitHub runs the tests and the linter on every pull request and every push to `main`.

The end-to-end test starts the real MCP server over stdio and loads the extension into
headless Firefox with a throwaway profile. It then drives a fixture page through every
tool. `e2e/pages.js` covers awkward cases such as web components, disabled fields, dialogs
and failed loads. Another run (`e2e/permissions.js`) answers the permission prompts from a script to
test denials, slow approvals and tabs that change site mid-prompt. Next,
`e2e/security.js` plays the attacker: a fake server, hostile pages and a manipulated client.
`e2e/sessions.js` shares one Firefox between six servers. Finally, `e2e/windows.js` switches
windows off through the real toolbar menu and checks that every tool respects it. For tests, a git-ignored `extension/config.json` can preset the token, port and
allowed sites.

```
extension/
  background/   connection, command handlers, site permissions
  content/      page agent and console capture
  popup/        toolbar settings
  confirm/      site-permission prompt
server/
  src/          bridge (WebSocket + auth), MCP tool definitions, entry point
  test/         unit tests
e2e/            headless-Firefox end-to-end and attack tests, and fixture page
```

## License

MIT
