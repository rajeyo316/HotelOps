import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HotelApiClient } from '../server/hotelApiClient.ts';

const worker = fileURLToPath(new URL('./fixtures/mutation-worker.ts', import.meta.url));

test('Rate gate rechecks the dispatch deadline after an early timer wake-up', async () => {
  let virtualTime = 1000;
  const sent: number[] = [];
  const api = new HotelApiClient({
    baseUrl: 'http://127.0.0.1:18083', apiKey: 'fixture-only', maxRps: 4,
    clock: {
      now: () => virtualTime,
      sleep: async (ms) => { virtualTime += Math.max(1, ms - 2); },
    },
    fetchImpl: async () => {
      sent.push(virtualTime);
      return Response.json({ hotel_time: '10:00' });
    },
  });
  await Promise.all(Array.from({ length: 6 }, () => api.getStatus()));
  assert.ok(sent.slice(1).every((at, index) => at - sent[index] >= 250));
});

test('Real-clock journaled writes respect four HTTP dispatches per rolling second', { timeout: 20_000 }, async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'hotelops-rate-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const sent: number[] = [];
  const api = new HotelApiClient({
    baseUrl: 'http://127.0.0.1:18083', apiKey: 'fixture-only', maxRps: 4,
    mutationJournalPath: join(tmp, '.hotelops-mutations.jsonl'),
    fetchImpl: async () => {
      sent.push(Date.now());
      return Response.json({ hotel_time: '10:00' });
    },
  });
  await Promise.all(Array.from({ length: 25 }, (_, i) => api.replyMessage({
    message_id: `M${i}`, text: 'Fixture', topics: ['question'], escalate: false,
  })));
  assert.equal(sent.length, 25);
  const peak = Math.max(...sent.map((at, index) => sent.slice(0, index + 1).filter((time) => time > at - 1000).length));
  assert.ok(peak <= 4, `observed ${peak} actual dispatches within one second`);
  t.diagnostic(`peak ${peak}/sec across ${sent.length} journaled writes`);
});

function launch(base: string, journal: string, operation: string, session = 'practice-a') {
  const child = spawn(process.execPath, ['--import', 'tsx', worker, base, journal, session, operation], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => { stdout += data; });
  child.stderr.on('data', (data) => { stderr += data; });
  const closed = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
  const kill = () => { if (child.exitCode === null && child.signalCode === null) child.kill(); };
  return { closed, kill };
}

test('Process restart reconciles acknowledged writes and defers ambiguous ones across all four endpoints', { timeout: 30_000 }, async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'hotelops-restart-'));
  const writes = new Map<string, number>();
  const applied = new Map<string, number>();
  const hold = new Set<string>();
  let received: (() => void) | undefined;
  const mock = createServer((req, res) => {
    if (req.method === 'POST') {
      const path = req.url!;
      writes.set(path, (writes.get(path) ?? 0) + 1);
      // For clean, stop before applying. For other held writes, commit remotely but lose the reply.
      if (path !== '/clean' || !hold.has(path)) applied.set(path, (applied.get(path) ?? 0) + 1);
      if (hold.has(path)) {
        received?.();
        return;
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ hotel_time: '10:00' }));
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    mock.closeAllConnections();
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  });
  const address = mock.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  for (const path of ['/assign', '/clean', '/repair', '/reply']) {
    const journal = join(tmp, `ambiguous-${path.slice(1)}.jsonl`);
    hold.add(path);
    const crashed = launch(base, journal, path.slice(1));
    t.after(crashed.kill);
    try {
      await Promise.race([
        new Promise<void>((resolve) => { received = resolve; }),
        crashed.closed.then((output) => { throw new Error(`Worker exited before POST: ${output.stderr}`); }),
      ]);
      crashed.kill();
      await crashed.closed;
    } finally {
      hold.delete(path);
      received = undefined;
    }
    const restarted = launch(base, journal, path.slice(1));
    t.after(restarted.kill);
    const result = await restarted.closed;
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { acknowledged: false, uncertain: true });
    assert.equal(writes.get(path), 1, `a restart must not repeat ${path}`);
    assert.equal(applied.get(path) ?? 0, path === '/clean' ? 0 : 1);
    const records = await readFile(journal, 'utf8');
    assert.match(records, /"state":"pending"/);
    assert.doesNotMatch(records, /Private fixture message|isolated-restart-test/);
    const observer = new HotelApiClient({ baseUrl: base, mutationJournalPath: journal, apiKey: 'isolated-restart-test' });
    observer.setMutationSession('practice-a');
    if (path === '/assign') {
      observer.reconcileObservedAssignments([{ room: '203', currentBookingId: 'other', occupied: true }], '10:05');
      await assert.rejects(observer.assignRoom('B2', '203'), /unconfirmed/);
      observer.reconcileObservedAssignments([{ room: '203', currentBookingId: 'B1', occupied: true }], '10:05');
      assert.equal((await observer.assignRoom('B1', '203')).replayedAcknowledgement, true);
      assert.equal(observer.reopenUnappliedAssignment('B1', '203', undefined, '10:05', '10:15'), false);
      assert.equal(writes.get(path), 1);
    }
    if (path === '/repair') {
      assert.deepEqual(observer.getJournaledStaffRooms('repair', ['203', '303'], '10:15', 45), ['203']);
      observer.reconcileStaffCompletion('repair', '203', '10:15', 45);
      await assert.rejects(observer.repairRoom('203', 'report-7'), /unconfirmed/);
      observer.reconcileStaffCompletion('repair', '203', '10:45', 45);
      assert.equal((await observer.repairRoom('203', 'report-7')).replayedAcknowledgement, true);
      assert.deepEqual(observer.getJournaledStaffRooms('repair', ['203', '303'], '10:45', 45), []);
      assert.equal(writes.get(path), 1);
    }
  }

  const acknowledged = join(tmp, 'acknowledged.jsonl');
  for (const session of ['practice-a', 'practice-b']) {
    const first = launch(base, acknowledged, 'reply', session);
    const sent = await first.closed;
    assert.equal(sent.code, 0, sent.stderr);
    assert.deepEqual(JSON.parse(sent.stdout), { acknowledged: true, replayed: false });
    const next = launch(base, acknowledged, 'reply', session);
    const restored = await next.closed;
    assert.equal(restored.code, 0, restored.stderr);
    assert.deepEqual(JSON.parse(restored.stdout), { acknowledged: true, replayed: true });
  }
  assert.equal(writes.get('/reply'), 3, 'one ambiguous write and one confirmed write per identified session');
});
