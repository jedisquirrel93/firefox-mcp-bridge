// Loads the shared secret, or creates one on first run.
// Stored at $XDG_CONFIG_HOME/firefox-mcp-bridge/token (mode 0600).

import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function configDir() {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'firefox-mcp-bridge');
}

export function tokenPath() {
  return join(configDir(), 'token');
}

export function loadOrCreateToken() {
  if (process.env.FMB_TOKEN) return process.env.FMB_TOKEN;
  const path = tokenPath();
  try {
    const existing = readFileSync(path, 'utf8').trim();
    if (existing.length >= 32) {
      // Close the file to other users if something loosened it.
      if (process.platform !== 'win32' && statSync(path).mode & 0o077) chmodSync(path, 0o600);
      return existing;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const token = randomBytes(32).toString('hex');
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(path, token + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
  return token;
}
