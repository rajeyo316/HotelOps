import 'dotenv/config';
import { existsSync } from 'node:fs';
import { HotelOpsEngine } from './engine.ts';

/**
 * Standalone CLI entry point for operating Azzurro Hotels headlessly
 * (ideal for Windows PowerShell/CMD runs without opening the browser).
 *
 * Usage:
 *   npm run cli           -> Connects read-only, prints status & prompts you to pass --auto
 *   npm run cli -- --auto -> Starts autonomous execution until hotel day finishes
 */
async function main() {
  const autoStart = process.argv.includes('--auto') || process.argv.includes('--start');
  const preflight = process.argv.includes('--preflight');
  if (preflight && autoStart) {
    console.error('--preflight is read-only and cannot be combined with --auto or --start.');
    process.exitCode = 1;
    return;
  }
  const engine = new HotelOpsEngine({
    enableFileLock: true,
  });

  console.log('=======================================================');
  console.log(' HotelOps — Autonomous Hotel Operations Agent (CLI)');
  console.log('=======================================================');
  console.log(`API Base URL : ${engine.api.getBaseUrl()}`);
  console.log(`HOTEL_API_KEY: ${engine.api.isConfigured() ? 'Configured' : 'MISSING'}`);
  console.log(`GEMINI_API   : ${engine.gemini.isConfigured() ? 'Configured' : 'Fallback deterministic mode'}`);
  console.log(`Max RPS      : ${engine.api.getMaxRps()} req/sec`);
  console.log('');

  if (!engine.api.isConfigured()) {
    console.error('Error: HOTEL_API_KEY is missing. Set it in your .env file and re-run.');
    process.exit(1);
  }

  if (preflight) {
    const lockPresent = existsSync('.hotelops.lock') || existsSync('.hotelops-mutations.jsonl.lock');
    const diagnostics = await engine.runConnectionDiagnostics();
    for (const result of diagnostics.results) {
      console.log(`${result.endpoint}  ${result.httpStatus ?? '—'}  ${result.status}  hotel_time=${result.hotelTime ?? '—'}`);
    }
    if (lockPresent) console.error('Automation lock present. Confirm the current operator process before starting another one.');
    const blocked = lockPresent || diagnostics.results.some((result) => result.status !== 'ok' && result.status !== 'inactive_day');
    if (diagnostics.results.some((result) => result.status === 'inactive_day')) {
      console.log('Hotel day is inactive. Recheck room and event access once the operator has started a session.');
    }
    console.log(blocked ? 'Read-only preflight found a blocker.' : 'Read-only preflight completed.');
    process.exitCode = blocked ? 1 : 0;
    return;
  }

  let lastLoggedId = '';
  engine.on('snapshot', (snap) => {
    const latest = snap.logs[0];
    if (latest && latest.id !== lastLoggedId) {
      lastLoggedId = latest.id;
      const ht = latest.hotelTime ? `[${latest.hotelTime}] ` : '';
      console.log(`${ht}[${latest.level.toUpperCase()}] [${latest.category}] ${latest.message}`);
    }
  });

  await engine.initializeReadOnly();
  const initial = engine.getSnapshot();
  console.log(
    `Connected: ${initial.connected} | hotel_time: ${initial.hotelTime ?? 'unknown'} | status: ${initial.dayStatus} | rooms: ${initial.rooms.length} | bookings: ${initial.bookings.length}`
  );

  if (!autoStart) {
    console.log('');
    console.log('Read-only check completed. Pass "--auto" to start autonomous operations:');
    console.log('  npm run cli -- --auto');
    engine.shutdown();
    process.exit(0);
  }

  const started = engine.startAutomation();
  if (!started.ok) {
    console.error(started.message);
    engine.shutdown();
    process.exit(1);
  }

  const shutdown = () => {
    console.log('\nStopping HotelOps CLI cleanly...');
    const report = engine.buildEndOfDayReport();
    printSummary(report);
    engine.shutdown();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Exit automatically once the API reports the hotel day has finished
  const monitor = setInterval(() => {
    const snap = engine.getSnapshot();
    if (snap.dayStatus === 'finished') {
      clearInterval(monitor);
      console.log('\nHotel day finished!');
      printSummary(engine.buildEndOfDayReport());
      engine.shutdown();
      process.exit(0);
    }
  }, 3000);
}

function printSummary(report: ReturnType<HotelOpsEngine['buildEndOfDayReport']>) {
  console.log('\n--- Operational Summary ---');
  console.log(`Hotel Time         : ${report.hotelTime}`);
  console.log(`Assigned Bookings  : ${report.summary.bookingsAssigned} (Left unserved: ${report.summary.bookingsLeftUnserved})`);
  console.log(`Cleanings Completed: ${report.summary.cleaningsCompleted} (Overdue: ${report.summary.cleaningsOverdue})`);
  console.log(`Repairs Completed  : ${report.summary.repairsCompleted} (Overdue: ${report.summary.repairsOverdue})`);
  console.log(`Messages Replied   : ${report.summary.messagesReplied}/${report.summary.messagesTotal} (Escalated: ${report.summary.messagesEscalated})`);
  console.log(`Notices Received   : ${report.summary.noticesTotal} (Actions executed: ${report.slaAudit.noticeActionsExecuted})`);
  if (report.issues.length > 0) {
    console.log('\nIssues to Review:');
    for (const issue of report.issues) console.log(` - ${issue}`);
  }
}

void main();
