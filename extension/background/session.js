// A session is one connection to the MCP server. Commands remember the
// session they started in and stop if it has ended, so switching the bridge
// off also cancels anything still waiting on a prompt or a page.

let current = 0;
const listeners = [];

export const currentSession = () => current;

/** End the current session and return the id of the next one. */
export function endSession() {
  current++;
  for (const fn of listeners) fn();
  return current;
}

export const onSessionEnd = (fn) => listeners.push(fn);

export function assertSession(id) {
  if (id !== current) throw Object.assign(new Error('The bridge was switched off or disconnected, so this was cancelled.'), { code: 'CANCELLED' });
}
