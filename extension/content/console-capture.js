// Console capture. Registered only while the bridge is connected, and runs
// at document_start so it sees messages from page load onward.
//
// The script lives in the isolated content-script world but wraps the
// *page's* console methods using Firefox's exportFunction(), which lets a
// content-script function be called by page code. Messages are formatted
// to strings and kept in a capped ring buffer for the agent to read.

(() => {
  if (window.__fmbConsole) return;

  const MAX_ENTRIES = 500;
  const MAX_MESSAGE = 2000;
  const buffer = { entries: [], dropped: 0 };
  window.__fmbConsole = buffer;

  function format(value) {
    try {
      if (typeof value === 'string') return value;
      if (value instanceof Error || (value && typeof value.stack === 'string' && typeof value.message === 'string')) {
        return `${value.name || 'Error'}: ${value.message}`;
      }
      if (value === undefined) return 'undefined';
      if (typeof value === 'object' && value !== null) return JSON.stringify(value);
      return String(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  }

  function record(level, args) {
    let message = Array.from(args, format).join(' ');
    if (message.length > MAX_MESSAGE) message = `${message.slice(0, MAX_MESSAGE)}…`;
    buffer.entries.push({ level, message, time: new Date().toISOString() });
    if (buffer.entries.length > MAX_ENTRIES) {
      buffer.entries.shift();
      buffer.dropped++;
    }
  }

  const pageConsole = window.wrappedJSObject?.console;
  if (pageConsole && typeof exportFunction === 'function') {
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const original = pageConsole[level];
      if (typeof original !== 'function') continue;
      exportFunction(
        function (...args) {
          try {
            record(level, args);
          } catch {
            /* never break the page's console */
          }
          // `args` is an array from this (content) compartment, which page
          // code isn't allowed to read, so original.apply(pageConsole, args)
          // would throw. Reflect.apply unpacks the array here and passes the
          // page's own values across one by one.
          try {
            return Reflect.apply(original, pageConsole, args);
          } catch {
            return undefined;
          }
        },
        pageConsole,
        { defineAs: level },
      );
    }
  }

  window.addEventListener('error', (e) => {
    record('error', [`Uncaught ${e.message}${e.filename ? ` (${e.filename}:${e.lineno}:${e.colno})` : ''}`]);
  });
  window.addEventListener('unhandledrejection', (e) => {
    record('error', [`Unhandled promise rejection: ${format(e.reason)}`]);
  });
})();
