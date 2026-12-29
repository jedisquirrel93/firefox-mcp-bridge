// End-to-end test of several MCP servers sharing one Firefox, as happens when
// more than one Claude Code session is open.

import assert from 'node:assert/strict';
import { launch, makeSteps, serve } from './harness.js';

const { step, finish } = makeSteps();

async function main() {
  const page = await serve((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<title>Shared</title><p>shared page</p>');
  });
  const { call, waitForConnection, close, addSession, stopMain } = await launch({ alwaysAllowed: [page.origin, 'tabs:'] });
  const within = async (ms, promise) => {
    const t = Date.now();
    const result = await promise;
    assert.ok(Date.now() - t < ms, `took ${Date.now() - t} ms`);
    return result;
  };

  try {
    await step('extension connects to the first session', waitForConnection);

    const second = await addSession();
    let tabId;
    await step('a second session can use Firefox while the first is idle', async () => {
      ({ data: { id: tabId } } = await within(5000, second.call('new_tab', { url: `${page.origin}/` })));
    });

    await step('the first session can take over again', async () => {
      const { text } = await within(5000, call('read_page', { tabId, mode: 'text' }));
      assert.match(text, /shared page/);
    });

    await step('a session in the middle of something is left to finish', async () => {
      const slow = call('wait_for', { ms: 2500 });
      await new Promise((r) => setTimeout(r, 200));
      const waiting = second.call('list_tabs');
      assert.deepEqual((await slow).data, { waited: 2500 });
      assert.ok((await waiting).data.tabs.length);
    });

    await step('six sessions at once all get answers', async () => {
      const more = await Promise.all([1, 2, 3, 4].map(addSession));
      const answers = await Promise.all([{ call }, second, ...more].map((s) => s.call('list_tabs')));
      for (const a of answers) assert.ok(a.data.tabs.some((t) => t.id === tabId));
      await Promise.all(more.map((s) => s.stop()));
    });

    await step('closing the session that has the port leaves the other working', async () => {
      await call('list_tabs');
      await stopMain();
      const { data } = await within(10_000, second.call('list_tabs'));
      assert.ok(data.tabs.some((t) => t.id === tabId));
    });
  } finally {
    await close();
    page.server.closeAllConnections();
    page.server.close();
  }
  finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
