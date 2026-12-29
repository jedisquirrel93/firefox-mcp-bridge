// Per-site permission. Before the bridge touches a page's content, the
// page's origin must be allowed. Unknown origins trigger a prompt window
// with three choices: allow for this session, always allow, or deny.
// Listing, switching and closing tabs is one more permission of the same kind.

import { getSettings, setSettings } from './settings.js';

const PROMPT_TIMEOUT_MS = 60_000;

/** Stands in for an origin when asking about the tab list. No URL maps to it. */
const TABS = 'tabs:';

const sessionDecisions = new Map(); // origin -> 'allow' | 'deny'
const openPrompts = new Map(); // origin -> Promise<boolean>
const promptResolvers = new Map(); // promptId -> { resolve, windowId, timer }

export class PermissionError extends Error {
  constructor(message, code = 'DENIED') {
    super(message);
    this.code = code;
  }
}

/** Origin string for a URL, or null for pages with no meaningful origin. */
export function originOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
    if (u.protocol === 'file:') return 'file://';
    return null;
  } catch {
    return null;
  }
}

/** Pages that need no permission because there's nothing on them. */
function isBlank(url) {
  return !url || url === 'about:blank' || url === 'about:newtab' || url === 'about:home';
}

/**
 * Throw unless `url` may be acted on. May show a prompt and wait for it.
 * @param {string} url
 * @param {string} action  Human-readable description for the prompt.
 */
export async function ensureAllowed(url, action) {
  if (isBlank(url)) return;
  const origin = originOf(url);
  if (!origin) {
    throw new PermissionError(`The bridge can't act on ${url}: Firefox doesn't let extensions control internal pages.`, 'RESTRICTED');
  }
  await requirePermission(origin, action);
}

/** Throw unless the user lets the bridge list, switch and close tabs. */
export function ensureTabsAllowed() {
  return requirePermission(TABS, 'manage your tabs');
}

/** @param {string} origin  A site's origin, or TABS. */
async function requirePermission(origin, action) {
  const name = origin === TABS ? 'your open tabs' : origin;
  const { alwaysAllowed } = await getSettings();
  if (alwaysAllowed.includes(origin)) return;

  const session = sessionDecisions.get(origin);
  if (session === 'allow') return;
  if (session === 'deny') {
    throw new PermissionError(`You denied access to ${name} for this session. Allow it again from the extension's toolbar menu.`);
  }

  if (!openPrompts.has(origin)) {
    openPrompts.set(origin, prompt(origin, action).finally(() => openPrompts.delete(origin)));
  }
  if (!(await openPrompts.get(origin))) {
    throw new PermissionError(`Access to ${name} was denied.`);
  }
}

async function prompt(origin, action) {
  const id = crypto.randomUUID();
  const params = new URLSearchParams({ id, origin, action });
  const win = await browser.windows.create({
    url: browser.runtime.getURL(`confirm/confirm.html?${params}`),
    type: 'popup',
    width: 460,
    height: 300,
  });

  const decision = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve('deny'), PROMPT_TIMEOUT_MS);
    promptResolvers.set(id, { resolve, windowId: win.id, timer });
  });

  const entry = promptResolvers.get(id);
  clearTimeout(entry?.timer);
  promptResolvers.delete(id);
  browser.windows.remove(win.id).catch(() => {});

  if (decision === 'always') {
    const { alwaysAllowed } = await getSettings();
    if (!alwaysAllowed.includes(origin)) await setSettings({ alwaysAllowed: [...alwaysAllowed, origin] });
    return true;
  }
  sessionDecisions.set(origin, decision === 'session' ? 'allow' : 'deny');
  return decision === 'session';
}

/** Called by the confirm page. */
export function resolvePrompt(id, decision) {
  promptResolvers.get(id)?.resolve(decision);
}

// Closing the prompt window counts as "deny".
browser.windows.onRemoved.addListener((windowId) => {
  for (const entry of promptResolvers.values()) if (entry.windowId === windowId) entry.resolve('deny');
});

export function getSessionDecisions() {
  return Object.fromEntries(sessionDecisions);
}

export function forgetSessionDecision(origin) {
  if (origin) sessionDecisions.delete(origin);
  else sessionDecisions.clear();
}
