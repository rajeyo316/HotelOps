import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import {
  ApiErrorEntry,
  AutomationMode,
  BookingState,
  DashboardSnapshot,
  DayStatus,
  EndOfDayReport,
  HotelEventRecord,
  HousekeepingJob,
  LogEntry,
  LogLevel,
  MaintenanceJob,
  MessageState,
  MessageTopic,
  MonitorIncident,
  MonitorIncidentType,
  NoticeState,
  OperationalSummary,
  ProposedNoticeAction,
  RoomState,
} from '../src/shared/types.ts';
import {
  buildAssessmentPerformance,
  ESTIMATED_SCORE_NOTE,
} from '../src/shared/assessmentMonitor.ts';
import {
  addHotelMinutes,
  diffHotelMinutes,
  parseHotelTime,
} from '../src/shared/time.ts';
import {
  buildDeterministicReply,
  classifyMessageDeterministic,
  deriveRoomTopology,
  evaluateRoomSuitability,
  mergeBookingRequirements,
  normalizeRoomType,
  parseBookingCommentDeterministic,
  sanitizeReplyText,
  sanitizeTopics,
  SLA_MINUTES,
  WORKER_CAPACITY,
} from '../src/shared/rules.ts';
import {
  HotelApiClient,
  HotelApiError,
  interpretDayStatus,
  NormalizedEvent,
  normalizeBookingRecord,
  normalizeBookingsResponse,
  normalizeRoomsResponse,
} from './hotelApiClient.ts';
import { GeminiHotelService } from './geminiService.ts';
import {
  computeOptimalAssignments,
  prioritizeHousekeepingQueue,
  prioritizeMaintenanceQueue,
} from './optimizer.ts';
import {
  buildNoticeObligations,
  evaluateObligationsAgainstState,
  getNoticeReservedRoomIds,
} from './noticeScheduler.ts';

export interface HotelOpsEngineOptions {
  apiClient?: HotelApiClient;
  geminiService?: GeminiHotelService;
  pollIntervalMs?: number;
  lockFilePath?: string | null;
  enableFileLock?: boolean;
  scheduleCycles?: boolean;
  now?: () => number;
}

const DEFAULT_LOCK_FILE = path.resolve(process.cwd(), '.hotelops.lock');

/**
 * Core autonomous hotel operations engine.
 * Fully decoupled from Express and React so it runs reliably headless or with a dashboard.
 */
export class HotelOpsEngine extends EventEmitter {
  public readonly api: HotelApiClient;
  public readonly gemini: GeminiHotelService;

  private readonly pollIntervalMs: number;
  private readonly scheduleCycles: boolean;
  private readonly now: () => number;
  private readonly lockFilePath: string | null;
  private readonly enableFileLock: boolean;

  private pollTimer: NodeJS.Timeout | null = null;
  private tickInFlight = false;
  private lockHeld = false;
  private lastReadOnlySyncMs = 0;
  private lastBookingsRefreshMs = 0;
  private lastRoomsRefreshMs = 0;
  private readOnlyLoopTimer: NodeJS.Timeout | null = null;

  // Core operational state
  private connected = false;
  private lastSyncAt: string | null = null;
  private lastSyncError: string | null = null;
  private hotelTime: string | null = null;
  private dayStatus: DayStatus = 'unknown';
  private automationMode: AutomationMode = 'read_only';
  private eventCursor: string | number = 0;
  private rawStatus: Record<string, unknown> | undefined;
  private sessionFingerprint: string | null = null;
  private waitingForNextSession = false;
  private lastInactiveDayLogged = false;

  private rooms = new Map<string, RoomState>();
  private bookings = new Map<string, BookingState>();
  private messages = new Map<string, MessageState>();
  private housekeepingJobs = new Map<string, HousekeepingJob>();
  private maintenanceJobs = new Map<string, MaintenanceJob>();
  private maintenanceByMessage = new Map<string, MaintenanceJob>();
  private notices = new Map<string, NoticeState>();

  private processedEventIds = new Set<string>();
  private executedActionKeys = new Set<string>();
  private actionCooldownUntil = new Map<string, { hotelTime?: string; wallMs: number }>();
  private assignmentMutex: Promise<void> = Promise.resolve();
  private uncertainRepairs = new Map<string, string>();
  private commentPrefetchInFlight = false;
  private readonly pendingCommentAnalysis = new WeakMap<BookingState, { key: string; done: Promise<void> }>();
  private pendingRoomLocks = new Set<string>();
  private pendingBookingLocks = new Set<string>();
  private analyzedCommentHashes = new Map<string, string>(); // bookingId -> comment string
  private recentEvents: HotelEventRecord[] = [];
  private logs: LogEntry[] = [];
  private apiErrors: ApiErrorEntry[] = [];
  private monitorIncidents: MonitorIncident[] = [];
  private report: EndOfDayReport | null = null;

  // Operational metrics
  private cleaningsCompleted = 0;
  private repairsCompleted = 0;
  private cleaningsWithin4h = 0;
  private arrivalsWithin30m = 0;
  private messagesWithinSla = 0;
  private repairsWithin2h = 0;
  private noticeActionsExecuted = 0;

  constructor(options: HotelOpsEngineOptions = {}) {
    super();
    this.scheduleCycles = options.scheduleCycles ?? true;
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = Math.max(
      1000,
      Number(options.pollIntervalMs ?? process.env.POLL_INTERVAL_MS ?? 2000)
    );
    this.enableFileLock = options.enableFileLock ?? true;
    this.lockFilePath =
      options.lockFilePath !== undefined ? options.lockFilePath : DEFAULT_LOCK_FILE;

    this.api =
      options.apiClient ??
      new HotelApiClient({
        mutationJournalPath: path.resolve(process.cwd(), '.hotelops-mutations.jsonl'),
        onRequest: (info) => {
          if (info.hotelTime) {
            this.updateHotelTime(info.hotelTime);
          }
          if (info.error && info.kind !== 'inactive_day') {
            this.recordApiError(info.method, info.path, info.statusCode, info.error);
          }
        },
      });

    this.gemini =
      options.geminiService ??
      new GeminiHotelService({
        onError: ({ operation, message, isQuotaError }) => {
          this.addLog(
            'warn',
            'gemini',
            isQuotaError
              ? `Gemini quota/rate limit during ${operation} — falling back to deterministic logic for 5 minutes: ${message}`
              : `Gemini fallback during ${operation}: ${message}`
          );
        },
      });

    // Seed baseline 20-room topology structure as placeholders ONLY if API hasn't returned yet
    // (clearly disconnected until live GET /rooms succeeds).
  }

  /**
   * Initializes in read-only mode on startup: connects to the API to inspect readiness
   * and populates live state without dispatching any mutating POST commands.
   */
  public async initializeReadOnly(): Promise<void> {
    this.addLog('info', 'engine', 'HotelOps initialized in read-only mode. Waiting for Start Automation.');

    if (!this.api.isConfigured()) {
      this.connected = false;
      this.lastSyncError =
        'HOTEL_API_KEY is not configured. Add it to your server environment (.env) to connect to the live hotel API.';
      this.addLog('warn', 'api', this.lastSyncError);
      this.emitSnapshot();
      return;
    }

    await this.syncReadOnly();

    // Keep refreshing read-only telemetry gently every 10s while waiting for Start
    if (!this.readOnlyLoopTimer) {
      this.readOnlyLoopTimer = setInterval(() => {
        if (this.automationMode === 'read_only' && !this.tickInFlight && this.api.isConfigured()) {
          void this.syncReadOnly();
        }
      }, 10000);
      this.readOnlyLoopTimer.unref?.();
    }
  }

