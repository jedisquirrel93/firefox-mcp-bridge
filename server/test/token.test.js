import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadOrCreateToken, tokenPath } from '../src/token.js';

test('the token file is private, and is made private again if loosened', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'fmb-token-'));
  const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FMB_TOKEN: process.env.FMB_TOKEN };
  process.env.XDG_CONFIG_HOME = dir;
  delete process.env.FMB_TOKEN;
  try {
    const token = loadOrCreateToken();
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(statSync(tokenPath()).mode & 0o777, 0o600);
    chmodSync(tokenPath(), 0o644);
    assert.equal(loadOrCreateToken(), token);
    assert.equal(statSync(tokenPath()).mode & 0o777, 0o600);
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('servers starting together agree on one token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fmb-token-'));
  const env = { ...process.env, XDG_CONFIG_HOME: dir };
  delete env.FMB_TOKEN;
  const index = new URL('../src/index.js', import.meta.url).pathname;
  try {
    const tokens = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const p = spawn(process.execPath, [index, '--print-token'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        await once(p, 'close');
        return out.trim();
      }),
    );
    assert.match(tokens[0], /^[0-9a-f]{64}$/);
    assert.equal(new Set(tokens).size, 1);
    assert.deepEqual(readdirSync(join(dir, 'firefox-mcp-bridge')), ['token']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
