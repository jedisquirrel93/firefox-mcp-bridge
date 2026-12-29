// Per-site permission. Before the bridge touches a page's content, the
// page's origin must be allowed. Unknown origins trigger a prompt window
// with three choices: allow for this session, always allow, or deny.
// Listing, switching and closing tabs is one more permission of the same kind.

import { assertSession, currentSession, onSessionEnd } from './session.js';
import { getSettings, setSettings } from './settings.js';

const PROMPT_TIMEOUT_MS = 60_000;

/** Stands in for an origin when asking about the tab list. No URL maps to it. */
const TABS = 'tabs:';

const sessionDecisions = new Map(); // origin -> 'allow' | 'deny'
const openPrompts = new Map(); // origin -> Promise<boolean>
const promptResolvers = new Map(); // promptId -> { resolve, windowId }

export class PermissionError extends Error {
  constructor(message, code = 'DENIED') {
    super(message);
    this.code = code;
  }
}

/** Origin of a web page, or null for anything the bridge can't act on (including local files). */
export function originOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
    return null;
  } catch {
    return null;
  }
}

/** Pages a tab can be sent to, or away from, without permission. */
export function isBlank(url) {
  return !url || url === 'about:blank' || url === 'about:newtab' || url === 'about:home';
}

/**
 * Throw unless `url` may be acted on. May show a prompt and wait for it.
 * Errors don't name the site, since the client may not know what's in the tab.
 * @param {string} url
 * @param {string} action  Description for the prompt. Must be fixed text: the
 *   client could use anything it controls to mislead the user.
 */
export async function ensureAllowed(url, action) {
  if (isBlank(url)) return;
  const origin = originOf(url);
  if (!origin) throw restricted();
  await requirePermission(origin, action);
}

export function restricted() {
  return new PermissionError("The bridge only works on web pages, not on blank tabs, local files or Firefox's own pages.", 'RESTRICTED');
}

/** Whether the client may already see this tab's title and address. Never prompts. */
export async function mayDescribe(url) {
  if (isBlank(url)) return true;
  const { alwaysAllowed } = await getSettings();
  const granted = (key) => alwaysAllowed.includes(key) || sessionDecisions.get(key) === 'allow';
  return granted(TABS) || granted(originOf(url));
}

/** Throw unless the user lets the bridge list, switch and close tabs. */
export function ensureTabsAllowed() {
  return requirePermission(TABS, 'manage your tabs');
}

/** @param {string} origin  A site's origin, or TABS. */
async function requirePermission(origin, action) {
  const name = origin === TABS ? 'the tab list' : 'this site';
  const session = currentSession();
  const { alwaysAllowed } = await getSettings();
  if (alwaysAllowed.includes(origin)) return;

  const decided = sessionDecisions.get(origin);
  if (decided === 'allow') return;
  if (decided === 'deny') {
    throw new PermissionError(`You denied access to ${name} for this session. Allow it again from the extension's toolbar menu.`);
  }

  if (!openPrompts.has(origin)) {
    // One prompt at a time, so nobody gets rushed through a pile of them.
    if (openPrompts.size) {
      throw new PermissionError('Another permission prompt is already open. Try again once the user has answered it.', 'PROMPT_OPEN');
    }
    openPrompts.set(origin, prompt(origin, action).finally(() => openPrompts.delete(origin)));
  }
  const allowed = await openPrompts.get(origin);
  assertSession(session);
  if (!allowed) {
    throw new PermissionError(`Access to ${name} was denied.`);
  }
}

async function prompt(origin, action) {
  const id = crypto.randomUUID();
  const params = new URLSearchParams({ id, origin, action });
  const entry = { windowId: null, resolve: null };
  const answered = new Promise((resolve) => (entry.resolve = resolve));
  promptResolvers.set(id, entry);
  const timer = setTimeout(() => entry.resolve('deny'), PROMPT_TIMEOUT_MS);

  const win = await browser.windows.create({
    url: browser.runtime.getURL(`confirm/confirm.html?${params}`),
    type: 'popup',
    width: 460,
    height: 300,
  });

  entry.windowId = win.id;

  const decision = await answered;
  clearTimeout(timer);
  promptResolvers.delete(id);
  browser.windows.remove(win.id).catch(() => {});

  if (decision === 'cancel') return false; // not the user's answer, so don't remember it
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

onSessionEnd(() => {
  for (const entry of promptResolvers.values()) entry.resolve('cancel');
});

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
