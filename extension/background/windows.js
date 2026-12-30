// Per-window switch. Commands can't see or touch tabs in a window that the
// user has switched off. Firefox gives windows new ids when it restarts, so
// these choices last until then, or until the extension restarts.

import { getSettings } from './settings.js';

const states = new Map(); // windowId -> whether the bridge may use it
const listeners = [];
let newWindowsOff = false;

export const onWindowsChange = (fn) => listeners.push(fn);

export const windowIsOn = (windowId) => states.get(windowId) ?? !newWindowsOff;

/** Ids of all open windows. */
export const windowIds = () => [...states.keys()];

export function setWindow(windowId, on) {
  states.set(windowId, on);
  for (const fn of listeners) fn();
}

export function assertWindowOn(windowId) {
  if (windowIsOn(windowId)) return;
  throw Object.assign(
    new Error(
      "The user has switched the bridge off in this window. Only they can switch it on, from the extension's toolbar menu. To work in another window, use a tabId or windowId from list_tabs.",
    ),
    { code: 'WINDOW_OFF' },
  );
}

/** Give the windows that are already open their starting state. Call before connecting. */
export async function startWindows() {
  ({ newWindowsOff } = await getSettings());
  for (const { id } of await browser.windows.getAll()) states.set(id, !newWindowsOff);
}

browser.storage.onChanged.addListener((changes, area) => {
  // Affects windows opened from now on; the others are already in `states`.
  if (area === 'local' && changes.newWindowsOff) newWindowsOff = changes.newWindowsOff.newValue ?? false;
});

// A tab dragged into a new window can arrive first and set its state (see below).
browser.windows.onCreated.addListener(({ id }) => setWindow(id, windowIsOn(id)));
browser.windows.onRemoved.addListener((id) => states.delete(id));

// Dragging a tab out of a window that's off, into a window of its own,
// shouldn't expose it. So that new window starts switched off too.
const cameFromOff = new Set(); // tabIds being moved
browser.tabs.onDetached.addListener((tabId, { oldWindowId }) => {
  if (!windowIsOn(oldWindowId)) cameFromOff.add(tabId);
});
browser.tabs.onAttached.addListener(async (tabId, { newWindowId }) => {
  if (!cameFromOff.delete(tabId)) return;
  // Firefox usually reports the tab before the window it created for it.
  const isNew = !states.has(newWindowId) || (await browser.tabs.query({ windowId: newWindowId })).length === 1;
  if (isNew) setWindow(newWindowId, false);
});
