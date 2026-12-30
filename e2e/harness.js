// Shared set-up for the end-to-end tests: a real MCP server, a temporary copy
// of the extension, and real (headless) Firefox with a throwaway profile.

import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

/** Replace text in a file of the temporary extension copy. */
export async function patchFile(extDir, name, from, to) {
  const file = join(extDir, name);
  const before = await readFile(file, 'utf8');
  if (!before.includes(from)) throw new Error(`"${from}" not found in ${name}`);
  await writeFile(file, before.replace(from, () => to));
}

/**
 * Answers permission prompts from the test script. `install` swaps confirm.js
 * in the temporary extension copy for a stand-in that asks this server what
 * to answer, so the real prompt flow in sites.js runs unattended.
 */
export async function makePrompter() {
  const self = { prompts: [], answer: async () => 'deny' };
  const { server, origin } = await serve(async (req, res) => {
    const q = new URL(req.url, 'http://x').searchParams;
    const prompt = { origin: q.get('origin'), action: q.get('action') };
    self.prompts.push(prompt);
    res.end(await self.answer(prompt));
  });
  self.server = server;
  /** Forget earlier prompts and set how the next ones are answered. */
  self.respond = (answer) => {
    self.prompts = [];
    self.answer = answer;
  };
  self.install = async (extDir) => {
    await patchFile(extDir, 'manifest.json', "connect-src 'self'", `connect-src 'self' ${origin}`);
    await writeFile(
      join(extDir, 'confirm/confirm.js'),
      `const p = new URLSearchParams(location.search);
      fetch('${origin}/?' + p).then((r) => r.text()).then((decision) =>
        browser.runtime.sendMessage({ type: 'siteDecision', id: p.get('id'), decision }));`,
    );
  };
  return self;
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

/** An MCP server started over stdio, exactly as Claude Code would. */
function makeServer(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, 'server/src/index.js')], env, stderr: 'pipe' });
  const log = [];
  transport.stderr?.on('data', (d) => log.push(d.toString()));
  const client = new Client({ name: 'e2e', version: '0.0.0' });

  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content.find((c) => c.type === 'text')?.text ?? '';
    if (res.isError) throw Object.assign(new Error(text), { toolError: true });
    let data;
    try {
      data = JSON.parse(text.match(/<(untrusted-page-\w+)>\n([\s\S]*)\n<\/\1>/)?.[2] ?? text);
    } catch {
      data = text;
    }
    return { res, text, data };
  };

  return { call, log, start: () => client.connect(transport), stop: () => client.close() };
}

/**
 * @param {{ alwaysAllowed: string[], patch?: (extDir: string) => Promise<void>, settings?: object, firefoxArgs?: string[], startUrl?: string[], impostor?: (port: number) => Promise<() => Promise<void>> }} opts
 *   `patch` may edit the temporary copy of the extension before it loads. `impostor` holds the port while Firefox starts;
 *   the real server starts once the function it returns has finished.
 */
export async function launch({ alwaysAllowed, patch, settings = {}, firefoxArgs = [], startUrl = ['about:blank'], impostor }) {
  const token = randomBytes(32).toString('hex');
  const port = await freePort();

  const extDir = await mkdtemp(join(tmpdir(), 'fmb-ext-'));
  await cp(join(root, 'extension'), extDir, { recursive: true });
  await writeFile(join(extDir, 'config.json'), JSON.stringify({ token, port, enabled: true, alwaysAllowed, ...settings }));
  await patch?.(extDir);

  const main = makeServer({ ...process.env, FMB_TOKEN: token, FMB_PORT: String(port) });
  const others = [];

  const releasePort = await impostor?.(port);
  if (!impostor) await main.start();

  console.log(`Launching ${headless ? 'headless ' : ''}Firefox…`);
  const runner = await webExt.cmd.run(
    {
      sourceDir: extDir,
      firefox: firefoxBinary,
      args: [...(headless ? ['--headless'] : []), ...firefoxArgs],
      noInput: true,
      noReload: true,
      startUrl,
    },
    { shouldExitProgram: false },
  );
  if (impostor) {
    await releasePort();
    await main.start();
  }

  const { call, log: serverLog } = main;

  /** The extension connects on its own once Firefox has started. */
  let hasOwnTab = settings.newWindowsOff ?? false; // can't open one if it's switched off
  const waitForConnection = async () => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        await call('wait_for', { ms: 0 });
        // On a slow machine, Firefox may still be opening its start page, which
        // would replace whatever a test loads in that tab. So use another one.
        if (!hasOwnTab) await call('new_tab');
        hasOwnTab = true;
        return;
      } catch (err) {
        if (Date.now() > deadline) throw new Error(`never connected:\n${serverLog.join('')}\n${err.message}`);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  };

  const close = async () => {
    await runner.exit();
    await Promise.all([main, ...others].map((m) => m.stop()));
    await rm(extDir, { recursive: true, force: true });
    if (process.env.DEBUG) console.log(serverLog.join(''));
  };

  /** Start another MCP server on the same port, as a second session would. */
  const addSession = async () => {
    const m = makeServer({ ...process.env, FMB_TOKEN: token, FMB_PORT: String(port) });
    others.push(m);
    await m.start();
    return m;
  };

  return { call, waitForConnection, close, token, addSession, stopMain: main.stop };
}
