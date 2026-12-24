import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import { createServer } from 'node:http';
import path from 'path';
import { fileURLToPath } from 'url';
import { HotelOpsEngine } from './server/engine.ts';
import { ALLOWED_MESSAGE_TOPICS, MessageTopic } from './src/shared/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST?.trim() || (process.env.APP_URL || process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1');
const isProduction = process.argv.includes('--production') || process.env.NODE_ENV === 'production';

// Single shared autonomous engine instance — runs independently of browser sessions
const engine = new HotelOpsEngine({
  enableFileLock: true,
});

// Connected Server-Sent Events clients
const sseClients = new Set<Response>();

engine.on('snapshot', (snapshot) => {
  const payload = `data: ${JSON.stringify(snapshot)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
});

async function startServer() {
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }
  const app = express();
  const server = createServer(app);
  app.use(express.json({ limit: '512kb' }));

  // Basic security headers for dashboard responses
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // --- Read-Only State & Live SSE ---

  app.get('/api/health', (_req, res) => {
    const snap = engine.getSnapshot();
    res.json({
      ok: true,
      connected: snap.connected,
      automationMode: snap.automationMode,
      dayStatus: snap.dayStatus,
      hotelTime: snap.hotelTime,
    });
  });

  app.get('/api/state', (_req, res) => {
    res.json(engine.getSnapshot());
  });

  app.get('/api/stream', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    sseClients.add(res);

    // Send immediate initial snapshot
    res.write(`data: ${JSON.stringify(engine.getSnapshot())}\n\n`);

    const keepAlive = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 15000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  app.get('/api/report', (_req, res) => {
    res.json(engine.buildEndOfDayReport());
  });

  app.get('/api/diagnostics/connection', async (_req, res) => {
    const diagnostics = await engine.runConnectionDiagnostics();
    res.json(diagnostics);
  });

  // --- Engine Controls ---

  app.post('/api/engine/sync', async (_req, res) => {
    const snapshot = await engine.syncReadOnly();
    const message =
      snapshot.dayStatus === 'not_started' && snapshot.connected
        ? snapshot.lastSyncError || 'Connected — no hotel day is running yet.'
        : snapshot.connected
          ? `Synced live data (${snapshot.rooms.length} rooms, ${snapshot.bookings.length} bookings).`
          : snapshot.lastSyncError || 'Unable to connect to hotel API.';
    res.json({
      ok: snapshot.connected,
      dayStatus: snapshot.dayStatus,
      message,
      snapshot,
    });
  });

  app.post('/api/engine/start', (_req, res) => {
    const result = engine.startAutomation();
    res.status(result.ok ? 200 : 400).json({
      ...result,
      snapshot: engine.getSnapshot(),
    });
  });

  app.post('/api/engine/stop', (_req, res) => {
    const result = engine.stopAutomation('Stopped by operator from dashboard.');
    res.json({
      ...result,
      snapshot: engine.getSnapshot(),
    });
  });

  // --- Validated Manual API Actions ---

  app.post('/api/manual/assign', async (req, res) => {
    const bookingId = asTrimmedString(req.body?.booking_id);
    const room = asTrimmedString(req.body?.room);
    if (!bookingId || !room) {
      res.status(400).json({
        ok: false,
        message: 'Both booking_id and room are required.',
      });
      return;
    }
    const result = await engine.manualAssign(bookingId, room);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/manual/clean', async (req, res) => {
    const room = asTrimmedString(req.body?.room);
    if (!room) {
      res.status(400).json({ ok: false, message: 'room is required.' });
      return;
    }
    const result = await engine.manualClean(room);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/manual/repair', async (req, res) => {
    const room = asTrimmedString(req.body?.room);
    const issue = asTrimmedString(req.body?.issue) || 'Manual maintenance dispatch';
    if (!room) {
      res.status(400).json({ ok: false, message: 'room is required.' });
      return;
    }
    const result = await engine.manualRepair(room, issue.slice(0, 160));
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/manual/reply', async (req, res) => {
    const messageId = asTrimmedString(req.body?.message_id);
    const text = asTrimmedString(req.body?.text);
    const rawTopics = Array.isArray(req.body?.topics) ? req.body.topics : [];
    const escalate = Boolean(req.body?.escalate);

    if (!messageId || !text) {
      res.status(400).json({
        ok: false,
        message: 'Both message_id and text are required.',
      });
      return;
    }

    const topics = rawTopics
      .map((t: unknown) => String(t ?? '').trim().toLowerCase())
      .filter((t: string): t is MessageTopic =>
        (ALLOWED_MESSAGE_TOPICS as readonly string[]).includes(t)
      );

    if (topics.length === 0) {
      res.status(400).json({
        ok: false,
        message: `At least one valid topic is required: ${ALLOWED_MESSAGE_TOPICS.join(', ')}`,
      });
      return;
    }

    const result = await engine.manualReply({
      message_id: messageId,
      text: text.slice(0, 2000),
      topics,
      escalate,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/rooms/restrict', (req, res) => {
    const room = asTrimmedString(req.body?.room);
    const restricted = Boolean(req.body?.restricted);
    const reason = asTrimmedString(req.body?.reason);
    if (!room) {
      res.status(400).json({ ok: false, message: 'room is required.' });
      return;
    }
    const result = engine.toggleRoomRestriction(room, restricted, reason?.slice(0, 200));
    res.status(result.ok ? 200 : 400).json(result);
  });

  // --- Notice & Escalation Operator Actions ---

  app.post('/api/notices/:noticeId/actions/:actionId/execute', async (req, res) => {
    const { noticeId, actionId } = req.params;
    const result = await engine.executeNoticeAction(noticeId, actionId, false);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/notices/:noticeId/actions/:actionId/dismiss', (req, res) => {
    const { noticeId, actionId } = req.params;
    const result = engine.dismissNoticeAction(noticeId, actionId);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/messages/:messageId/acknowledge', (req, res) => {
    const { messageId } = req.params;
    const result = engine.acknowledgeEscalation(messageId);
    res.status(result.ok ? 200 : 400).json(result);
  });

  // Return JSON 404 for unknown API paths
  app.use('/api', (_req, res) => {
    res.status(404).json({ ok: false, message: 'API route not found.' });
  });

  // --- Vite Middleware (Dev) or Static Assets (Prod) ---
  let closeVite: (() => Promise<void>) | undefined;
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: { server },
        ws: process.env.DISABLE_HMR === 'true' ? false : { server },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
    closeVite = () => vite.close();
  } else {
    const distDir = path.resolve(__dirname, fs.existsSync(path.resolve(__dirname, 'index.html')) ? '.' : 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(PORT, HOST, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await closeVite?.();
    throw error;
  }
  const displayHost = HOST === '0.0.0.0' || HOST === '127.0.0.1' ? 'localhost' : HOST;
  console.log(`HotelOps ${isProduction ? 'production' : 'development'} server listening on http://${displayHost}:${PORT}`);
  void engine.initializeReadOnly();

  const handleShutdown = async () => {
    engine.shutdown();
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    const httpClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all([httpClosed, closeVite?.()]);
  };

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void handleShutdown().catch(reportServerError);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}

function reportServerError(error: unknown): void {
  const code = (error as NodeJS.ErrnoException)?.code;
  const message = code === 'EADDRINUSE'
    ? `Port ${PORT} is already in use. Set PORT in .env or stop the other server.`
    : error instanceof Error ? error.message : String(error);
  console.error(`HotelOps: ${message}`);
  process.exitCode = 1;
}

void startServer().catch(reportServerError);
