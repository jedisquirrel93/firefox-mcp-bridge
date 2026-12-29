// Shared set-up for the end-to-end tests: a real MCP server, a temporary copy
// of the extension, and real (headless) Firefox with a throwaway profile.

import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import webExt from 'web-ext';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const firefoxBinary = process.env.FIREFOX_BIN || 'firefox';
const headless = process.env.HEADFUL !== '1';

function freePort() {
  return new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Serve `handler` on a free local port. Each port is a separate origin. */
export async function serve(handler) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

export function makeSteps() {
  const results = [];
  return {
    async step(name, fn) {
      const t = Date.now();
      try {
        await fn();
        results.push(true);
        console.log(`  ✔ ${name} (${Date.now() - t} ms)`);
      } catch (err) {
        results.push(false);
        console.log(`  ✖ ${name}\n      ${err.stack?.split('\n').slice(0, 3).join('\n      ')}`);
      }
    },
    finish() {
      const failed = results.filter((ok) => !ok).length;
      console.log(`\n${results.length - failed}/${results.length} passed`);
      process.exit(failed ? 1 : 0);
    },
  };
}

/**
 * @param {{ alwaysAllowed: string[], patch?: (extDir: string) => Promise<void>, firefoxArgs?: string[] }} opts
 *   `patch` may edit the temporary copy of the extension before it loads.
 */
export async function launch({ alwaysAllowed, patch, firefoxArgs = [] }) {
  const token = randomBytes(32).toString('hex');
  const port = await freePort();

  const extDir = await mkdtemp(join(tmpdir(), 'fmb-ext-'));
  await cp(join(root, 'extension'), extDir, { recursive: true });
  await writeFile(join(extDir, 'config.json'), JSON.stringify({ token, port, enabled: true, alwaysAllowed }));
  await patch?.(extDir);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, 'server/src/index.js')],
    env: { ...process.env, FMB_TOKEN: token, FMB_PORT: String(port) },
    stderr: 'pipe',
  });
  const serverLog = [];
  transport.stderr?.on('data', (d) => serverLog.push(d.toString()));
  const client = new Client({ name: 'e2e', version: '0.0.0' });
  await client.connect(transport);

  console.log(`Launching ${headless ? 'headless ' : ''}Firefox…`);
  const runner = await webExt.cmd.run(
    {
      sourceDir: extDir,
      firefox: firefoxBinary,
      args: [...(headless ? ['--headless'] : []), ...firefoxArgs],
      noInput: true,
      noReload: true,
      startUrl: ['about:blank'],
    },
    { shouldExitProgram: false },
  );

  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content.find((c) => c.type === 'text')?.text ?? '';
    if (res.isError) throw Object.assign(new Error(text), { toolError: true });
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { res, text, data };
  };

  /** The extension connects on its own once Firefox has started. */
  const waitForConnection = async () => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        await call('wait_for', { ms: 0 });
        return;
      } catch (err) {
        if (Date.now() > deadline) throw new Error(`never connected:\n${serverLog.join('')}\n${err.message}`);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  };

  const close = async () => {
    await runner.exit();
    await client.close();
    await rm(extDir, { recursive: true, force: true });
    if (process.env.DEBUG) console.log(serverLog.join(''));
  };

  return { call, waitForConnection, close };
}
