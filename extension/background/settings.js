// Persistent settings in browser.storage.local.

export const DEFAULTS = Object.freeze({
  enabled: true,
  token: '',
  port: 8765,
  newWindowsOff: false, // whether windows start with the bridge switched off
  alwaysAllowed: [], // origins, e.g. "https://example.com"
});

export async function getSettings() {
  const stored = await browser.storage.local.get(Object.keys(DEFAULTS));
  return { ...DEFAULTS, ...stored };
}

export function setSettings(patch) {
  return browser.storage.local.set(patch);
}

/**
 * Developer convenience: if the extension folder contains a config.json
 * (git-ignored, never shipped), copy its values into storage at startup.
 * The end-to-end tests use this to inject a token, port and allowlist.
 */
export async function applyBundledConfig() {
  let config;
  try {
    const res = await fetch(browser.runtime.getURL('config.json'));
    if (!res.ok) return;
    config = await res.json();
  } catch {
    return; // no config.json: the normal case
  }
  const patch = {};
  for (const key of Object.keys(DEFAULTS)) if (key in config) patch[key] = config[key];
  await setSettings(patch);
}
