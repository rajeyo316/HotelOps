import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const host = '127.0.0.1';

async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function waitForLiveSnapshot(base, app) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && app.exitCode === null) {
    const snapshot = await fetch(`${base}/api/state`, { signal: AbortSignal.timeout(1000) })
      .then((response) => response.json())
      .catch(() => null);
    if (snapshot?.connected && snapshot.rooms.some((room) => room.room === '101')) return snapshot;
    await delay(100);
  }
  throw new Error('Dashboard did not synchronize with the isolated hotel fixture.');
}

for (const mode of ['development', 'production']) {
  test(`Windows dashboard entry point: ${mode}`, { timeout: 30_000 }, async () => {
    const mutations = [];
    let hotelTime = '10:00';
    const mock = createServer((req, res) => {
      if (req.method !== 'GET') mutations.push(req.method);
      const fixtures = {
        '/status': { finished: false },
        '/rooms': { rooms: [{ room: '101', floor: 1, type: 'single', clean: true, occupied_by: null, cleaner_inside: false }] },
        '/bookings': { bookings: [] },
        '/events': { events: [], next: 0 },
      };
      const route = new URL(req.url, 'http://local').pathname;
      const fixture = fixtures[route];
      res.writeHead(fixture && req.method === 'GET' ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...fixture, hotel_time: hotelTime }));
    });
    const mockPort = await listen(mock);
    const reservation = createServer();
    const port = await listen(reservation);
    await close(reservation);

    const args = mode === 'development'
      ? ['--import', 'tsx', 'server.ts']
      : ['dist/server.mjs', '--production'];
    const app = spawn(process.execPath, args, {
      cwd,
      env: {
        ...process.env,
        NODE_ENV: '',
        HOST: host,
        PORT: String(port),
        HOTEL_API_BASE_URL: `http://${host}:${mockPort}`,
        HOTEL_API_KEY: 'dashboard-smoke-fixture',
        GEMINI_API_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(app, 'close');
    let logs = '';
    for (const stream of [app.stdout, app.stderr]) stream.on('data', (chunk) => { logs = (logs + chunk).slice(-4000); });
    const base = `http://${host}:${port}`;
    const controller = new AbortController();
    try {
      const snapshot = await waitForLiveSnapshot(base, app);
      assert.equal(snapshot.automationMode, 'read_only');
      const html = await fetch(base).then((response) => response.text());
      assert.match(html, /HotelOps/);
      const script = mode === 'development'
        ? '/src/main.tsx'
        : html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
      assert.ok(script, 'Dashboard bundle reference is present');
      const asset = await fetch(base + script);
      assert.equal(asset.status, 200);
      assert.match(asset.headers.get('content-type'), /javascript/);
      await asset.text();
      assert.equal(html.includes('/@vite/client'), mode === 'development');

      const stream = await fetch(`${base}/api/stream`, { signal: controller.signal });
      assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
      const reader = stream.body.getReader();
      const decoder = new TextDecoder();
      let data = '';
      const readUntil = async (expected) => {
        const timeout = setTimeout(() => controller.abort(), 5000);
        try {
          while (!data.includes(expected)) {
            const { done, value } = await reader.read();
            assert.equal(done, false, 'Event stream closed before the expected snapshot');
            data += decoder.decode(value, { stream: true });
          }
        } finally {
          clearTimeout(timeout);
        }
      };
      await readUntil('"hotelTime":"10:00"');
      hotelTime = '10:01';
      const sync = await fetch(`${base}/api/engine/sync`, { method: 'POST' }).then((response) => response.json());
      assert.equal(sync.ok, true);
      await readUntil('"hotelTime":"10:01"');
      assert.equal((await fetch(`${base}/api/health`).then((response) => response.json())).automationMode, 'read_only');
      assert.deepEqual(mutations, []);
    } catch (error) {
      throw new Error(`${mode} dashboard smoke check failed.\n${logs}`, { cause: error });
    } finally {
      controller.abort();
      app.kill();
      await exited;
      await close(mock);
    }
  });
}