  /**
   * Stops all timers and releases any instance lock cleanly (for graceful shutdown).
   */
  public shutdown(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.readOnlyLoopTimer) {
      clearInterval(this.readOnlyLoopTimer);
      this.readOnlyLoopTimer = null;
    }
    this.releaseFileLock();
  }

  /**
   * Performs a safe read-only refresh of /status, /rooms, and /bookings.
   */
  public async syncReadOnly(): Promise<DashboardSnapshot> {
    if (!this.api.isConfigured()) {
      this.connected = false;
      this.lastSyncError = 'HOTEL_API_KEY is not configured on the server.';
      this.emitSnapshot();
      return this.getSnapshot();
    }

    try {
      await this.refreshStatus();
      this.connected = true;
      this.lastSyncAt = new Date().toISOString();
      this.lastReadOnlySyncMs = Date.now();
      if (this.dayStatus === 'finished') {
        this.lastSyncError = null;
        this.lastInactiveDayLogged = false;
        if (!this.report) {
          this.report = this.buildEndOfDayReport();
        }
        this.emitSnapshot();
        return this.getSnapshot();
      }
      await this.refreshRooms();
      await this.refreshBookings(true);
      this.lastSyncError = null;
      this.lastInactiveDayLogged = false;
    } catch (err) {
      if (err instanceof HotelApiError && err.kind === 'inactive_day') {
        this.connected = true;
        if (err.statusCode === 410 || /hotel day is over/i.test(err.message)) {
          this.dayStatus = 'finished';
          this.lastSyncError = null;
          if (!this.report && (this.rooms.size > 0 || this.bookings.size > 0 || this.recentEvents.length > 0)) {
            this.report = this.buildEndOfDayReport();
          }
        } else {
          this.dayStatus = 'not_started';
          this.lastSyncError =
            'Connected to Azzurro Hotels API, but no hotel day is running yet. Start a practice or final run on your interview page, then click Sync.';
        }
        this.lastSyncAt = new Date().toISOString();
        if (!this.lastInactiveDayLogged) {
          this.addLog('warn', 'api', `API reachable (HTTP ${err.statusCode ?? 409}): ${err.message}`);
          this.lastInactiveDayLogged = true;
        }
      } else if (err instanceof HotelApiError && err.kind === 'invalid_credentials') {
        this.connected = false;
        this.lastInactiveDayLogged = false;
        this.lastSyncError = `Authentication failed (HTTP ${err.statusCode}): verify HOTEL_API_KEY in server Secrets.`;
        this.addLog('error', 'api', this.lastSyncError);
      } else if (err instanceof HotelApiError && err.kind === 'network_error') {
        this.connected = false;
        this.lastInactiveDayLogged = false;
        this.lastSyncError = `Network error reaching hotel API: ${err.message}`;
        this.addLog('error', 'api', this.lastSyncError);
      } else {
        this.connected = false;
        this.lastInactiveDayLogged = false;
        this.lastSyncError = err instanceof Error ? err.message : String(err);
        this.addLog('error', 'api', `Read-only sync failed: ${this.lastSyncError}`);
      }
    }

    this.emitSnapshot();
    return this.getSnapshot();
  }

  /**
   * Executes safe read-only GET probes across all four documented endpoints.
   * Never executes POST commands or exposes secrets.
   */
  public async runConnectionDiagnostics() {
    return this.api.probeReadOnlyEndpoints();
  }

  /**
   * Starts the continuous autonomous event-processing and task scheduling engine.
   */
  public startAutomation(): { ok: boolean; message: string } {
    if (this.automationMode === 'active') {
      return { ok: true, message: 'Automation engine is already running.' };
    }
    if (!this.api.isConfigured()) {
      return {
        ok: false,
        message: 'Cannot start automation: HOTEL_API_KEY is not configured on the server.',
      };
    }
    if (!this.acquireFileLock()) {
      return {
        ok: false,
        message:
          'Another HotelOps instance appears to hold the run lock (.hotelops.lock). Stop the other instance before starting.',
      };
    }

    if (this.dayStatus === 'finished') {
      this.waitingForNextSession = true;
      this.addLog('info', 'engine', 'Automation armed and waiting for the next hotel session to start.');
    } else {
      this.waitingForNextSession = false;
      this.addLog('info', 'engine', 'Autonomous operations engine started.');
    }
    this.automationMode = 'active';
    this.emitSnapshot();

    // Run immediately, then on interval without overlapping ticks
    if (this.scheduleCycles) {
      void this.runCycle();
      this.pollTimer = setInterval(() => {
        if (this.automationMode === 'active') void this.runCycle();
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    }

    return {
      ok: true,
      message: this.waitingForNextSession
        ? 'Waiting for next hotel session to start.'
        : 'Automation engine started.',
    };
  }

  /**
   * Stops the autonomous engine while preserving synchronized read-only state.
   */
  public stopAutomation(reason = 'Stopped by operator.'): { ok: boolean; message: string } {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.automationMode = 'read_only';
    this.waitingForNextSession = false;
    this.releaseFileLock();
    this.addLog('info', 'engine', `Automation paused: ${reason}`);
    this.emitSnapshot();
    return { ok: true, message: reason };
  }

  /**
   * Executes one full deterministic cycle:
   *  1. Poll status & stop cleanly if hotel day is finished.
   *  2. Drain all pages of events since cursor & reconcile state.
   *  3. Periodically refresh rooms & hourly bookings baseline.
   *  4. Execute priority-ordered tasks (messages -> repairs -> notices -> allocation -> housekeeping).
   */
  public async runCycle(): Promise<void> {
    if (this.tickInFlight) return;
    if (!this.api.isConfigured()) return;

    this.tickInFlight = true;
    try {
      // 1. Check live status & hotel_time
      await this.refreshStatus();
      this.connected = true;
      this.lastSyncError = null;
      this.lastSyncAt = new Date().toISOString();

      if (this.dayStatus === 'finished') {
        if (this.waitingForNextSession) {
          this.emitSnapshot();
          return;
        }
        this.addLog(
          'info',
          'engine',
          `Hotel day finished at ${this.hotelTime ?? 'end of day'}. Generating end-of-day operational report.`
        );
        this.report = this.buildEndOfDayReport();
        this.stopAutomation('Hotel day finished according to API status.');
        return;
      }

      if (this.dayStatus === 'not_started') {
        this.emitSnapshot();
        return;
      }

      this.waitingForNextSession = false;

      // 2. Refresh rooms frequently (every 6s) and initial/periodic bookings baseline (every 45s)
      const now = this.now();
      if (this.rooms.size === 0 || now - this.lastRoomsRefreshMs >= 6000) {
        await this.refreshRooms();
      }
      if (this.bookings.size === 0 || now - this.lastBookingsRefreshMs >= 45000) {
        await this.refreshBookings(false);
      }

      // 3. Drain ALL pages of new events from cursor
      await this.drainEvents();

      // 4. Execute autonomous actions ONLY when mode is active (finished state returned above)
      if (this.automationMode === 'active') {
        // Priority A: Safety guest messages (30m SLA)
        await this.processPendingMessages(true);

        // Priority B: Active notice obligations, room reservations, notice repairs/cleans & verified relocations
        // (Runs BEFORE ordinary room allocation, maintenance, and housekeeping to protect 25/25 notice SLA)
        if (this.automationMode === 'active') await this.processPendingNotices();

        // Priority C: Optimal constrained room allocation for waiting arrivals (30m wait deadline!)
        // (Excludes notice-reserved rooms and validates all mandatory constraints before POST /assign)
        if (this.automationMode === 'active') await this.processRoomAllocations();

        // Priority D: All remaining guest messages (2h SLA)
        if (this.automationMode === 'active') await this.processPendingMessages(false);

        // Priority E: Ordinary broken equipment repairs (1 technician, 2h SLA — notice repairs preempted above)
        if (this.automationMode === 'active') await this.withAssignmentLock(() => this.processMaintenanceQueue());

        // Priority F: Ordinary housekeeping turnaround (2 cleaners max, 4h deadline — notice cleaning preempted above)
        if (this.automationMode === 'active') await this.withAssignmentLock(() => this.processHousekeepingQueue());
      }

      // Preparing a future arrival must not extend the polling cycle.
      this.prefetchBookingComment();

      this.lastInactiveDayLogged = false;
      // Keep operational summary & report up to date
      this.recomputeQueues();
      this.emitSnapshot();
    } catch (err) {
      if (err instanceof HotelApiError && err.kind === 'inactive_day') {
        this.connected = true;
        this.lastSyncAt = new Date().toISOString();
        if (err.statusCode === 410 || /hotel day is over/i.test(err.message)) {
          this.dayStatus = 'finished';
          this.lastSyncError = null;
          if (!this.waitingForNextSession) {
            if (!this.report) {
              this.report = this.buildEndOfDayReport();
            }
            this.stopAutomation('Hotel day finished (HTTP 410).');
            return;
          }
        } else {
          this.dayStatus = 'not_started';
          this.lastSyncError =
            'Connected to Azzurro Hotels API, but no hotel day is running yet. Start a practice or final run on your interview page.';
          if (!this.lastInactiveDayLogged) {
            this.addLog('warn', 'engine', `Waiting for hotel day to start (HTTP ${err.statusCode ?? 409}).`);
            this.lastInactiveDayLogged = true;
          }
        }
      } else if (err instanceof HotelApiError && err.kind === 'invalid_credentials') {
        this.connected = false;
        this.lastSyncError = `Authentication failed (HTTP ${err.statusCode}): verify HOTEL_API_KEY in server Secrets.`;
        this.addLog('error', 'api', this.lastSyncError);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastSyncError = msg;
        this.addLog('error', 'engine', `Cycle error: ${msg}`);
        if (err instanceof HotelApiError && !err.statusCode) {
          this.connected = false;
        }
      }
      this.emitSnapshot();
    } finally {
      this.tickInFlight = false;
    }
  }

  /**
   * Public helper used by isolated tests to inject a normalized event batch directly
   * into the engine's exact event reconciliation logic.
   */
  public async ingestEventsForTesting(events: NormalizedEvent[]): Promise<void> {
    for (const evt of events) {
      await this.processSingleEvent(evt);
    }
    this.recomputeQueues();
    this.emitSnapshot();
  }

  /**
   * Seeds room/booking state directly for isolated unit tests (never called during live runtime).
   */
  public seedStateForTesting(data: {
    hotelTime: string;
    rooms?: RoomState[];
    bookings?: BookingState[];
    dayStatus?: DayStatus;
  }): void {
    this.hotelTime = data.hotelTime;
    this.dayStatus = data.dayStatus ?? 'running';
    if (data.rooms) {
      this.rooms.clear();
      for (const r of data.rooms) this.rooms.set(r.room, { ...r });
    }
    if (data.bookings) {
      this.bookings.clear();
      for (const b of data.bookings) this.bookings.set(b.bookingId, { ...b });
    }
    this.recomputeQueues();
  }

  // --- API Refresh & Reconciliation ---

  private extractSessionFingerprint(data: Record<string, unknown>): string | null {
    const keys = ['session_id', 'sessionId', 'run_id', 'runId', 'day_id', 'dayId', 'started_at', 'startedAt', 'date'];
    const parts: string[] = [];
    for (const k of keys) {
      const v = data[k];
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        parts.push(`${k}=${String(v).trim()}`);
      }
    }
    return parts.length > 0 ? parts.join('|') : null;
  }

  private resetSessionState(reason: string, nextHotelTime: string | null): void {
    this.eventCursor = 0;
    this.processedEventIds.clear();
    this.executedActionKeys.clear();
    this.actionCooldownUntil.clear();
    this.uncertainRepairs.clear();
    this.pendingRoomLocks.clear();
    this.pendingBookingLocks.clear();
    this.analyzedCommentHashes.clear();

    this.rooms.clear();
    this.bookings.clear();
    this.messages.clear();
    this.housekeepingJobs.clear();
    this.maintenanceJobs.clear();
    this.maintenanceByMessage.clear();
    this.notices.clear();

    this.recentEvents = [];
    this.monitorIncidents = [];
    this.report = null;

    this.cleaningsCompleted = 0;
    this.repairsCompleted = 0;
    this.cleaningsWithin4h = 0;
    this.arrivalsWithin30m = 0;
    this.messagesWithinSla = 0;
    this.repairsWithin2h = 0;
    this.noticeActionsExecuted = 0;

    this.lastBookingsRefreshMs = 0;
    this.lastRoomsRefreshMs = 0;
    this.hotelTime = nextHotelTime;
    this.lastInactiveDayLogged = false;

    if (typeof this.api.resetStats === 'function') {
      this.api.resetStats();
    }

    this.addLog('info', 'engine', `Detected new hotel session (${reason}). Reset previous session state.`);
  }

  private async refreshStatus(): Promise<void> {
    const prevDayStatus = this.dayStatus;
    const prevHotelTime = this.hotelTime;
    const prevFingerprint = this.sessionFingerprint;

    const res = await this.api.getStatus();
    this.rawStatus = res.data;

    const nextFingerprint = this.extractSessionFingerprint(res.data);
    const nextStatus = interpretDayStatus(res.data, res.hotelTime ?? prevHotelTime);

    const fingerprintChanged =
      prevFingerprint !== null &&
      nextFingerprint !== null &&
      prevFingerprint !== nextFingerprint;
    const transitionedFromFinished =
      prevDayStatus === 'finished' && nextStatus === 'running';

    let significantClockRewind = false;
    if (res.hotelTime && prevHotelTime && nextStatus === 'running') {
      const diff = diffHotelMinutes(prevHotelTime, res.hotelTime);
      if (diff !== null && diff <= -60) {
        significantClockRewind = true;
      }
    }

    const hadSessionData =
      this.rooms.size > 0 ||
      this.bookings.size > 0 ||
      this.recentEvents.length > 0 ||
      this.eventCursor !== 0 ||
      this.report !== null;

    if (
      hadSessionData &&
      (transitionedFromFinished || fingerprintChanged || significantClockRewind)
    ) {
      const reason = transitionedFromFinished
        ? 'status transitioned finished -> running'
        : fingerprintChanged
          ? 'session identifier changed'
          : `hotel clock restarted (${prevHotelTime} -> ${res.hotelTime})`;
      this.resetSessionState(reason, res.hotelTime ?? null);
    } else if (res.hotelTime) {
      this.updateHotelTime(res.hotelTime);
    }

    this.sessionFingerprint = nextFingerprint;
    this.dayStatus = nextStatus;
    this.api.setMutationSession(nextFingerprint ?? res.hotelTime?.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? null);
    if (nextStatus === 'finished' || nextStatus === 'not_started') this.api.setSessionWritable(false);
    else if (nextStatus === 'running') this.api.setSessionWritable(true);
  }

  private async refreshRooms(): Promise<Set<string>> {
    const res = await this.api.getRooms();
    this.lastRoomsRefreshMs = this.now();
    if (res.hotelTime) {
      this.updateHotelTime(res.hotelTime);
    }
    const apiRooms = normalizeRoomsResponse(res.data);
    this.api.reconcileObservedAssignments(apiRooms, res.hotelTime);
    for (const apiRoom of apiRooms) {
      const existing = this.rooms.get(apiRoom.room);
      if (!existing) {
        if (!apiRoom.clean && !apiRoom.dirtySince && this.hotelTime) {
          apiRoom.dirtySince = this.hotelTime;
          apiRoom.cleaningDeadline = addHotelMinutes(
            this.hotelTime,
            SLA_MINUTES.CLEANING_DEADLINE
          );
        }
        this.rooms.set(apiRoom.room, apiRoom);
        if (!apiRoom.clean && !apiRoom.occupied) {
          this.ensureHousekeepingJob(apiRoom.room, apiRoom.dirtySince ?? this.hotelTime ?? '');
        }
        if (apiRoom.currentBookingId && !apiRoom.currentGuestName) {
          apiRoom.currentGuestName = this.bookings.get(apiRoom.currentBookingId)?.guestName;
        }
        continue;
      }

      const resolvedBookingId = apiRoom.occupied ? apiRoom.currentBookingId : undefined;
      const resolvedGuestName =
        apiRoom.occupied
          ? apiRoom.currentGuestName ||
            (resolvedBookingId ? this.bookings.get(resolvedBookingId)?.guestName : undefined) ||
            (existing.currentBookingId === resolvedBookingId ? existing.currentGuestName : undefined)
          : undefined;

      const explicitRepairComplete = [
        'repairing', 'under_repair', 'in_maintenance', 'technician_inside', 'repair_inside',
      ].some((key) => apiRoom.raw?.[key] === false) && !apiRoom.repairing;
      const repairing = apiRoom.repairing || (existing.repairing && !explicitRepairComplete);

      // Preserve local notice restrictions, repair metadata, and active deadline tracking
      const merged: RoomState = {
        ...apiRoom,
        noticeRestricted: existing.noticeRestricted,
        noticeRestrictionReason: existing.noticeRestrictionReason,
        needsRepair: apiRoom.needsRepair || existing.needsRepair,
        repairing,
        repairIssue: apiRoom.repairIssue || existing.repairIssue,
        repairReportedAt: existing.repairReportedAt,
        repairDeadline: existing.repairDeadline,
        repairStartedAt: apiRoom.repairStartedAt || existing.repairStartedAt,
        repairExpectedFinish: existing.repairExpectedFinish,
        dirtySince: apiRoom.clean
          ? undefined
          : apiRoom.dirtySince || existing.dirtySince || this.hotelTime || undefined,
        cleaningDeadline: apiRoom.clean
          ? undefined
          : existing.cleaningDeadline ||
            (this.hotelTime
              ? addHotelMinutes(
                  apiRoom.dirtySince || existing.dirtySince || this.hotelTime,
                  SLA_MINUTES.CLEANING_DEADLINE
                )
              : undefined),
        cleaningStartedAt: apiRoom.cleaning
          ? apiRoom.cleaningStartedAt || existing.cleaningStartedAt
          : undefined,
        cleaningExpectedFinish: apiRoom.cleaning ? existing.cleaningExpectedFinish : undefined,
        currentBookingId: resolvedBookingId,
        currentGuestName: resolvedGuestName,
      };

      // Detect newly dirty rooms discovered via /rooms
      if (!merged.clean && !merged.occupied) {
        const job = this.ensureHousekeepingJob(merged.room, merged.dirtySince ?? this.hotelTime ?? '');
        if (merged.cleaning && job.status === 'queued') {
          job.status = 'in_progress';
          job.startedAt = job.startedAt || merged.cleaningStartedAt || this.hotelTime || undefined;
          job.expectedFinish =
            job.expectedFinish ||
            (job.startedAt
              ? addHotelMinutes(job.startedAt, SLA_MINUTES.CLEANING_DURATION)
              : undefined);
        }
      }
      // Mark housekeeping job done if API now reports clean
      if (merged.clean && existing && !existing.clean) {
        const job = this.housekeepingJobs.get(merged.room);
        if (job && job.status !== 'done') {
          job.status = 'done';
          job.finishedAt = this.hotelTime ?? undefined;
        }
      }
      // Sync repair completion if API clears repairing flag
      if (existing.repairing && explicitRepairComplete) {
        merged.needsRepair = apiRoom.needsRepair;
        merged.repairExpectedFinish = undefined;
      }

      this.rooms.set(merged.room, merged);

      // Reconcile authoritative occupied_by back to local booking if it was still pending/arrived
      if (merged.occupied && merged.currentBookingId) {
        const occBooking = this.bookings.get(merged.currentBookingId);
        if (occBooking && (occBooking.status === 'arrived' || occBooking.status === 'confirmed')) {
          occBooking.assignedRoom = merged.room;
          occBooking.status = 'checked_in';
          occBooking.lastUpdatedSource = 'event';
          occBooking.lastUpdatedAt = this.hotelTime ?? occBooking.lastUpdatedAt;
        }
      }
    }
    this.refreshAllNoticeObligations();
    return new Set(apiRooms.map((room) => room.room));
  }

  private async refreshBookings(initialLoad: boolean): Promise<void> {
    const apiBookings: BookingState[] = [];
    const maxPages = 25;

    const firstRes = await this.api.getBookings(1);
    this.lastBookingsRefreshMs = this.now();
    if (firstRes.hotelTime) {
      this.updateHotelTime(firstRes.hotelTime);
    }
    apiBookings.push(...normalizeBookingsResponse(firstRes.data, this.hotelTime));

    const reportedPages = Number(firstRes.data.pages ?? firstRes.data.total_pages ?? 1);
    const totalPages = Number.isFinite(reportedPages) && reportedPages > 1
      ? Math.min(maxPages, Math.floor(reportedPages))
      : 1;

    for (let page = 2; page <= totalPages; page++) {
      const pageRes = await this.api.getBookings(page);
      if (pageRes.hotelTime) {
        this.updateHotelTime(pageRes.hotelTime);
      }
      apiBookings.push(...normalizeBookingsResponse(pageRes.data, this.hotelTime));
    }

    for (const incoming of apiBookings) {
      const existing = this.bookings.get(incoming.bookingId);
      if (!existing) {
        if (incoming.status === 'arrived' && !incoming.waitDeadline && (incoming.arrivedAt || this.hotelTime)) {
          incoming.arrivedAt = incoming.arrivedAt || this.hotelTime || undefined;
          incoming.waitDeadline = addHotelMinutes(
            incoming.arrivedAt,
            SLA_MINUTES.ARRIVAL_WAIT
          );
        }
        this.bookings.set(incoming.bookingId, incoming);
        continue;
      }

      const apiStepFree =
        incoming.requirements.stepFreeRequired || existing.requirements.stepFreeRequired;

      // IMPORTANT: Hourly booking report is stale relative to newer events!
      // Preserve newer event-driven status/room/comment changes and ALL mandatory constraints unless initial load.
      if (!initialLoad && existing.lastUpdatedSource === 'event') {
        const mergedReqs = mergeBookingRequirements(incoming.requirements, existing.requirements);
        const merged: BookingState = {
          ...existing,
          // Fill in any previously blank metadata only
          checkInDate: existing.checkInDate || incoming.checkInDate,
          checkOutDate: existing.checkOutDate || incoming.checkOutDate,
          expectedArrival: existing.expectedArrival || incoming.expectedArrival,
          partySize: Math.max(existing.partySize || 1, incoming.partySize || 1),
          guestName:
            existing.guestName.startsWith('Guest ') && !incoming.guestName.startsWith('Guest ')
              ? incoming.guestName
              : existing.guestName,
          requirements: mergedReqs,
          raw: { ...(incoming.raw ?? {}), ...(existing.raw ?? {}) },
        };
        this.bookings.set(incoming.bookingId, merged);
      } else {
        const baseReqs =
          existing.comment === incoming.comment && existing.requirements.source === 'gemini'
            ? mergeBookingRequirements(incoming.requirements, existing.requirements)
            : mergeBookingRequirements(existing.requirements, incoming.requirements);
        const merged: BookingState = {
          ...incoming,
          requirements: baseReqs,
          assignedRoom: incoming.assignedRoom || existing.assignedRoom,
          arrivedAt: incoming.arrivedAt || existing.arrivedAt,
          waitDeadline: existing.waitDeadline || incoming.waitDeadline,
          assignmentRationale: existing.assignmentRationale,
        };
        this.bookings.set(incoming.bookingId, merged);
      }
    }

    // Backfill guest names for rooms populated from /rooms occupied_by IDs
    for (const room of this.rooms.values()) {
      if (room.occupied && room.currentBookingId && !room.currentGuestName) {
        room.currentGuestName = this.bookings.get(room.currentBookingId)?.guestName;
      }
    }
  }

  private async drainEvents(): Promise<void> {
    const maxPages = 15;
    for (let page = 0; page < maxPages; page++) {
      const result = await this.api.getEvents(this.eventCursor);
      if (result.hotelTime) {
        this.updateHotelTime(result.hotelTime);
      }

      if (result.events.length === 0) {
        if (String(result.nextCursor) !== String(this.eventCursor)) {
          this.eventCursor = result.nextCursor;
        }
        break;
      }

      for (const evt of result.events) {
        await this.processSingleEvent(evt);
      }

      const prevCursor = String(this.eventCursor);
      this.eventCursor = result.nextCursor;

      if (!result.hasMore || String(this.eventCursor) === prevCursor) {
        break;
      }
    }
  }

  private async processSingleEvent(evt: NormalizedEvent): Promise<void> {
    const dedupeKey = `${evt.id}:${evt.type}`;
    if (this.processedEventIds.has(dedupeKey)) {
      return;
    }
    this.processedEventIds.add(dedupeKey);

    if (evt.hotelTime) {
      this.updateHotelTime(evt.hotelTime);
    }

    const eventTime = evt.hotelTime || this.hotelTime || '';
    const p = evt.payload;
    let summary = `Event ${evt.type}`;

    switch (evt.type) {
      case 'booking.created':
      case 'booking.changed': {
        const bookingObj = (p.booking && typeof p.booking === 'object'
          ? p.booking
          : p) as Record<string, unknown>;
        const normalized = normalizeBookingRecord(bookingObj, 'event', eventTime);
        if (normalized) {
          const existing = this.bookings.get(normalized.bookingId);
          if (existing && evt.type === 'booking.changed') {
            const hasExplicitType =
              bookingObj.room_type !== undefined ||
              bookingObj.roomType !== undefined ||
              bookingObj.type !== undefined ||
              bookingObj.requested_type !== undefined ||
              bookingObj.category !== undefined;
            const hasExplicitGuest =
              bookingObj.guest_name !== undefined ||
              bookingObj.guestName !== undefined ||
              bookingObj.guest !== undefined ||
              bookingObj.name !== undefined;
            const hasExplicitParty =
              bookingObj.party_size !== undefined ||
              bookingObj.guests !== undefined ||
              bookingObj.occupancy !== undefined ||
              bookingObj.people !== undefined;
            const hasExplicitStatus =
              bookingObj.status !== undefined || bookingObj.state !== undefined;

            const mergedComment = normalized.comment || existing.comment;
            const commentChanged = mergedComment !== existing.comment;
            const mergedType = hasExplicitType ? normalized.requestedType : existing.requestedType;
            const typeChanged = mergedType !== existing.requestedType;
            const mergedGuest = hasExplicitGuest ? normalized.guestName : existing.guestName;
            const mergedParty = hasExplicitParty ? normalized.partySize : existing.partySize;
            const nextReqs =
              commentChanged || typeChanged
                ? mergeBookingRequirements(
                    existing.requirements,
                    parseBookingCommentDeterministic(mergedComment, mergedType)
                  )
                : existing.requirements;
            const stepFreeRequired =
              bookingObj.step_free === true ||
              bookingObj.stepFree === true ||
              bookingObj.accessible === true ||
              existing.requirements.stepFreeRequired ||
              nextReqs.stepFreeRequired;
            if (commentChanged || typeChanged) {
              this.analyzedCommentHashes.delete(normalized.bookingId);
            }
            this.bookings.set(normalized.bookingId, {
              ...existing,
              ...normalized,
              guestName: mergedGuest,
              requestedType: mergedType,
              partySize: mergedParty,
              comment: mergedComment,
              requirements: {
                ...nextReqs,
                stepFreeRequired,
              },
              assignedRoom: normalized.assignedRoom ?? existing.assignedRoom,
              checkInDate: normalized.checkInDate ?? existing.checkInDate,
              checkOutDate: normalized.checkOutDate ?? existing.checkOutDate,
              expectedArrival: normalized.expectedArrival ?? existing.expectedArrival,
              arrivedAt: normalized.arrivedAt ?? existing.arrivedAt,
              waitDeadline: existing.waitDeadline,
              status: !hasExplicitStatus
                ? existing.status
                : normalized.status === 'confirmed' && existing.status === 'arrived'
                  ? 'arrived'
                  : normalized.status,
              lastUpdatedAt: eventTime,
              lastUpdatedSource: 'event',
              raw: { ...(existing.raw ?? {}), ...bookingObj },
            });
            summary = `Booking ${normalized.bookingId} updated (${mergedGuest})`;
          } else {
            this.bookings.set(normalized.bookingId, normalized);
            summary = `Booking ${normalized.bookingId} created (${normalized.guestName}, ${normalized.requestedType})`;
          }
          this.addLog('info', 'allocation', summary);
        }
        break;
      }

      case 'booking.cancelled': {
        const bookingId = extractString(p, ['booking_id', 'bookingId', 'id']);
        if (bookingId) {
          const existing = this.bookings.get(bookingId);
          if (existing) {
            existing.status = 'cancelled';
            existing.lastUpdatedAt = eventTime;
            existing.lastUpdatedSource = 'event';
            existing.waitDeadline = undefined;
            if (existing.assignedRoom) {
              const rm = this.rooms.get(existing.assignedRoom);
              if (rm && rm.currentBookingId === bookingId && !rm.occupied) {
                rm.currentBookingId = undefined;
                rm.currentGuestName = undefined;
              }
            }
            summary = `Booking ${bookingId} (${existing.guestName}) cancelled`;
          } else {
            this.bookings.set(bookingId, {
              bookingId,
              guestName: extractString(p, ['guest_name', 'guestName']) ?? `Guest ${bookingId}`,
              requestedType: normalizeRoomType(p.room_type ?? p.type ?? 'single'),
              partySize: 1,
              status: 'cancelled',
              comment: '',
              requirements: parseBookingCommentDeterministic(''),
              lastUpdatedAt: eventTime,
              lastUpdatedSource: 'event',
            });
            summary = `Booking ${bookingId} cancelled`;
          }
          this.addLog('warn', 'allocation', summary);
        }
        break;
      }

      case 'guest.arrived': {
        const bookingId = extractString(p, ['booking_id', 'bookingId', 'id']);
        const existing = bookingId ? this.bookings.get(bookingId) : undefined;
        const waitDeadline = addHotelMinutes(eventTime, SLA_MINUTES.ARRIVAL_WAIT);

        if (existing) {
          if (existing.status !== 'checked_in' && existing.status !== 'cancelled') {
            existing.status = 'arrived';
            existing.arrivedAt = eventTime;
            existing.waitDeadline = waitDeadline;
            existing.lastUpdatedAt = eventTime;
            existing.lastUpdatedSource = 'event';
          }
          // Merge any extra fields carried on guest.arrived event
          const arrivalComment = extractString(p, ['comment', 'comments', 'notes', 'special_requests']);
          if (arrivalComment && arrivalComment !== existing.comment) {
            existing.comment = arrivalComment;
            const mergedReqs = mergeBookingRequirements(
              existing.requirements,
              parseBookingCommentDeterministic(arrivalComment, existing.requestedType)
            );
            existing.requirements = {
              ...mergedReqs,
              stepFreeRequired:
                mergedReqs.stepFreeRequired ||
                p.step_free === true ||
                p.accessible === true,
            };
            this.analyzedCommentHashes.delete(existing.bookingId);
          } else if (p.step_free === true || p.accessible === true) {
            existing.requirements.stepFreeRequired = true;
          }
          summary = `Guest arrived: ${existing.guestName} (${existing.bookingId}), wait deadline ${waitDeadline}`;
        } else if (bookingId) {
          const rawBooking = normalizeBookingRecord(
            { ...p, booking_id: bookingId, status: 'arrived' },
            'event',
            eventTime
          );
          if (rawBooking) {
            rawBooking.arrivedAt = eventTime;
            rawBooking.waitDeadline = waitDeadline;
            this.bookings.set(bookingId, rawBooking);
            summary = `Guest arrived: ${rawBooking.guestName} (${bookingId}), wait deadline ${waitDeadline}`;
          }
        }
        this.addLog('info', 'allocation', summary);
        break;
      }

      case 'guest.checked_out': {
        const roomId = extractString(p, ['room', 'room_number']);
        const bookingId = extractString(p, ['booking_id', 'bookingId']);
        if (bookingId) {
          const b = this.bookings.get(bookingId);
          if (b) {
            b.status = 'checked_out';
            b.checkedOutAt = eventTime;
            b.lastUpdatedAt = eventTime;
            b.lastUpdatedSource = 'event';
          }
        }
        if (roomId) {
          const room = this.ensureRoomExists(roomId);
          room.occupied = false;
          room.clean = false;
          room.currentBookingId = undefined;
          room.currentGuestName = undefined;
          room.dirtySince = eventTime;
          room.cleaningDeadline = addHotelMinutes(eventTime, SLA_MINUTES.CLEANING_DEADLINE);
          this.ensureHousekeepingJob(roomId, eventTime);
          summary = `Room ${roomId} checked out — dirty, 4h clean deadline ${room.cleaningDeadline}`;
        } else {
          summary = `Guest checked out (${bookingId ?? 'unknown'})`;
        }
        this.refreshAllNoticeObligations();
        this.addLog('info', 'housekeeping', summary);
        break;
      }

      case 'cleaning.finished': {
        const roomId = extractString(p, ['room', 'room_number']);
        if (roomId) {
          this.api.reconcileStaffCompletion('clean', roomId, eventTime, SLA_MINUTES.CLEANING_DURATION);
          const room = this.ensureRoomExists(roomId);
          room.cleaning = false;
          room.clean = true;
          room.dirtySince = undefined;
          room.cleaningStartedAt = undefined;
          room.cleaningExpectedFinish = undefined;
          const job = this.housekeepingJobs.get(roomId);
          if (job) {
            if (job.status !== 'done') {
              const rem = diffHotelMinutes(eventTime, job.deadline);
              if (rem === null || rem >= 0) this.cleaningsWithin4h += 1;
              this.cleaningsCompleted += 1;
            }
            job.status = 'done';
            job.finishedAt = eventTime;
          } else {
            this.cleaningsCompleted += 1;
          }
          room.cleaningDeadline = undefined;
          this.refreshAllNoticeObligations();
          summary = `Cleaning finished in room ${roomId} — now ready for check-in`;
          this.addLog('info', 'housekeeping', summary);
        }
        break;
      }

      case 'repair.finished': {
        const roomId = extractString(p, ['room', 'room_number']);
        if (roomId) {
          const room = this.ensureRoomExists(roomId);
          const openJobs = [...this.maintenanceJobs.values()].filter((job) => job.room === roomId && job.status !== 'done');
          const earliestCompletion = room.repairExpectedFinish ??
            this.uncertainRepairs.get(roomId) ??
            openJobs.find((job) => job.status === 'in_progress')?.expectedFinish;
          const predatesWork = [earliestCompletion, ...openJobs.map((job) => job.reportedAt)]
            .some((time) => (diffHotelMinutes(time, eventTime) ?? 0) < 0);
          if (predatesWork) {
            summary = `Ignored stale repair completion for room ${roomId}`;
            this.addLog('info', 'maintenance', summary);
            break;
          }
          this.api.reconcileStaffCompletion('repair', roomId, eventTime, SLA_MINUTES.REPAIR_DURATION);
          this.uncertainRepairs.delete(roomId);
          room.repairing = false;
          room.needsRepair = false;
          room.outOfOrder = false;
          room.repairIssue = undefined;
          room.repairStartedAt = undefined;
          room.repairExpectedFinish = undefined;
          room.repairDeadline = undefined;
          for (const job of openJobs) {
            job.status = 'done';
            job.finishedAt = eventTime;
            this.repairsCompleted += 1;
          }
          this.refreshAllNoticeObligations();
          summary = `Repair finished in room ${roomId}`;
          this.addLog('info', 'maintenance', summary);
        }
        break;
      }

      case 'message.received': {
        const msgObj = (p.message && typeof p.message === 'object'
          ? p.message
          : p) as Record<string, unknown>;
        const messageId = extractString(msgObj, ['message_id', 'messageId', 'id']) ?? evt.id;
        if (!this.messages.has(messageId)) {
          const text = extractString(msgObj, ['text', 'body', 'content', 'message']) ?? '';
          const bookingId = extractString(msgObj, ['booking_id', 'bookingId']);
          const room =
            extractString(msgObj, ['room', 'room_number']) ??
            this.getOccupiedRoomForBooking(bookingId);
          const guestName =
            extractString(msgObj, ['guest_name', 'guestName', 'from', 'sender']) ??
            (bookingId ? this.bookings.get(bookingId)?.guestName : undefined);

          const quickClassify = classifyMessageDeterministic(text);
          const isSafety = quickClassify.topics.includes('safety');
          const slaMins = isSafety ? SLA_MINUTES.MESSAGE_SAFETY : SLA_MINUTES.MESSAGE_NORMAL;

          this.messages.set(messageId, {
            messageId,
            bookingId,
            room,
            guestName,
            text,
            receivedAt: eventTime,
            slaDeadline: addHotelMinutes(eventTime, slaMins),
            topics: quickClassify.topics,
            escalate: quickClassify.escalate,
            escalationReasons: quickClassify.escalationReasons,
            classificationSource: 'deterministic',
            requiresRepair: quickClassify.requiresRepair,
            repairIssue: quickClassify.repairIssue,
            replied: false,
            needsOperatorReview: quickClassify.escalate,
            operatorAcknowledged: false,
            raw: msgObj,
          });

          if (quickClassify.requiresRepair && room) {
            this.ensureMaintenanceJob(
              room,
              quickClassify.repairIssue || 'Guest reported broken equipment',
              eventTime,
              isSafety,
              messageId
            );
          }

          summary = `Message received (${messageId}) from ${guestName ?? room ?? 'guest'}: ${quickClassify.topics.join(', ')}`;
          this.addLog(isSafety ? 'warn' : 'info', 'messages', summary);
        }
        break;
      }

      case 'notice': {
        const noticeId = extractString(p, ['notice_id', 'noticeId', 'id']) ?? evt.id;
        const text = extractString(p, ['text', 'body', 'message', 'content', 'notice']) ?? JSON.stringify(p);
        if (!this.notices.has(noticeId)) {
          await this.registerAndInterpretNotice(noticeId, text, eventTime, p);
          summary = `CRITICAL NOTICE received (${noticeId}): ${text.slice(0, 80)}`;
          this.addLog('warn', 'notice', summary);
        }
        break;
      }

      default: {
        // Also gracefully handle guest left/walked events if API uses a variant name
        if (evt.type.includes('left') || evt.type.includes('walk')) {
          const bookingId = extractString(p, ['booking_id', 'bookingId', 'id']);
          if (bookingId && this.bookings.has(bookingId)) {
            const b = this.bookings.get(bookingId)!;
            b.status = 'left';
            b.lastUpdatedAt = eventTime;
            b.lastUpdatedSource = 'event';
            summary = `Guest left unserved: ${b.guestName} (${bookingId})`;
            this.addLog('warn', 'allocation', summary);
          }
        } else {
          summary = `Received event: ${evt.type}`;
          this.addLog('info', 'engine', summary);
        }
        break;
      }
    }

    this.recentEvents.unshift({
      id: evt.id,
      cursor: evt.cursor,
      type: evt.type,
      hotelTime: eventTime,
      payload: p,
      processedAt: new Date().toISOString(),
      summary,
    });
    if (this.recentEvents.length > 150) {
      this.recentEvents.length = 150;
    }
  }

  // --- Autonomous Decision Sub-Engines ---

  private async ensureBookingCommentAnalyzed(booking: BookingState): Promise<void> {
    if (!booking.comment.trim()) return;
    if (this.analyzedCommentHashes.get(booking.bookingId) === booking.comment) return;
    const key = JSON.stringify([booking.comment, booking.requestedType, booking.partySize]);
    const pending = this.pendingCommentAnalysis.get(booking);
    if (pending?.key === key) return pending.done;
    const done = this.analyzeCurrentBookingComment(booking, key);
    this.pendingCommentAnalysis.set(booking, { key, done });
    try {
      await done;
    } finally {
      if (this.pendingCommentAnalysis.get(booking)?.done === done) this.pendingCommentAnalysis.delete(booking);
    }
  }

  private async analyzeCurrentBookingComment(booking: BookingState, key: string): Promise<void> {
    const det = parseBookingCommentDeterministic(booking.comment, booking.requestedType);
    const parsed = await this.gemini.analyzeBookingComment(booking.comment, {
      requestedType: booking.requestedType,
      partySize: booking.partySize,
      availableRooms: [...this.rooms.keys()],
    });
    if (this.bookings.get(booking.bookingId) !== booking ||
        key !== JSON.stringify([booking.comment, booking.requestedType, booking.partySize])) return;
    this.analyzedCommentHashes.set(booking.bookingId, booking.comment);
    // Never allow comment analysis to clear API-level step_free: true, deterministic floor bounds, or upgrade constraints
    const combined = mergeBookingRequirements(
      mergeBookingRequirements(booking.requirements, det),
      parsed
    );
    booking.requirements = {
      ...combined,
      stepFreeRequired:
        combined.stepFreeRequired ||
        booking.raw?.step_free === true ||
        booking.raw?.accessible === true,
      notes: combined.notes.length > 0 ? combined.notes : det.notes,
    };
    this.addLog(
      'decision',
      'comments',
      `Parsed comment for ${booking.guestName} (${booking.bookingId}) via ${parsed.source}: ${
        booking.requirements.notes.join('; ') || 'No special constraints'
      }`
    );
  }

  private prefetchBookingComment(): void {
    if (this.commentPrefetchInFlight || this.automationMode !== 'active') return;
    const booking = [...this.bookings.values()].find((candidate) =>
      candidate.status === 'confirmed' && candidate.comment.trim() &&
      this.analyzedCommentHashes.get(candidate.bookingId) !== candidate.comment
    );
    if (!booking) return;
    this.commentPrefetchInFlight = true;
    void this.ensureBookingCommentAnalyzed(booking)
      .catch(() => this.addLog('warn', 'comments', 'Background booking analysis failed. Rules remain active.'))
      .finally(() => { this.commentPrefetchInFlight = false; });
  }

  private getOccupiedRoomForBooking(bookingId?: string): string | undefined {
    if (!bookingId) return undefined;
    const matches = [...this.rooms.values()].filter((room) =>
      room.occupied && room.currentBookingId === bookingId);
    return matches.length === 1 ? matches[0].room : undefined;
  }

  private async processPendingMessages(safetyOnly = false): Promise<void> {
    // Link repair requests as soon as their booking has a room, even when reply delivery is uncertain.
    for (const repliedMsg of this.messages.values()) {
      if (repliedMsg.requiresRepair && !repliedMsg.room && repliedMsg.bookingId) {
        const assignedRoom = this.getOccupiedRoomForBooking(repliedMsg.bookingId);
        if (assignedRoom) {
          repliedMsg.room = assignedRoom;
          this.ensureMaintenanceJob(
            assignedRoom,
            repliedMsg.repairIssue || 'Guest reported broken room equipment',
            repliedMsg.receivedAt || this.hotelTime || '',
            repliedMsg.topics.includes('safety'),
            repliedMsg.messageId
          );
        }
      }
    }

    const pending = [...this.messages.values()]
      .filter((m) => !m.replied && (!safetyOnly || m.topics.includes('safety')))
      .sort((a, b) => {
        const aSafety = a.topics.includes('safety') ? 0 : 1;
        const bSafety = b.topics.includes('safety') ? 0 : 1;
        if (aSafety !== bSafety) return aSafety - bSafety;
        const remA = diffHotelMinutes(this.hotelTime, a.slaDeadline) ?? 999;
        const remB = diffHotelMinutes(this.hotelTime, b.slaDeadline) ?? 999;
        return remA - remB;
      });

    for (const msg of pending) {
      if (this.dayStatus === 'finished') break;
      const actionKey = `reply:${msg.messageId}`;
      if (this.executedActionKeys.has(actionKey) || this.isActionCoolingDown(actionKey)) continue;

      // Backfill room from latest booking state if omitted on message event
      if (!msg.room && msg.bookingId) {
        msg.room = this.getOccupiedRoomForBooking(msg.bookingId);
      }

      // Determine current repair state before drafting reply so we never lie/claim unconfirmed completion
      const room = msg.room ? this.rooms.get(msg.room) : undefined;
      const repairAlreadyDispatched = Boolean(room?.repairing);
      const repairQueued = Boolean(
        msg.room &&
          [...this.maintenanceJobs.values()].some(
            (j) => j.room === msg.room && j.status === 'queued'
          )
      );

      const analysis = await this.gemini.analyzeAndDraftMessageReply({
        text: msg.text,
        guestName: msg.guestName,
        room: msg.room,
        hotelTime: this.hotelTime,
        repairDispatched: repairAlreadyDispatched,
        repairQueued,
        preferDeterministic: safetyOnly && (diffHotelMinutes(this.hotelTime, msg.slaDeadline) ?? Infinity) <= 5,
        roomStatusSummary: room
          ? `occupied=${room.occupied}, clean=${room.clean}, cleaning=${room.cleaning}, repairing=${room.repairing}`
          : 'no assigned room yet',
      });
      if (msg.replied || this.executedActionKeys.has(actionKey)) continue;

      msg.topics = sanitizeTopics(analysis.topics);
      msg.escalate = analysis.escalate;
      msg.escalationReasons = analysis.escalationReasons;
      msg.classificationSource = analysis.source;
      msg.requiresRepair = analysis.requiresRepair;
      msg.repairIssue = analysis.repairIssue;
      msg.needsOperatorReview = analysis.escalate && !msg.operatorAcknowledged;

      // Adjust SLA deadline if AI newly identified a safety topic
      if (msg.topics.includes('safety') && msg.receivedAt) {
        msg.slaDeadline = addHotelMinutes(msg.receivedAt, SLA_MINUTES.MESSAGE_SAFETY);
      }

      // Queue maintenance immediately if broken equipment was detected
      if (msg.requiresRepair && msg.room) {
        this.ensureMaintenanceJob(
          msg.room,
          msg.repairIssue || 'Guest reported broken room equipment',
          msg.receivedAt || this.hotelTime || '',
          msg.topics.includes('safety'),
          msg.messageId
        );
      }

      // Execute reply strictly once
      this.executedActionKeys.add(actionKey);
      try {
        const res = await this.api.replyMessage({
          message_id: msg.messageId,
          text: analysis.replyText,
          topics: msg.topics,
          escalate: msg.escalate,
        });
        if (res.hotelTime) this.updateHotelTime(res.hotelTime);
        msg.replied = true;
        msg.replyText = res.replayedAcknowledgement ? undefined : analysis.replyText;
        msg.repliedAt = res.hotelTime ?? this.hotelTime ?? '';
        msg.replySource = analysis.source;
        const rem = diffHotelMinutes(msg.repliedAt, msg.slaDeadline);
        if (rem === null || rem >= 0) this.messagesWithinSla += 1;

        this.addLog(
          msg.escalate ? 'warn' : 'action',
          'messages',
          `${res.replayedAcknowledgement ? 'Restored reply acknowledgement for' : 'Replied to'} ${msg.guestName ?? msg.messageId} [${msg.topics.join(', ')}]${
            msg.escalate ? ' (ESCALATED)' : ''
          }`
        );
      } catch (err) {
        await this.handleMutationError(actionKey, err, `Reply to ${msg.messageId}`);
      }
    }
  }

  private async processMaintenanceQueue(): Promise<void> {
    if (this.dayStatus === 'finished') return;
    this.recomputeQueues();
    const activeCount = this.getActiveRepairCount();
    if (activeCount >= WORKER_CAPACITY.REPAIR) return;

    const queue = prioritizeMaintenanceQueue(
      [...this.maintenanceJobs.values()],
      this.hotelTime,
      this.getNoticeRepairRoomIds()
    );
    const nextJob = queue.find((job) => {
      if (job.status !== 'queued') return false;
      const room = this.rooms.get(job.room);
      const key = `repair:${job.id}`;
      return room && !room.repairing && !this.executedActionKeys.has(key) && !this.isActionCoolingDown(key);
    });
    if (!nextJob) return;

    const room = this.rooms.get(nextJob.room);
    if (!room || room.repairing) {
      return;
    }

    const actionKey = `repair:${nextJob.id}`;
    this.executedActionKeys.add(actionKey);
    try {
      const res = await this.api.repairRoom(nextJob.room, this.repairReportIdentity(nextJob));
      const t = res.hotelTime ?? this.hotelTime ?? '';
      if (t) this.updateHotelTime(t);
      nextJob.status = 'in_progress';
      nextJob.startedAt = t;
      nextJob.expectedFinish = addHotelMinutes(t, SLA_MINUTES.REPAIR_DURATION);
      room.repairing = true;
      room.repairStartedAt = t;
      room.repairExpectedFinish = nextJob.expectedFinish;

      const rem = diffHotelMinutes(t, nextJob.deadline);
      if (rem === null || rem >= 0) this.repairsWithin2h += 1;

      this.addLog(
        'action',
        'maintenance',
        `${res.replayedAcknowledgement ? 'Restored repair dispatch acknowledgement for' : 'Dispatched repair technician to'} room ${nextJob.room} (${nextJob.issue}). Expected finish ${nextJob.expectedFinish}.`
      );
    } catch (err) {
      await this.handleMutationError(actionKey, err, `Repair room ${nextJob.room}`);
    }
  }

  private async withAssignmentLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.assignmentMutex;
    this.assignmentMutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async processRoomAllocations(): Promise<void> {
    await this.withAssignmentLock(async () => {
      const initialWaiting = [...this.bookings.values()].filter(
        (b) => b.status === 'arrived' && !b.assignedRoom
      );
      if (initialWaiting.length === 0) return;

      // 1. Always interpret waiting guests' comments BEFORE computing room allocations
      for (const b of initialWaiting) {
        await this.ensureBookingCommentAnalyzed(b);
      }

      // 2. Fetch authoritative fresh GET /rooms immediately before allocating
      let verifiedRoomIds: Set<string>;
      try {
        verifiedRoomIds = await this.refreshRooms();
      } catch (err) {
        this.addLog(
          'warn',
          'allocation',
          `Skipped assignment pass because fresh GET /rooms failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        return;
      }

      // Assign guests sequentially, reconciling authoritative /rooms after EVERY successful assign
      const attemptedThisPass = new Set<string>();
      for (let step = 0; step < initialWaiting.length; step++) {
        const waiting = [...this.bookings.values()].filter(
          (b) =>
            b.status === 'arrived' &&
            !b.assignedRoom &&
            !this.pendingBookingLocks.has(b.bookingId) &&
            !attemptedThisPass.has(b.bookingId)
        );
        if (waiting.length === 0) break;

        const reservedRoomIds = getNoticeReservedRoomIds(this.notices.values());
        const unlockedRooms = [...this.rooms.values()].filter(
          (r) => verifiedRoomIds.has(r.room) && !this.pendingRoomLocks.has(r.room) && !reservedRoomIds.has(r.room)
        );
        const recommendations = computeOptimalAssignments(
          waiting,
          unlockedRooms,
          this.hotelTime,
          reservedRoomIds,
          [...this.bookings.values()]
        );
        if (recommendations.length === 0) break;

        const rec = recommendations[0];
        attemptedThisPass.add(rec.bookingId);

        const booking = this.bookings.get(rec.bookingId);
        const room = this.rooms.get(rec.room);
        if (!booking || !room) continue;
        if (booking.status !== 'arrived' || booking.assignedRoom) continue;
        if (reservedRoomIds.has(room.room)) continue;

        const check = evaluateRoomSuitability(booking, room);
        if (!check.suitable) {
          const isOccupiedAttempt = room.occupied || check.reasons.some((r) => /occupied/i.test(r));
          this.recordMonitorIncident({
            category: 'room_allocation',
            type: isOccupiedAttempt ? 'occupied_room_attempt' : 'unsuitable_room',
            severity: 'critical',
            reference: `${booking.guestName} (${booking.bookingId}) → Room ${room.room}`,
            apiAction: 'POST /assign (blocked)',
            apiOutcome: `Blocked before sending: ${check.reasons.join('; ')}`,
            message: isOccupiedAttempt
              ? `Blocked occupied-room assignment attempt: ${booking.bookingId} → room ${room.room} (${check.reasons.join('; ')}).`
              : `Blocked unsuitable room assignment: ${booking.bookingId} → room ${room.room} (${check.reasons.join('; ')}).`,
            rootCause: isOccupiedAttempt
              ? `Room ${room.room} was already occupied (occupied_by=${room.currentBookingId ?? 'unknown'}) when candidate selection ran.`
              : `Room ${room.room} failed suitability checks (${check.reasons.join(', ')}).`,
            recommendedFix:
              'Keep authoritative GET /rooms refresh before allocation and maintain pendingRoomLocks during concurrent assignments.',
          });
          this.addLog(
            'warn',
            'allocation',
            `Blocked invalid assignment ${booking.bookingId} -> ${room.room}: ${check.reasons.join(', ')}`
          );
          continue;
        }

        const actionKey = `assign:${booking.bookingId}:${room.room}`;
        if (this.executedActionKeys.has(actionKey) || this.isActionCoolingDown(actionKey)) {
          continue;
        }

        this.pendingRoomLocks.add(room.room);
        this.pendingBookingLocks.add(booking.bookingId);
        this.executedActionKeys.add(actionKey);
        try {
          const res = await this.api.assignRoom(booking.bookingId, room.room);
          const t = res.hotelTime ?? this.hotelTime ?? '';
          if (t) this.updateHotelTime(t);

          // Optimistically lock locally while immediately reconciling authoritative GET /rooms
          room.occupied = true;
          room.currentBookingId = booking.bookingId;
          room.currentGuestName = booking.guestName;

          let confirmedByRooms = false;
          try {
            verifiedRoomIds = await this.refreshRooms();
            const freshRoom = this.rooms.get(room.room);
            confirmedByRooms = verifiedRoomIds.has(room.room) && freshRoom?.currentBookingId === booking.bookingId;
            if (res.replayedAcknowledgement && verifiedRoomIds.has(room.room) && freshRoom &&
                !freshRoom.occupied && freshRoom.clean && !freshRoom.cleaning &&
                booking.status === 'arrived' && !booking.assignedRoom) {
              this.api.reopenUnappliedAssignment(booking.bookingId, room.room, undefined, res.hotelTime, this.hotelTime);
            }
            if (!confirmedByRooms && freshRoom) {
              this.recordMonitorIncident({
                category: 'room_allocation',
                type: 'unconfirmed_assign',
                severity: 'critical',
                reference: `${booking.guestName} (${booking.bookingId}) → Room ${room.room}`,
                apiAction: 'POST /assign',
                apiOutcome: `HTTP ${res.statusCode}, but GET /rooms shows occupied_by=${freshRoom.currentBookingId ?? 'null'}`,
                message: `Unconfirmed assignment: POST /assign returned HTTP ${res.statusCode} for ${booking.bookingId} → ${room.room}, but GET /rooms shows occupied_by=${freshRoom.currentBookingId ?? 'null'}.`,
                rootCause:
                  'Upstream API returned HTTP success without persisting the room assignment (or delayed propagation).',
                recommendedFix:
                  'Do not mark booking checked_in until GET /rooms confirms occupied_by; retry safely after cooldown.',
              });
              this.addLog(
                'error',
                'allocation',
                `POST /assign returned HTTP ${res.statusCode} for ${booking.bookingId} -> ${room.room}, but GET /rooms shows occupied_by=${
                  freshRoom.currentBookingId ?? 'null'
                }.`
              );
            }
          } catch {
            // Preserve the local exclusion and refresh before any further assignments.
            verifiedRoomIds.clear();
          }

          if (confirmedByRooms) {
            booking.assignedRoom = room.room;
            booking.status = 'checked_in';
            booking.assignmentRationale = rec.rationale;
            booking.lastUpdatedAt = t;
            booking.lastUpdatedSource = 'event';

            const rem = diffHotelMinutes(t, booking.waitDeadline);
            if (rem === null || rem >= 0) this.arrivalsWithin30m += 1;

            this.addLog(
              'action',
              'allocation',
              `Assigned ${booking.guestName} (${booking.bookingId}) to room ${room.room} — ${rec.rationale}`
            );
          } else {
            this.scheduleActionRetry(actionKey, 'Assign not confirmed in GET /rooms', 5000);
          }
        } catch (err) {
          await this.handleMutationError(
            actionKey,
            err,
            `Assign ${booking.bookingId} to ${room.room}`
          );
        } finally {
          this.pendingRoomLocks.delete(room.room);
          this.pendingBookingLocks.delete(booking.bookingId);
        }
      }
    });
  }

  private async processHousekeepingQueue(): Promise<void> {
    this.recomputeQueues();
    let activeCount = this.getActiveCleanerCount();
    if (activeCount >= WORKER_CAPACITY.CLEANERS) return;

    const sorted = prioritizeHousekeepingQueue(
      [...this.housekeepingJobs.values()],
      [...this.rooms.values()],
      [...this.bookings.values()],
      this.hotelTime,
      this.getNoticeCleanRoomsMap()
    );

    for (const job of sorted) {
      if (this.dayStatus === 'finished') break;
      if (activeCount >= WORKER_CAPACITY.CLEANERS) break;
      if (job.status !== 'queued') continue;

      const room = this.rooms.get(job.room);
      if (!room || room.occupied || room.clean || room.cleaning || this.pendingRoomLocks.has(job.room)) continue;

      const actionKey = `clean:${job.room}:${job.dirtySince}`;
      if (this.executedActionKeys.has(actionKey) || this.isActionCoolingDown(actionKey)) continue;

      this.executedActionKeys.add(actionKey);
      try {
        const res = await this.api.cleanRoom(job.room, job.dirtySince);
        const t = res.hotelTime ?? this.hotelTime ?? '';
        if (t) this.updateHotelTime(t);

        job.status = 'in_progress';
        job.startedAt = t;
        job.expectedFinish = addHotelMinutes(t, SLA_MINUTES.CLEANING_DURATION);
        room.cleaning = true;
        room.cleaningStartedAt = t;
        room.cleaningExpectedFinish = job.expectedFinish;
        activeCount += 1;

        this.addLog(
          'action',
          'housekeeping',
          `Dispatched cleaner to room ${job.room} (${job.priorityReason}). Expected finish ${job.expectedFinish}.`
        );
      } catch (err) {
        await this.handleMutationError(actionKey, err, `Clean room ${job.room}`);
      }
    }
  }

  // --- Notice Interpretation, Validation & Safe Auto-Execution ---

  private async registerAndInterpretNotice(
    noticeId: string,
    text: string,
    receivedAt: string,
    raw: Record<string, unknown>
  ): Promise<void> {
    const interpretation = await this.gemini.interpretNotice({
      noticeText: text,
      hotelTime: receivedAt || this.hotelTime,
      rooms: [...this.rooms.values()],
      bookings: [...this.bookings.values()],
    });
    const suppliedDeadline = extractString(raw, ['deadline', 'due_at', 'dueAt']);
    const deadline = suppliedDeadline && parseHotelTime(suppliedDeadline).minutesOfDay !== null
      ? suppliedDeadline
      : interpretation.deadline;

    const { obligations, relocationRequired, ambiguityAlert } = buildNoticeObligations({
      noticeId,
      text,
      deadline,
      affectedRooms: interpretation.affectedRooms,
      proposedActions: interpretation.proposedActions,
      rooms: [...this.rooms.values()],
      hotelTime: receivedAt || this.hotelTime,
    });

    const proposedActions: ProposedNoticeAction[] = interpretation.proposedActions.map(
      (rawAct, idx) =>
        this.validateProposedNoticeAction(rawAct, `${noticeId}-act-${idx}`, {
          fromObligation: obligations.some((o) => o.room === rawAct.payload.room),
        })
    );

    // Ensure every obligation requiring clean/repair has a corresponding actionable entry if missing
    for (const obl of obligations) {
      const rm = this.rooms.get(obl.room);
      if (
        obl.requiredConditions.includes('clean') &&
        rm &&
        !rm.clean &&
        !proposedActions.some((a) => a.type === 'clean' && a.payload.room === obl.room)
      ) {
        proposedActions.push(
          this.validateProposedNoticeAction(
            {
              type: 'clean',
              description: `Dispatch cleaner to room ${obl.room}`,
              reason: `Required by notice obligation before ${obl.deadline ?? 'deadline'}.`,
              riskLevel: 'low',
              payload: { room: obl.room },
            },
            `${noticeId}-obl-clean-${obl.room}`,
            { fromObligation: true }
          )
        );
      }
      if (
        obl.requiredConditions.includes('repaired') &&
        rm &&
        !rm.repairing &&
        !proposedActions.some((a) => a.type === 'repair' && a.payload.room === obl.room)
      ) {
        proposedActions.push(
          this.validateProposedNoticeAction(
            {
              type: 'repair',
              description: `Dispatch repair technician to room ${obl.room}`,
              reason: `Required by notice obligation before ${obl.deadline ?? 'deadline'}.`,
              riskLevel: 'low',
              payload: { room: obl.room },
            },
            `${noticeId}-obl-repair-${obl.room}`,
            { fromObligation: true }
          )
        );
      }
      if (rm && obl.requiredConditions.includes('repaired') && !rm.repairing) {
        this.ensureMaintenanceJob(
          obl.room,
          `Notice requirement: ${text.slice(0, 90)}`,
          receivedAt || this.hotelTime || '',
          true
        );
      }
    }

    const notice: NoticeState = {
      noticeId,
      text,
      receivedAt,
      deadline,
      summary: interpretation.summary,
      affectedRooms: [...new Set([...interpretation.affectedRooms, ...obligations.map((o) => o.room)])].sort(),
      affectedBookings: interpretation.affectedBookings,
      constraints: interpretation.constraints,
      requiredActionsSummary: interpretation.requiredActionsSummary,
      interpreterSource: interpretation.source,
      proposedActions,
      obligations,
      relocationRequired,
      ambiguityAlert,
      status: 'active',
      raw,
    };

    this.notices.set(noticeId, notice);

    if (ambiguityAlert) {
      this.recordMonitorIncident({
        category: 'unexpected_notice',
        type: 'notice_action_paused',
        severity: 'warning',
        reference: `Notice ${noticeId}`,
        apiAction: 'Interpret notice',
        apiOutcome: 'Ambiguous wording flagged',
        message: ambiguityAlert,
        rootCause: 'Notice did not unambiguously specify room targets or readiness requirements.',
        recommendedFix: 'Inspect the notice text and confirm manual room restrictions or dispatches.',
      });
    }

    for (const obl of obligations) {
      if (obl.status === 'infeasible' || obl.status === 'overdue') {
        this.recordMonitorIncident({
          category: 'unexpected_notice',
          type: 'notice_action_paused',
          severity: 'critical',
          reference: `Notice ${noticeId} · Room ${obl.room}`,
          apiAction: 'Feasibility check',
          apiOutcome: obl.feasibilityNote ?? 'Insufficient time/capacity',
          message: `Notice ${noticeId} room ${obl.room}: ${obl.feasibilityNote}`,
          rootCause: 'Remaining hotel time is shorter than required cleaning/repair duration under staff limits.',
          recommendedFix: 'Prioritize immediately or escalate manually before deadline.',
        });
      }
    }
  }

  private validateProposedNoticeAction(
    rawAct: {
      type: ProposedNoticeAction['type'];
      description: string;
      reason: string;
      riskLevel: 'low' | 'medium' | 'high';
      payload: ProposedNoticeAction['payload'];
    },
    id: string,
    opts?: { fromObligation?: boolean }
  ): ProposedNoticeAction {
    const notes: string[] = [];
    let verdict: ProposedNoticeAction['verdict'] = 'paused_risky';

    const room = rawAct.payload.room ? this.rooms.get(rawAct.payload.room) : undefined;
    const booking = rawAct.payload.booking_id
      ? this.bookings.get(rawAct.payload.booking_id)
      : undefined;

    switch (rawAct.type) {
      case 'restrict_room': {
        if (!room) {
          verdict = 'rejected_invalid';
          notes.push(`Room ${rawAct.payload.room ?? 'missing'} does not exist.`);
        } else if (room.occupied) {
          verdict = 'paused_risky';
          notes.push(`Room ${room.room} is currently occupied — verify relocation plan before restricting.`);
        } else {
          verdict = 'safe_auto';
          notes.push(`Safe local constraint: blocks future assignments to vacant room ${room.room}.`);
        }
        break;
      }

      case 'unrestrict_room': {
        if (!room) {
          verdict = 'rejected_invalid';
          notes.push(`Room ${rawAct.payload.room ?? 'missing'} does not exist.`);
        } else {
          verdict = 'safe_auto';
          notes.push(`Safe local update: restores room ${room.room} to assignment pool.`);
        }
        break;
      }

      case 'clean': {
        if (!room) {
          verdict = 'rejected_invalid';
          notes.push('Invalid room ID.');
        } else if (room.occupied) {
          verdict = 'rejected_invalid';
          notes.push(`Cannot clean occupied room ${room.room}.`);
        } else if (room.cleaning) {
          verdict = 'rejected_invalid';
          notes.push(`Room ${room.room} is already being cleaned.`);
        } else if (room.clean) {
          verdict = 'rejected_invalid';
          notes.push(`Room ${room.room} is already clean.`);
        } else if (this.getActiveCleanerCount() >= WORKER_CAPACITY.CLEANERS) {
          verdict = 'paused_risky';
          notes.push('All 2 cleaners are busy — queued for next available cleaner slot.');
        } else {
          verdict = rawAct.riskLevel === 'high' && !opts?.fromObligation ? 'paused_risky' : 'safe_auto';
          notes.push('Validated against housekeeping availability and occupancy rules.');
        }
        break;
      }

      case 'repair': {
        if (!room) {
          verdict = 'rejected_invalid';
          notes.push('Invalid room ID.');
        } else if (room.repairing) {
          verdict = 'rejected_invalid';
          notes.push(`Room ${room.room} is already undergoing repair.`);
        } else if (this.getActiveRepairCount() >= WORKER_CAPACITY.REPAIR) {
          verdict = 'paused_risky';
          notes.push('Repair technician is currently occupied — execute when free.');
        } else {
          verdict = rawAct.riskLevel === 'low' || opts?.fromObligation ? 'safe_auto' : 'paused_risky';
          notes.push(
            verdict === 'safe_auto'
              ? 'Validated repair dispatch for active notice obligation.'
              : 'Validated repair dispatch; medium/high risk paused for operator confirmation.'
          );
        }
        break;
      }

      case 'assign': {
        if (!booking || !room) {
          verdict = 'rejected_invalid';
          notes.push('Both valid booking_id and room are required.');
        } else {
          const check = evaluateRoomSuitability(booking, room);
          if (!check.suitable) {
            verdict = 'rejected_invalid';
            notes.push(...check.reasons);
          } else if (booking.status === 'checked_in' && booking.assignedRoom !== room.room) {
            verdict = 'paused_risky';
            notes.push('Relocating a checked-in guest requires operator approval.');
          } else {
            verdict = rawAct.riskLevel === 'low' ? 'safe_auto' : 'paused_risky';
            notes.push('Room suitability and availability validated.');
          }
        }
        break;
      }

      case 'reply': {
        verdict = 'paused_risky';
        notes.push('Notice-triggered guest replies are paused for operator wording check.');
        break;
      }

      case 'manual_review':
      default: {
        verdict = 'paused_risky';
        notes.push('Requires operator decision and manual API action if needed.');
        break;
      }
    }

    return {
      id,
      type: rawAct.type,
      description: rawAct.description,
      reason: rawAct.reason,
      riskLevel: rawAct.riskLevel,
      verdict,
      validationNotes: notes,
      payload: rawAct.payload,
      status: 'pending',
    };
  }

  private getNoticeCleanRoomsMap(): Map<string, string | undefined> {
    const map = new Map<string, string | undefined>();
    for (const notice of this.notices.values()) {
      if (notice.status === 'resolved') continue;
      for (const obl of notice.obligations ?? []) {
        if (obl.requiredConditions.includes('clean') && obl.unmetConditions.includes('clean')) {
          map.set(obl.room, obl.deadline ?? notice.deadline);
        }
      }
    }
    return map;
  }

  private getNoticeRepairRoomIds(): Set<string> {
    const set = new Set<string>();
    for (const notice of this.notices.values()) {
      if (notice.status === 'resolved') continue;
      for (const obl of notice.obligations ?? []) {
        if (obl.requiredConditions.includes('repaired') && obl.unmetConditions.includes('repaired')) {
          set.add(obl.room);
        }
      }
    }
    return set;
  }

  private refreshAllNoticeObligations(): void {
    const allRooms = [...this.rooms.values()];
    for (const notice of this.notices.values()) {
      if (notice.obligations && notice.obligations.length > 0) {
        notice.obligations = evaluateObligationsAgainstState({
          obligations: notice.obligations,
          rooms: allRooms,
          hotelTime: this.hotelTime,
          deadline: notice.deadline,
        });
      }
      this.updateNoticeStatus(notice);
    }
  }

  private async processPendingNotices(): Promise<void> {
    const reservedByNotices = getNoticeReservedRoomIds(this.notices.values());

    // Process notices ordered by earliest deadline first
    const orderedNotices = [...this.notices.values()].sort((a, b) => {
      const remA = a.deadline ? diffHotelMinutes(this.hotelTime, a.deadline) ?? 9999 : 9999;
      const remB = b.deadline ? diffHotelMinutes(this.hotelTime, b.deadline) ?? 9999 : 9999;
      return remA - remB;
    });

    for (const notice of orderedNotices) {
      // 1. Re-evaluate structured obligations against live room state
      if (notice.obligations && notice.obligations.length > 0) {
        notice.obligations = evaluateObligationsAgainstState({
          obligations: notice.obligations,
          rooms: [...this.rooms.values()],
          hotelTime: this.hotelTime,
          deadline: notice.deadline,
        });
      }

      // 2. If notice explicitly requires occupied rooms to be empty/vacated before a deadline,
      // attempt a strictly validated relocation to a clean vacant non-reserved suitable room
      if (notice.relocationRequired && notice.obligations && this.automationMode === 'active') {
        for (const obl of notice.obligations) {
          if (!obl.unmetConditions.includes('vacant')) continue;
          const room = this.rooms.get(obl.room);
          if (!room || !room.occupied || !room.currentBookingId) continue;
          const guestBooking = this.bookings.get(room.currentBookingId);
          if (!guestBooking) continue;

          // Ensure guest comment constraints are analyzed before moving them!
          await this.ensureBookingCommentAnalyzed(guestBooking);

          const relocateKey = `notice-relocate:${notice.noticeId}:${guestBooking.bookingId}:${obl.room}`;
          if (this.executedActionKeys.has(relocateKey) || this.isActionCoolingDown(relocateKey)) {
            continue;
          }

          const candidates = [...this.rooms.values()]
            .filter(
              (cand) =>
                cand.room !== obl.room &&
                !reservedByNotices.has(cand.room) &&
                !this.pendingRoomLocks.has(cand.room) &&
                evaluateRoomSuitability(guestBooking, cand).suitable
            )
            .sort((a, b) => {
              const sa = evaluateRoomSuitability(guestBooking, a).preferenceScore;
              const sb = evaluateRoomSuitability(guestBooking, b).preferenceScore;
              return sb - sa;
            });

          if (candidates.length > 0) {
            const target = candidates[0];
            this.executedActionKeys.add(relocateKey);
            const res = await this.manualAssign(guestBooking.bookingId, target.room);
            if (res.ok) {
              this.addLog(
                'action',
                'notice',
                `Relocated ${guestBooking.guestName} (${guestBooking.bookingId}) from ${obl.room} -> ${target.room} for notice ${notice.noticeId}.`
              );
              // Immediately mark former room dirty so cleaners can prep it for the notice deadline!
              const vacatedRoom = this.rooms.get(obl.room);
              if (vacatedRoom && !vacatedRoom.occupied && !vacatedRoom.clean) {
                this.ensureHousekeepingJob(obl.room, this.hotelTime ?? '');
              }
            } else {
              this.scheduleActionRetry(relocateKey, res.message, 5000);
            }
          } else {
            this.recordMonitorIncident({
              category: 'unexpected_notice',
              type: 'notice_action_paused',
              severity: 'critical',
              reference: `Notice ${notice.noticeId} · Room ${obl.room}`,
              apiAction: 'Relocation search',
              apiOutcome: 'No clean suitable replacement room available',
              message: `Cannot relocate ${guestBooking.guestName} (${guestBooking.bookingId}) from room ${obl.room}: no clean, vacant, non-reserved suitable replacement room exists.`,
              rootCause: 'All alternative rooms are occupied, dirty, restricted, or violate guest constraints.',
              recommendedFix: 'Wait for checkout/cleaning completion or intervene manually.',
            });
          }
        }
      }

      // 3. Re-validate and execute safe notice actions (including previously paused/occupied ones)
      for (const act of notice.proposedActions) {
        if (act.status !== 'pending') continue;

        const isObligationAct = Boolean(
          act.payload.room && notice.obligations?.some((o) => o.room === act.payload.room)
        );
        if (
          act.type === 'restrict_room' ||
          act.type === 'clean' ||
          act.type === 'repair'
        ) {
          const revalidated = this.validateProposedNoticeAction(
            {
              type: act.type,
              description: act.description,
              reason: act.reason,
              riskLevel: act.riskLevel,
              payload: act.payload,
            },
            act.id,
            { fromObligation: isObligationAct }
          );
          act.verdict = revalidated.verdict;
          act.validationNotes = revalidated.validationNotes;
        }

        // Confirmed user choice: auto-execute validated safe actions, pause risky ones!
        if (act.verdict === 'safe_auto') {
          await this.executeNoticeAction(notice.noticeId, act.id, true);
        }
      }

      // 4. Direct obligation dispatch for rooms needing repair or cleaning whose actions weren't yet satisfied
      if (this.automationMode === 'active' && notice.obligations) {
        for (const obl of notice.obligations) {
          const room = this.rooms.get(obl.room);
          if (!room) continue;

          // Auto-restrict once vacant
          if (obl.requiredConditions.includes('restricted') && !room.occupied && !room.noticeRestricted) {
            room.noticeRestricted = true;
            room.noticeRestrictionReason = `Reserved for notice ${notice.noticeId}`;
            this.addLog('action', 'notice', `Reserved vacant room ${obl.room} for notice ${notice.noticeId}.`);
          }

          // Preempt single repair tech for notice repairs
          if (
            obl.requiredConditions.includes('repaired') &&
            obl.unmetConditions.includes('repaired') &&
            !room.repairing &&
            this.getActiveRepairCount() < WORKER_CAPACITY.REPAIR
          ) {
            const rk = `notice-repair:${notice.noticeId}:${obl.room}`;
            if (!this.executedActionKeys.has(rk) && !this.isActionCoolingDown(rk)) {
              this.executedActionKeys.add(rk);
              const res = await this.manualRepair(obl.room, `Notice ${notice.noticeId} requirement`);
              if (!res.ok) this.scheduleActionRetry(rk, res.message, 10000);
            }
          }

          // Preempt 2 cleaners for notice cleaning (ONLY once room is vacant!)
          if (
            obl.requiredConditions.includes('clean') &&
            obl.unmetConditions.includes('clean') &&
            !room.occupied &&
            !room.clean &&
            !room.cleaning &&
            !this.pendingRoomLocks.has(obl.room) &&
            this.getActiveCleanerCount() < WORKER_CAPACITY.CLEANERS
          ) {
            const ck = `notice-clean:${notice.noticeId}:${obl.room}`;
            if (!this.executedActionKeys.has(ck) && !this.isActionCoolingDown(ck)) {
              this.executedActionKeys.add(ck);
              const res = await this.manualClean(obl.room);
              if (!res.ok) this.scheduleActionRetry(ck, res.message, 10000);
            }
          }
        }
      }

      // 5. Final authoritative verification pass for this notice
      if (notice.obligations && notice.obligations.length > 0) {
        notice.obligations = evaluateObligationsAgainstState({
          obligations: notice.obligations,
          rooms: [...this.rooms.values()],
          hotelTime: this.hotelTime,
          deadline: notice.deadline,
        });
      }
      this.updateNoticeStatus(notice);
    }
  }

  public async executeNoticeAction(
    noticeId: string,
    actionId: string,
    isAutomatic = false
  ): Promise<{ ok: boolean; message: string }> {
    const notice = this.notices.get(noticeId);
    if (!notice) return { ok: false, message: 'Notice not found.' };
    const act = notice.proposedActions.find((a) => a.id === actionId);
    if (!act) return { ok: false, message: 'Proposed action not found.' };
    if (act.status === 'executed') {
      return { ok: false, message: 'This action has already been executed.' };
    }
    if (
      this.dayStatus === 'finished' &&
      (act.type === 'clean' || act.type === 'repair' || act.type === 'assign' || act.type === 'reply')
    ) {
      return { ok: false, message: 'Hotel day has finished; operational writes are disabled.' };
    }

    try {
      if (act.type === 'restrict_room' && act.payload.room) {
        const room = this.rooms.get(act.payload.room);
        if (!room) throw new Error(`Room ${act.payload.room} not found.`);
        room.noticeRestricted = true;
        room.noticeRestrictionReason =
          act.payload.restriction_reason || `Restricted by notice ${noticeId}`;
        act.status = 'executed';
        act.executedAt = this.hotelTime ?? new Date().toISOString();
        act.resultMessage = `Room ${room.room} restricted from new assignments.`;
      } else if (act.type === 'unrestrict_room' && act.payload.room) {
        const room = this.rooms.get(act.payload.room);
        if (!room) throw new Error(`Room ${act.payload.room} not found.`);
        room.noticeRestricted = false;
        room.noticeRestrictionReason = undefined;
        act.status = 'executed';
        act.executedAt = this.hotelTime ?? new Date().toISOString();
        act.resultMessage = `Restriction cleared on room ${room.room}.`;
      } else if (act.type === 'clean' && act.payload.room) {
        const res = await this.manualClean(act.payload.room);
        if (!res.ok) throw new Error(res.message);
        act.status = 'executed';
        act.executedAt = this.hotelTime ?? new Date().toISOString();
        act.resultMessage = res.message;
      } else if (act.type === 'repair' && act.payload.room) {
        const res = await this.manualRepair(act.payload.room, act.description);
        if (!res.ok) throw new Error(res.message);
        act.status = 'executed';
        act.executedAt = this.hotelTime ?? new Date().toISOString();
        act.resultMessage = res.message;
      } else if (act.type === 'assign' && act.payload.booking_id && act.payload.room) {
        const res = await this.manualAssign(act.payload.booking_id, act.payload.room);
        if (!res.ok) throw new Error(res.message);
        act.status = 'executed';
        act.executedAt = this.hotelTime ?? new Date().toISOString();
        act.resultMessage = res.message;
      } else if (
        act.type === 'reply' &&
        act.payload.message_id &&
        act.payload.text
      ) {
        const res = await this.manualReply({
          message_id: act.payload.message_id,
          text: act.payload.text,
          topics: act.payload.topics ?? ['question'],
          escalate: Boolean(act.payload.escalate),
        });
        if (!res.ok) throw new Error(res.message);
        act.status = 'executed';
        act.executedAt = this.hotelTime ?? new Date().toISOString();
        act.resultMessage = res.message;
      } else {
        act.status = 'executed';
        act.executedAt = this.hotelTime ?? new Date().toISOString();
        act.resultMessage = 'Marked reviewed by operator.';
      }

      this.noticeActionsExecuted += 1;
      this.addLog(
        'action',
        'notice',
        `${isAutomatic ? 'Auto-executed' : 'Operator executed'} notice action: ${act.description}`
      );
      this.updateNoticeStatus(notice);
      this.emitSnapshot();
      return { ok: true, message: act.resultMessage ?? 'Executed.' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTransientCapacity =
        (act.type === 'clean' || act.type === 'repair') &&
        /currently busy|no cleaner|cleaner is busy|no technician|technician is busy|busy until|not free|free until|409/i.test(
          msg
        );
      if (isTransientCapacity) {
        act.status = 'pending';
        act.verdict = 'paused_risky';
        act.resultMessage = `Deferred until staff available: ${msg}`;
        this.addLog('warn', 'notice', `Notice action deferred (${act.description}): ${msg}`);
      } else {
        act.status = 'failed';
        act.resultMessage = msg;
        this.addLog('error', 'notice', `Notice action failed (${act.description}): ${msg}`);
      }
      this.updateNoticeStatus(notice);
      this.emitSnapshot();
      return { ok: false, message: msg };
    }
  }

  public dismissNoticeAction(noticeId: string, actionId: string): { ok: boolean; message: string } {
    const notice = this.notices.get(noticeId);
    if (!notice) return { ok: false, message: 'Notice not found.' };
    const act = notice.proposedActions.find((a) => a.id === actionId);
    if (!act) return { ok: false, message: 'Action not found.' };
    act.status = 'dismissed';
    act.resultMessage = 'Dismissed by operator.';
    this.updateNoticeStatus(notice);
    this.addLog('info', 'notice', `Dismissed proposed notice action: ${act.description}`);
    this.emitSnapshot();
    return { ok: true, message: 'Action dismissed.' };
  }

  private updateNoticeStatus(notice: NoticeState): void {
    const pending = notice.proposedActions.filter((a) => a.status === 'pending').length;
    const failed = notice.proposedActions.filter((a) => a.status === 'failed').length;
    const executed = notice.proposedActions.filter((a) => a.status === 'executed').length;

    const obligations = notice.obligations ?? [];
    const unmetObligations = obligations.filter((o) => o.unmetConditions.length > 0);
    const overdueObligations = obligations.filter((o) => o.status === 'overdue');
    const satisfiedObligations = obligations.filter((o) => o.status === 'satisfied');

    const allActionsClear = pending === 0 && failed === 0;
    const allObligationsSatisfied = unmetObligations.length === 0 && !notice.ambiguityAlert;

    if (overdueObligations.length > 0) {
      notice.status = 'expired';
      return;
    }

    if (allActionsClear && allObligationsSatisfied) {
      notice.status = 'resolved';
    } else if (executed > 0 || satisfiedObligations.length > 0) {
      notice.status = 'partially_resolved';
    } else {
      notice.status = 'active';
    }
  }

  // --- Validated Manual API Actions (same centralized API client) ---

  public async manualAssign(
    bookingId: string,
    roomId: string,
    _options?: { forceRelocate?: boolean }
  ): Promise<{ ok: boolean; message: string }> {
    if (this.dayStatus === 'finished') {
      return { ok: false, message: 'Hotel day has finished; room assignment is disabled.' };
    }
    return this.withAssignmentLock(async () => {
      if (this.pendingRoomLocks.has(roomId) || this.pendingBookingLocks.has(bookingId)) {
        return {
          ok: false,
          message: `Room ${roomId} or booking ${bookingId} has an assignment in progress.`,
        };
      }

      const booking = this.bookings.get(bookingId);
      if (!booking) return { ok: false, message: `Booking ${bookingId} was not found in current inventory.` };
      await this.ensureBookingCommentAnalyzed(booking);

      // Do not dispatch against a stale room snapshot.
      if (this.api.isConfigured()) {
        try {
          const verified = await this.refreshRooms();
          if (!verified.has(roomId)) return { ok: false, message: `Room ${roomId} was not returned by GET /rooms.` };
        } catch {
          return { ok: false, message: 'Unable to verify live room availability.' };
        }
      }

      const room = this.rooms.get(roomId);
      if (!room) {
        return { ok: false, message: `Room ${roomId} was not found in current inventory.` };
      }
      if (getNoticeReservedRoomIds(this.notices.values()).has(roomId)) {
        return { ok: false, message: `Room ${roomId} is reserved for an active notice.` };
      }
      const check = evaluateRoomSuitability(booking, room, {
        ignoreOccupied: false,
      });
      if (!check.suitable) {
        const isOccupiedAttempt = room.occupied || check.reasons.some((r) => /occupied/i.test(r));
        this.recordMonitorIncident({
          category: 'room_allocation',
          type: isOccupiedAttempt ? 'occupied_room_attempt' : 'unsuitable_room',
          severity: isOccupiedAttempt ? 'critical' : 'warning',
          reference: `${booking.guestName} (${booking.bookingId}) → Room ${room.room}`,
          apiAction: 'Manual POST /assign (blocked)',
          apiOutcome: `Blocked: ${check.reasons.join('; ')}`,
          message: isOccupiedAttempt
            ? `Blocked manual occupied-room assignment: ${booking.bookingId} → room ${room.room}.`
            : `Blocked manual unsuitable assignment: ${booking.bookingId} → room ${room.room} (${check.reasons.join('; ')}).`,
          rootCause: check.reasons.join('; '),
          recommendedFix: 'Select a vacant, clean, suitable room matching all guest constraints.',
        });
        return {
          ok: false,
          message: `Validation blocked assignment: ${check.reasons.join('; ')}`,
        };
      }

      this.pendingRoomLocks.add(roomId);
      this.pendingBookingLocks.add(bookingId);
      const previousRoomId = booking.assignedRoom;
      const wasCheckedIn = booking.status === 'checked_in';
      try {
        const res = await this.api.assignRoom(bookingId, roomId, previousRoomId);
        const t = res.hotelTime ?? this.hotelTime ?? '';
        if (t) this.updateHotelTime(t);

        room.occupied = true;
        room.currentBookingId = bookingId;
        room.currentGuestName = booking?.guestName ?? `Guest ${bookingId}`;

        let confirmedByRooms = false;
        try {
          const verified = await this.refreshRooms();
          const freshRoom = this.rooms.get(roomId);
          const formerRoomVacated = !previousRoomId || previousRoomId === roomId ||
            (verified.has(previousRoomId) && this.rooms.get(previousRoomId)?.currentBookingId !== bookingId);
          confirmedByRooms = verified.has(roomId) &&
            freshRoom?.currentBookingId === bookingId && formerRoomVacated;
          const stillAtSource = previousRoomId && verified.has(previousRoomId) &&
            this.rooms.get(previousRoomId)?.currentBookingId === bookingId;
          if (res.replayedAcknowledgement && verified.has(roomId) && freshRoom &&
              !freshRoom.occupied && freshRoom.clean && !freshRoom.cleaning &&
              (stillAtSource || (booking.status === 'arrived' && !booking.assignedRoom))) {
            this.api.reopenUnappliedAssignment(bookingId, roomId, previousRoomId, res.hotelTime, this.hotelTime);
          }
          if (!confirmedByRooms && freshRoom) {
            this.recordMonitorIncident({
              category: 'room_allocation',
              type: 'unconfirmed_assign',
              severity: 'critical',
              reference: `${booking?.guestName ?? bookingId} (${bookingId}) → Room ${roomId}`,
              apiAction: 'Manual POST /assign',
              apiOutcome: `HTTP ${res.statusCode}, but GET /rooms shows occupied_by=${freshRoom.currentBookingId ?? 'null'}`,
              message: `Unconfirmed manual assignment: POST /assign returned HTTP ${res.statusCode} for ${bookingId} → ${roomId}, but GET /rooms shows occupied_by=${freshRoom.currentBookingId ?? 'null'}.`,
              rootCause: 'Upstream API returned HTTP success without reflecting occupancy in GET /rooms.',
              recommendedFix: 'Verify room state before assuming check-in completed.',
            });
          }
        } catch {
          // Reconcile the request on the next authoritative room refresh.
        }

        if (!confirmedByRooms) {
          this.emitSnapshot();
          return {
            ok: false,
            message: `Assignment of ${bookingId} to room ${roomId} was not confirmed in GET /rooms.`,
          };
        }

        booking.assignedRoom = roomId;
        booking.status = 'checked_in';
        booking.assignmentRationale = 'Manual operator assignment';
        booking.lastUpdatedAt = t;
        booking.lastUpdatedSource = 'event';
        if (!wasCheckedIn) {
          const rem = diffHotelMinutes(t, booking.waitDeadline);
          if (rem === null || rem >= 0) this.arrivalsWithin30m += 1;
        }
        this.addLog('action', 'manual', `Manual assign: ${bookingId} -> room ${roomId}`);
        this.emitSnapshot();
        return { ok: true, message: `Assigned booking ${bookingId} to room ${roomId}.` };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof HotelApiError && err.statusCode === 410) {
          await this.handleMutationError(`assign:${bookingId}:${roomId}`, err, `Assign ${bookingId} to ${roomId}`);
        }
        this.addLog('error', 'manual', `Manual assign failed: ${msg}`);
        this.emitSnapshot();
        return { ok: false, message: msg };
      } finally {
        this.pendingRoomLocks.delete(roomId);
        this.pendingBookingLocks.delete(bookingId);
      }
    });
  }

  public async manualClean(roomId: string): Promise<{ ok: boolean; message: string }> {
    return this.withAssignmentLock(() => this.dispatchManualClean(roomId));
  }

  private async dispatchManualClean(roomId: string): Promise<{ ok: boolean; message: string }> {
    if (this.dayStatus === 'finished') {
      return { ok: false, message: 'Hotel day has finished; cleaning dispatch is disabled.' };
    }
    const room = this.rooms.get(roomId);
    if (!room) {
      return { ok: false, message: `Room ${roomId} not found.` };
    }
    if (this.pendingRoomLocks.has(roomId)) {
      return { ok: false, message: `Room ${roomId} has an assignment in progress.` };
    }
    if (room.occupied) {
      return { ok: false, message: `Cannot clean occupied room ${roomId}.` };
    }
    if (room.cleaning) {
      return { ok: false, message: `Room ${roomId} is already being cleaned.` };
    }
    if (room.clean) {
      return { ok: false, message: `Room ${roomId} is already clean.` };
    }
    if (this.getActiveCleanerCount() >= WORKER_CAPACITY.CLEANERS) {
      return {
        ok: false,
        message: `All ${WORKER_CAPACITY.CLEANERS} cleaners are currently busy.`,
      };
    }

    const job = this.ensureHousekeepingJob(roomId, room.dirtySince ?? this.hotelTime ?? '');
    const actionKey = `clean:${roomId}:${job.dirtySince}`;
    if (this.executedActionKeys.has(actionKey) || this.isActionCoolingDown(actionKey)) {
      return { ok: false, message: 'Cleaning dispatch is pending, deferred or awaiting verification.' };
    }
    this.executedActionKeys.add(actionKey);
    try {
      const res = await this.api.cleanRoom(roomId, job.dirtySince);
      const t = res.hotelTime ?? this.hotelTime ?? '';
      if (t) this.updateHotelTime(t);
      room.cleaning = true;
      room.cleaningStartedAt = t;
      room.cleaningExpectedFinish = addHotelMinutes(t, SLA_MINUTES.CLEANING_DURATION);
      job.status = 'in_progress';
      job.startedAt = t;
      job.expectedFinish = room.cleaningExpectedFinish;
      this.addLog('action', 'manual', `Manual clean dispatched for room ${roomId}.`);
      this.emitSnapshot();
      return { ok: true, message: `Cleaner dispatched to room ${roomId}.` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.handleMutationError(actionKey, err, `Clean room ${roomId}`);
      this.addLog('error', 'manual', `Manual clean failed: ${msg}`);
      this.emitSnapshot();
      return { ok: false, message: msg };
    }
  }

  public async manualRepair(
    roomId: string,
    issue = 'Manual maintenance dispatch'
  ): Promise<{ ok: boolean; message: string }> {
    return this.withAssignmentLock(() => this.dispatchManualRepair(roomId, issue));
  }

  private async dispatchManualRepair(roomId: string, issue: string): Promise<{ ok: boolean; message: string }> {
    if (this.dayStatus === 'finished') {
      return { ok: false, message: 'Hotel day has finished; repair dispatch is disabled.' };
    }
    const room = this.rooms.get(roomId);
    if (!room) {
      return { ok: false, message: `Room ${roomId} not found.` };
    }
    if (room.repairing) {
      return { ok: false, message: `Room ${roomId} is already undergoing repair.` };
    }
    if (this.getActiveRepairCount() >= WORKER_CAPACITY.REPAIR) {
      return {
        ok: false,
        message: 'The repair technician is currently busy on another room.',
      };
    }

    const job = this.ensureMaintenanceJob(roomId, issue, this.hotelTime ?? '', false);
    const actionKey = `repair:${job.id}`;
    if (this.executedActionKeys.has(actionKey) || this.isActionCoolingDown(actionKey)) {
      return { ok: false, message: 'Repair dispatch is pending, deferred or awaiting verification.' };
    }
    this.executedActionKeys.add(actionKey);
    try {
      const res = await this.api.repairRoom(roomId, this.repairReportIdentity(job));
      const t = res.hotelTime ?? this.hotelTime ?? '';
      if (t) this.updateHotelTime(t);
      room.repairing = true;
      room.repairIssue = issue;
      room.repairStartedAt = t;
      room.repairExpectedFinish = addHotelMinutes(t, SLA_MINUTES.REPAIR_DURATION);
      job.status = 'in_progress';
      job.startedAt = t;
      job.expectedFinish = room.repairExpectedFinish;
      const rem = diffHotelMinutes(t, job.deadline);
      if (rem === null || rem >= 0) this.repairsWithin2h += 1;
      this.addLog('action', 'manual', `Manual repair dispatched for room ${roomId}.`);
      this.emitSnapshot();
      return { ok: true, message: `Repair technician dispatched to room ${roomId}.` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.handleMutationError(actionKey, err, `Repair room ${roomId}`);
      this.addLog('error', 'manual', `Manual repair failed: ${msg}`);
      this.emitSnapshot();
      return { ok: false, message: msg };
    }
  }

  public async manualReply(payload: {
    message_id: string;
    text: string;
    topics: MessageTopic[];
    escalate: boolean;
  }): Promise<{ ok: boolean; message: string }> {
    if (this.dayStatus === 'finished') {
      return { ok: false, message: 'Hotel day has finished; guest replies are disabled.' };
    }
    const existing = this.messages.get(payload.message_id);
    const actionKey = `reply:${payload.message_id}`;
    if (existing?.replied || this.executedActionKeys.has(actionKey) || this.isActionCoolingDown(actionKey)) {
      return { ok: false, message: 'A reply was sent, is in progress, or is awaiting reconciliation.' };
    }
    const topics = sanitizeTopics([...(existing?.topics ?? []), ...payload.topics]);
    const mustEscalate = topics.includes('refund') || topics.includes('safety');
    const safeText = sanitizeReplyText(payload.text, {
      isRefundRequest: topics.includes('refund'),
      isSafety: topics.includes('safety'),
      repairDispatched: Boolean(
        existing?.room && this.rooms.get(existing.room)?.repairing
      ),
    });

    this.executedActionKeys.add(actionKey);
    try {
      const res = await this.api.replyMessage({
        message_id: payload.message_id,
        text: safeText,
        topics,
        escalate: mustEscalate,
      });
      const t = res.hotelTime ?? this.hotelTime ?? '';
      if (t) this.updateHotelTime(t);
      if (existing) {
        existing.replied = true;
        existing.replyText = res.replayedAcknowledgement ? undefined : safeText;
        existing.topics = topics;
        existing.escalate = mustEscalate;
        existing.repliedAt = t;
        existing.replySource = 'manual';
        const rem = diffHotelMinutes(t, existing.slaDeadline);
        if (rem === null || rem >= 0) this.messagesWithinSla += 1;
      }
      this.addLog(
        'action',
        'manual',
        `Manual reply sent for message ${payload.message_id} [${topics.join(', ')}].`
      );
      this.emitSnapshot();
      return { ok: true, message: `Reply sent for ${payload.message_id}.` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.handleMutationError(actionKey, err, `Reply to ${payload.message_id}`);
      this.addLog('error', 'manual', `Manual reply failed: ${msg}`);
      this.emitSnapshot();
      return { ok: false, message: msg };
    }
  }

  public acknowledgeEscalation(messageId: string): { ok: boolean; message: string } {
    const msg = this.messages.get(messageId);
    if (!msg) return { ok: false, message: 'Message not found.' };
    msg.operatorAcknowledged = true;
    msg.needsOperatorReview = false;
    this.addLog('info', 'manual', `Escalation acknowledged for message ${messageId}.`);
    this.emitSnapshot();
    return { ok: true, message: 'Escalation acknowledged.' };
  }

  public toggleRoomRestriction(
    roomId: string,
    restricted: boolean,
    reason?: string
  ): { ok: boolean; message: string } {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, message: `Room ${roomId} not found.` };
    room.noticeRestricted = restricted;
    room.noticeRestrictionReason = restricted
      ? reason || 'Manually restricted by operator'
      : undefined;
    this.addLog(
      'info',
      'manual',
      restricted
        ? `Room ${roomId} restricted: ${room.noticeRestrictionReason}`
        : `Room ${roomId} restriction lifted.`
    );
    this.emitSnapshot();
    return { ok: true, message: `Room ${roomId} updated.` };
  }

  // --- Helpers & Reconcilers ---

  private isActionCoolingDown(actionKey: string): boolean {
    const entry = this.actionCooldownUntil.get(actionKey);
    if (!entry) return false;
    if (entry.hotelTime && this.hotelTime) {
      const rem = diffHotelMinutes(this.hotelTime, entry.hotelTime);
      if (rem !== null && rem > 0) return true;
      this.actionCooldownUntil.delete(actionKey);
      return false;
    }
    if (this.now() < entry.wallMs) return true;
    this.actionCooldownUntil.delete(actionKey);
    return false;
  }

  private scheduleActionRetry(actionKey: string, message: string, fallbackMs = 15000): void {
    const untilMatch = message.match(/\buntil\s+(\d{1,2}:\d{2})\b/i);
    this.executedActionKeys.delete(actionKey);
    this.actionCooldownUntil.set(actionKey, {
      hotelTime: untilMatch ? untilMatch[1] : undefined,
      wallMs: this.now() + fallbackMs,
    });
  }

  private async handleMutationError(
    actionKey: string,
    err: unknown,
    label: string
  ): Promise<void> {
    const apiErr = err instanceof HotelApiError ? err : null;
    const msg = err instanceof Error ? err.message : String(err);

    if (apiErr?.statusCode === 410) {
      this.dayStatus = 'finished';
      this.report ??= this.buildEndOfDayReport();
      this.stopAutomation('Hotel day finished (HTTP 410).');
      return;
    }

    if (apiErr?.statusCode === 429) {
      this.scheduleActionRetry(actionKey, msg, 2000);
      return;
    }

    if (apiErr?.uncertain) {
      // Do NOT blindly retry uncertain POSTs — reconcile live state first!
      this.addLog(
        'warn',
        'api',
        `Uncertain outcome for "${label}" (${msg}). Reconciling live state before retrying.`
      );
      if (actionKey.startsWith('repair:')) {
        const job = this.maintenanceJobs.get(actionKey.slice('repair:'.length));
        if (job && this.hotelTime) {
          this.uncertainRepairs.set(job.room, addHotelMinutes(this.hotelTime, SLA_MINUTES.REPAIR_DURATION));
        }
      }
      if (actionKey.startsWith('reply:') || actionKey.startsWith('repair:')) {
        this.recordMutationIncident(actionKey, label, 'Delivery is uncertain. Check the assessment UI before retrying.');
      }
      try {
        const verifiedRoomIds = await this.refreshRooms();
        await this.refreshBookings(false);
        const lastErr = this.apiErrors[0];
        if (lastErr) lastErr.reconciled = true;

        // Inspect reconciled live state so genuinely unapplied actions can retry safely
        if (actionKey.startsWith('assign:')) {
          const [, bookingId, roomId] = actionKey.split(':');
          const room = this.rooms.get(roomId);
          const booking = this.bookings.get(bookingId);
          const applied = verifiedRoomIds.has(roomId) && room?.currentBookingId === bookingId;
          if (applied && booking && room) {
            this.api.confirmRoomWrite('/assign', JSON.stringify([bookingId, roomId, null]), this.hotelTime);
            booking.assignedRoom = roomId;
            booking.status = 'checked_in';
            room.occupied = true;
            room.currentBookingId = bookingId;
          } else if (room && !room.occupied && room.clean && !room.cleaning) {
            this.scheduleActionRetry(actionKey, msg, 3000);
          }
        } else if (actionKey.startsWith('clean:')) {
          const roomId = actionKey.split(':')[1];
          const room = this.rooms.get(roomId);
          const applied = Boolean(room?.cleaning || room?.clean);
          const job = this.housekeepingJobs.get(roomId);
          if (applied && job && verifiedRoomIds.has(roomId)) {
            this.api.confirmRoomWrite('/clean', JSON.stringify([roomId, job.dirtySince]), this.hotelTime);
          }
          if (!applied && room && !room.occupied) {
            this.scheduleActionRetry(actionKey, msg, 5000);
          }
        }
        // Keep repair and reply locked on uncertain outcome because upstream lacks a reliable readback flag
      } catch {
        // Keep action key guarded until next clear read
      }
      return;
    }

    // Transient capacity/state 409s (e.g., "No cleaner is free until 08:17") MUST retry later
    if (
      apiErr?.statusCode === 409 &&
      (actionKey.startsWith('clean:') || actionKey.startsWith('repair:')) &&
      /no cleaner|cleaner is busy|no technician|technician is busy|busy until|not free|free until/i.test(msg)
    ) {
      this.scheduleActionRetry(actionKey, msg, 15000);
      this.addLog('warn', 'api', `${label} deferred (${apiErr.statusCode}): ${msg}`);
      return;
    }

    if (apiErr?.statusCode === 409 && actionKey.startsWith('assign:')) {
      // Refresh room/booking inventory so the next tick picks another valid room
      try {
        await this.refreshRooms();
        await this.refreshBookings(false);
      } catch {
        // ignore secondary refresh failure
      }
      this.scheduleActionRetry(actionKey, msg, 10000);
      this.addLog('warn', 'api', `${label} conflict (${apiErr.statusCode}) — state refreshed: ${msg}`);
      return;
    }

    // Clear 4xx validation rejections so engine doesn't loop forever unless conditions change
    if (apiErr?.statusCode && apiErr.statusCode >= 400 && apiErr.statusCode < 500) {
      this.recordMutationIncident(actionKey, label, `HTTP ${apiErr.statusCode}: ${msg}`);
      this.addLog('error', 'api', `${label} rejected (${apiErr.statusCode}): ${msg}`);
      return;
    }

    this.recordMutationIncident(actionKey, label, msg);
    this.scheduleActionRetry(actionKey, msg, 5000);
    this.addLog('error', 'api', `${label} failed: ${msg}`);
  }

  private recordMonitorIncident(params: {
    category: MonitorIncident['category'];
    type: MonitorIncidentType;
    severity: MonitorIncident['severity'];
    reference: string;
    apiAction?: string;
    apiOutcome: string;
    message: string;
    rootCause: string;
    recommendedFix: string;
  }): void {
    this.monitorIncidents.unshift({
      id: `rt:${crypto.randomBytes(5).toString('hex')}`,
      timestamp: new Date().toISOString(),
      hotelTime: this.hotelTime,
      source: 'runtime',
      ...params,
    });
    if (this.monitorIncidents.length > 200) {
      this.monitorIncidents.length = 200;
    }
  }

  private recordMutationIncident(actionKey: string, label: string, errorMessage: string): void {
    const category: MonitorIncident['category'] = actionKey.startsWith('assign:')
      ? 'room_allocation'
      : actionKey.startsWith('clean:')
        ? 'cleaning'
        : actionKey.startsWith('repair:') || actionKey.startsWith('reply:')
          ? 'messages_and_repairs'
          : 'unexpected_notice';
    this.recordMonitorIncident({
      category,
      type: 'api_mutation_error',
      severity: 'critical',
      reference: label,
      apiAction: actionKey.split(':')[0] ? `POST /${actionKey.split(':')[0]}` : 'POST',
      apiOutcome: errorMessage,
      message: `API mutation failed for ${label}: ${errorMessage}`,
      rootCause: 'Upstream API returned an error or timeout during autonomous action execution.',
      recommendedFix:
        'Check upstream API status/capacity limits and verify state reconciliation before retrying.',
    });
  }

  private ensureRoomExists(roomId: string): RoomState {
    const existing = this.rooms.get(roomId);
    if (existing) return existing;
    const topo = deriveRoomTopology(roomId);
    const created: RoomState = {
      room: roomId,
      floor: topo.floor,
      numberOnFloor: topo.numberOnFloor,
      type: topo.type,
      sizeRank: topo.sizeRank,
      occupied: false,
      clean: true,
      cleaning: false,
      repairing: false,
      needsRepair: false,
      outOfOrder: false,
      noticeRestricted: false,
      apiMeta: { attributes: {} },
    };
    this.rooms.set(roomId, created);
    return created;
  }

  private ensureHousekeepingJob(roomId: string, dirtySince: string): HousekeepingJob {
    const existing = this.housekeepingJobs.get(roomId);
    if (existing && existing.status !== 'done') {
      return existing;
    }
    const baseTime = dirtySince || this.hotelTime || '';
    const job: HousekeepingJob = {
      room: roomId,
      status: 'queued',
      dirtySince: baseTime,
      deadline: addHotelMinutes(baseTime, SLA_MINUTES.CLEANING_DEADLINE),
      priorityScore: 0,
      priorityReason: 'Checkout turnaround',
    };
    this.housekeepingJobs.set(roomId, job);
    return job;
  }

  private ensureMaintenanceJob(
    roomId: string,
    issue: string,
    reportedAt: string,
    urgent: boolean,
    sourceMessageId?: string
  ): MaintenanceJob {
    if (sourceMessageId) {
      const existing = this.maintenanceByMessage.get(sourceMessageId);
      if (existing) {
        if (urgent && existing.status !== 'done') existing.urgent = true;
        return existing;
      }
    }
    // Prevent duplicate queued/in-progress repairs for the same room
    const dup = [...this.maintenanceJobs.values()].find(
      (j) => j.room === roomId && j.status !== 'done'
    );
    if (dup) {
      if (urgent) dup.urgent = true;
      if (sourceMessageId) this.maintenanceByMessage.set(sourceMessageId, dup);
      if ((diffHotelMinutes(dup.reportedAt, reportedAt) ?? 0) < 0) {
        dup.reportedAt = reportedAt;
        dup.deadline = addHotelMinutes(reportedAt, SLA_MINUTES.REPAIR_DISPATCH_DEADLINE);
        const room = this.rooms.get(roomId);
        if (room) {
          room.repairReportedAt = reportedAt;
          room.repairDeadline = dup.deadline;
        }
      }
      return dup;
    }
    const baseTime = reportedAt || this.hotelTime || '';
    const id = `mnt-${roomId}-${crypto.randomBytes(3).toString('hex')}`;
    const job: MaintenanceJob = {
      id,
      room: roomId,
      issue,
      urgent,
      status: 'queued',
      reportedAt: baseTime,
      deadline: addHotelMinutes(baseTime, SLA_MINUTES.REPAIR_DISPATCH_DEADLINE),
      priorityReason: urgent ? 'Safety-related repair' : 'Equipment fault (2h SLA)',
      sourceMessageId,
    };
    this.maintenanceJobs.set(id, job);
    if (sourceMessageId) this.maintenanceByMessage.set(sourceMessageId, job);
    const room = this.rooms.get(roomId);
    if (room) {
      room.needsRepair = true;
      room.repairIssue = issue;
      room.repairReportedAt = baseTime;
      room.repairDeadline = job.deadline;
    }
    return job;
  }

  private repairReportIdentity(job: MaintenanceJob): string {
    return job.sourceMessageId ?? job.reportedAt;
  }

  private recomputeQueues(): void {
    const sortedHk = prioritizeHousekeepingQueue(
      [...this.housekeepingJobs.values()],
      [...this.rooms.values()],
      [...this.bookings.values()],
      this.hotelTime,
      this.getNoticeCleanRoomsMap()
    );
    this.housekeepingJobs.clear();
    for (const j of sortedHk) {
      this.housekeepingJobs.set(j.room, j);
    }

    const sortedMnt = prioritizeMaintenanceQueue(
      [...this.maintenanceJobs.values()],
      this.hotelTime,
      this.getNoticeRepairRoomIds()
    );
    this.maintenanceJobs.clear();
    for (const j of sortedMnt) {
      this.maintenanceJobs.set(j.id, j);
    }
  }

  private getActiveCleanerCount(): number {
    const active = new Set([...this.rooms.values()].filter((room) => room.cleaning).map((room) => room.room));
    for (const room of this.api.getJournaledStaffRooms('clean', this.rooms.keys(), this.hotelTime, SLA_MINUTES.CLEANING_DURATION)) {
      active.add(room);
    }
    return active.size;
  }

  private getActiveRepairCount(): number {
    const active = new Set([...this.rooms.values()].filter((room) => room.repairing).map((room) => room.room));
    for (const room of this.api.getJournaledStaffRooms('repair', this.rooms.keys(), this.hotelTime, SLA_MINUTES.REPAIR_DURATION)) {
      active.add(room);
    }
    for (const [room, until] of this.uncertainRepairs) {
      const remaining = diffHotelMinutes(this.hotelTime, until);
      if (remaining === null || remaining > 0) active.add(room);
    }
    return active.size;
  }

  private updateHotelTime(candidate: string): void {
    const parsedNew = parseHotelTime(candidate);
    if (!parsedNew.raw) return;
    if (!this.hotelTime) {
      this.hotelTime = parsedNew.raw;
      return;
    }
    const parsedOld = parseHotelTime(this.hotelTime);
    if (
      parsedNew.comparableMinutes !== null &&
      parsedOld.comparableMinutes !== null &&
      parsedNew.comparableMinutes < parsedOld.comparableMinutes
    ) {
      // Never move hotel clock backwards on out-of-order responses
      return;
    }
    this.hotelTime = parsedNew.raw;
  }

  private addLog(
    level: LogLevel,
    category: LogEntry['category'],
    message: string,
    details?: string
  ): void {
    const entry: LogEntry = {
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      hotelTime: this.hotelTime,
      level,
      category,
      message,
      details,
    };
    this.logs.unshift(entry);
    if (this.logs.length > 350) {
      this.logs.length = 350;
    }
  }

  private recordApiError(
    method: string,
    apiPath: string,
    statusCode: number | undefined,
    message: string
  ): void {
    this.apiErrors.unshift({
      id: `err-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      hotelTime: this.hotelTime,
      method,
      path: apiPath,
      statusCode,
      message,
    });
    if (this.apiErrors.length > 100) {
      this.apiErrors.length = 100;
    }
  }

  private acquireFileLock(): boolean {
    if (!this.enableFileLock || !this.lockFilePath) {
      this.lockHeld = true;
      return true;
    }
    if (this.lockHeld) return true;
    try {
      fs.writeFileSync(this.lockFilePath, String(process.pid), { encoding: 'utf8', flag: 'wx' });
      this.lockHeld = true;
      return true;
    } catch {
      return false;
    }
  }

  private releaseFileLock(): void {
    if (!this.lockHeld) return;
    if (!this.enableFileLock || !this.lockFilePath) {
      this.lockHeld = false;
      return;
    }
    try {
      if (fs.existsSync(this.lockFilePath)) {
        const content = fs.readFileSync(this.lockFilePath, 'utf8').trim();
        if (Number(content) === process.pid) {
          fs.unlinkSync(this.lockFilePath);
        }
      }
    } catch {
      // Ignore cleanup errors
    } finally {
      this.lockHeld = false;
    }
  }

  public computeSummary(): OperationalSummary {
    const rooms = [...this.rooms.values()];
    const bookings = [...this.bookings.values()];
    const messages = [...this.messages.values()];
    const hk = [...this.housekeepingJobs.values()];
    const mnt = [...this.maintenanceJobs.values()];
    const notices = [...this.notices.values()];
    const apiStats = this.api.getStats();

    const cleaningsOverdue = hk.filter(
      (j) =>
        j.status !== 'done' &&
        (diffHotelMinutes(this.hotelTime, j.deadline) ?? 1) < 0
    ).length;

    const repairsOverdue = mnt.filter(
      (j) =>
        j.status === 'queued' &&
        (diffHotelMinutes(this.hotelTime, j.deadline) ?? 1) < 0
    ).length;

    return {
      totalRooms: rooms.length,
      occupiedRooms: rooms.filter((r) => r.occupied).length,
      vacantCleanRooms: rooms.filter(
        (r) => !r.occupied && r.clean && !r.cleaning && !r.repairing && !r.noticeRestricted
      ).length,
      dirtyRooms: rooms.filter((r) => !r.clean && !r.cleaning && !r.occupied).length,
      cleaningInProgress: rooms.filter((r) => r.cleaning).length,
      repairInProgress: rooms.filter((r) => r.repairing).length,
      repairPending: mnt.filter((j) => j.status === 'queued').length,
      restrictedRooms: rooms.filter((r) => r.noticeRestricted).length,
      arrivalsWaiting: bookings.filter((b) => b.status === 'arrived' && !b.assignedRoom)
        .length,
      bookingsAssigned: bookings.filter(
        (b) => b.assignedRoom !== undefined && (b.status === 'checked_in' || b.status === 'checked_out')
      ).length,
      bookingsCheckedOut: bookings.filter((b) => b.status === 'checked_out').length,
      bookingsCancelled: bookings.filter((b) => b.status === 'cancelled').length,
      bookingsLeftUnserved: bookings.filter((b) => b.status === 'left').length,
      cleaningsCompleted: this.cleaningsCompleted,
      cleaningsOverdue,
      repairsCompleted: this.repairsCompleted,
      repairsOverdue,
      messagesTotal: messages.length,
      messagesReplied: messages.filter((m) => m.replied).length,
      messagesPending: messages.filter((m) => !m.replied).length,
      messagesEscalated: messages.filter((m) => m.escalate).length,
      messagesNeedingReview: messages.filter((m) => m.needsOperatorReview).length,
      noticesActive: notices.filter((n) => n.status !== 'resolved').length,
      noticesTotal: notices.length,
      eventsProcessed: this.processedEventIds.size,
      apiRequestsTotal: apiStats.totalRequests,
      apiErrorsTotal: apiStats.totalErrors,
    };
  }

  public buildEndOfDayReport(): EndOfDayReport {
    const summary = this.computeSummary();
    const notices = [...this.notices.values()];
    const pausedActions = notices.reduce(
      (acc, n) =>
        acc +
        n.proposedActions.filter(
          (a) => a.status === 'pending' && a.verdict === 'paused_risky'
        ).length,
      0
    );

    const highlights: string[] = [];
    const issues: string[] = [];

    highlights.push(
      `${summary.bookingsAssigned} guest booking(s) assigned; ${this.arrivalsWithin30m} confirmed within the 30-minute wait SLA.`
    );
    highlights.push(
      `${summary.cleaningsCompleted} cleaning job(s) completed; ${this.cleaningsWithin4h} finished within 4 hotel hours.`
    );
    highlights.push(
      `${summary.messagesReplied}/${summary.messagesTotal} guest message(s) replied (${summary.messagesEscalated} escalated cleanly).`
    );
    if (summary.repairsCompleted > 0 || summary.repairInProgress > 0) {
      highlights.push(
        `${summary.repairsCompleted} repair(s) finished and ${summary.repairInProgress} active.`
      );
    }

    if (summary.bookingsLeftUnserved > 0) {
      issues.push(`${summary.bookingsLeftUnserved} guest(s) left before receiving a room.`);
    }
    if (summary.cleaningsOverdue > 0) {
      issues.push(`${summary.cleaningsOverdue} dirty room(s) exceeded the 4-hour cleaning deadline.`);
    }
    if (summary.repairsOverdue > 0) {
      issues.push(`${summary.repairsOverdue} maintenance request(s) exceeded the 2-hour dispatch deadline.`);
    }
    if (summary.messagesNeedingReview > 0) {
      issues.push(`${summary.messagesNeedingReview} escalated message(s) await operator acknowledgement.`);
    }
    if (pausedActions > 0) {
      issues.push(`${pausedActions} risky notice action(s) remained paused for manual decision.`);
    }
    if (summary.apiErrorsTotal > 0) {
      issues.push(`${summary.apiErrorsTotal} upstream API error(s) recorded during operations.`);
    }

    const performance = this.computePerformance();

    return {
      generatedAt: new Date().toISOString(),
      hotelTime: this.hotelTime ?? 'unknown',
      dayStatus: this.dayStatus,
      summary,
      slaAudit: {
        arrivalsAssignedWithin30m: this.arrivalsWithin30m,
        arrivalsMissedOrLeft: summary.bookingsLeftUnserved,
        roomsCleanedWithin4h: this.cleaningsWithin4h,
        roomsCleaningLateOrPending: summary.dirtyRooms + summary.cleaningsOverdue,
        messagesRepliedWithinSla: this.messagesWithinSla,
        messagesLateOrPending: summary.messagesPending,
        repairsDispatchedWithin2h: this.repairsWithin2h,
        repairsLateOrPending: summary.repairPending + summary.repairsOverdue,
        escalationsFlagged: summary.messagesEscalated,
        noticesReceived: summary.noticesTotal,
        noticeActionsExecuted: this.noticeActionsExecuted,
        noticeActionsPaused: pausedActions,
      },
      categories: performance.categories,
      diagnosticItems: performance.diagnosticItems,
      estimatedScoreNote: ESTIMATED_SCORE_NOTE,
      highlights,
      issues,
    };
  }

  public computePerformance() {
    return buildAssessmentPerformance({
      hotelTime: this.hotelTime,
      rooms: [...this.rooms.values()],
      bookings: [...this.bookings.values()],
      messages: [...this.messages.values()],
      housekeepingQueue: [...this.housekeepingJobs.values()],
      maintenanceQueue: [...this.maintenanceJobs.values()],
      notices: [...this.notices.values()],
      incidents: this.monitorIncidents,
      counters: {
        arrivalsWithin30m: this.arrivalsWithin30m,
        cleaningsCompleted: this.cleaningsCompleted,
        cleaningsWithin4h: this.cleaningsWithin4h,
        messagesWithinSla: this.messagesWithinSla,
        repairsCompleted: this.repairsCompleted,
        repairsWithin2h: this.repairsWithin2h,
        noticeActionsExecuted: this.noticeActionsExecuted,
      },
    });
  }

  public getSnapshot(): DashboardSnapshot {
    const rooms = [...this.rooms.values()].sort((a, b) =>
      a.room.localeCompare(b.room, undefined, { numeric: true })
    );
    const bookings = [...this.bookings.values()].sort((a, b) => {
      const rank = {
        arrived: 0,
        confirmed: 1,
        checked_in: 2,
        left: 3,
        checked_out: 4,
        cancelled: 5,
      };
      if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
      const remA = diffHotelMinutes(this.hotelTime, a.waitDeadline) ?? 9999;
      const remB = diffHotelMinutes(this.hotelTime, b.waitDeadline) ?? 9999;
      return remA - remB;
    });
    const messages = [...this.messages.values()].sort((a, b) => {
      if (a.replied !== b.replied) return a.replied ? 1 : -1;
      if (a.needsOperatorReview !== b.needsOperatorReview) {
        return a.needsOperatorReview ? -1 : 1;
      }
      return b.receivedAt.localeCompare(a.receivedAt);
    });

    return {
      config: {
        hotelApiConfigured: this.api.isConfigured(),
        hotelApiBaseUrl: this.api.getBaseUrl(),
        geminiConfigured: this.gemini.isConfigured(),
        geminiModel: this.gemini.getModelName(),
        maxRps: this.api.getMaxRps(),
        pollIntervalMs: this.pollIntervalMs,
        runLockHeld: this.lockHeld,
      },
      connected: this.connected,
      lastSyncAt: this.lastSyncAt,
      lastSyncError: this.lastSyncError,
      hotelTime: this.hotelTime,
      dayStatus: this.dayStatus,
      automationMode: this.automationMode,
      eventCursor: this.eventCursor,
      activeCleaners: this.getActiveCleanerCount(),
      maxCleaners: WORKER_CAPACITY.CLEANERS,
      activeRepairs: this.getActiveRepairCount(),
      maxRepairs: WORKER_CAPACITY.REPAIR,
      rooms,
      bookings,
      messages,
      housekeepingQueue: [...this.housekeepingJobs.values()],
      maintenanceQueue: [...this.maintenanceJobs.values()],
      notices: [...this.notices.values()].sort((a, b) =>
        b.receivedAt.localeCompare(a.receivedAt)
      ),
      recentEvents: this.recentEvents.slice(0, 60),
      logs: this.logs.slice(0, 150),
      apiErrors: this.apiErrors.slice(0, 50),
      summary: this.computeSummary(),
      performance: this.computePerformance(),
      report: this.report ?? (this.dayStatus === 'finished' ? this.buildEndOfDayReport() : null),
      rawStatus: this.rawStatus,
    };
  }

  private emitSnapshot(): void {
    this.emit('snapshot', this.getSnapshot());
  }
}

function extractString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return undefined;
}
