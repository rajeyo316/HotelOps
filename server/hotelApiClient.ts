import {
  BookingState,
  BookingStatus,
  DayStatus,
  MessageTopic,
  RoomAttributes,
  RoomState,
} from '../src/shared/types.ts';
import {
  deriveRoomTopology,
  inferTypeFromPartySize,
  normalizeRoomType,
  parseBookingCommentDeterministic,
} from '../src/shared/rules.ts';
import { parseHotelTime } from '../src/shared/time.ts';
import { MutationJournal, mutationDigest } from './mutationJournal.ts';

export const DEFAULT_HOTEL_API_BASE_URL =
  'https://ai-interview.azzurrohotels.com/api/hotel/v1';

export type ApiFailureKind =
  | 'inactive_day'
  | 'invalid_credentials'
  | 'network_error'
  | 'api_error';

export class HotelApiError extends Error {
  statusCode?: number;
  method: string;
  path: string;
  kind: ApiFailureKind;
  /** True when a mutating POST timed out or lost connection before outcome was known */
  uncertain: boolean;
  /** Parsed JSON or snippet of upstream error message (never includes auth headers) */
  bodySnippet?: string;

  constructor(options: {
    message: string;
    method: string;
    path: string;
    statusCode?: number;
    kind?: ApiFailureKind;
    uncertain?: boolean;
    bodySnippet?: string;
  }) {
    super(options.message);
    this.name = 'HotelApiError';
    this.statusCode = options.statusCode;
    this.method = options.method;
    this.path = options.path;
    this.kind = options.kind ?? classifyApiFailure(options.statusCode, options.message);
    this.uncertain = Boolean(options.uncertain);
    this.bodySnippet = options.bodySnippet;
  }
}

export function classifyApiFailure(
  statusCode: number | undefined,
  message: string
): ApiFailureKind {
  if (!statusCode) return 'network_error';
  if (statusCode === 401 || statusCode === 403) return 'invalid_credentials';
  if (
    statusCode === 409 ||
    statusCode === 410 ||
    /no hotel day is running|no active hotel day|day is not running|hotel day is over/i.test(message)
  ) {
    return 'inactive_day';
  }
  return 'api_error';
}

export interface EndpointProbeResult {
  endpoint: string;
  url: string;
  httpStatus: number | null;
  status: 'ok' | ApiFailureKind;
  hotelTime: string | null;
  message: string;
  topLevelKeys?: string[];
  bodyPreview?: string;
}

export interface ApiRequestResult<T = Record<string, unknown>> {
  data: T;
  hotelTime: string | null;
  statusCode: number;
  replayedAcknowledgement?: boolean;
}

interface MutationIdentity {
  id: string;
  conflicts: string[];
}

function journalHotelTime(raw: string | null): string | null {
  const time = raw?.trim();
  if (!time || !/^(?:(?:day\s*\d+\s+)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?|\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)$/i.test(time)) return null;
  return parseHotelTime(time).comparableMinutes === null ? null : time;
}

export interface HotelApiClientOptions {
  baseUrl?: string;
  apiKey?: string;
  maxRps?: number;
  timeoutMs?: number;
  maxGetRetries?: number;
  fetchImpl?: typeof fetch;
  mutationJournalPath?: string;
  clock?: { now: () => number; sleep: (ms: number) => Promise<void> };
  onRequest?: (info: {
    method: string;
    path: string;
    statusCode?: number;
    hotelTime: string | null;
    error?: string;
    kind?: ApiFailureKind;
  }) => void;
}

export interface NormalizedEvent {
  id: string;
  cursor?: number | string;
  type: string;
  hotelTime: string;
  payload: Record<string, unknown>;
}

export interface EventsPageResult {
  hotelTime: string | null;
  events: NormalizedEvent[];
  nextCursor: string | number;
  hasMore: boolean;
  raw: Record<string, unknown>;
}

/**
 * Validates the configured hotel API base URL to prevent misconfiguration or SSRF.
 * Allows HTTPS hosts; allows HTTP only for localhost/127.0.0.1 in automated tests.
 */
function validateBaseUrl(rawUrl: string): string {
  const cleaned = rawUrl.trim().replace(/\/+$/, '');
  const parsed = new URL(cleaned);
  const isLocal =
    parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new Error('HOTEL_API_BASE_URL must use HTTPS (HTTP allowed only for localhost).');
  }
  return cleaned;
}

/**
 * Centralized, strictly rate-limited client for the Azzurro Hotels REST API.
 * All automated and manual operations MUST flow through this single instance.
 */
export class HotelApiClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly minIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly maxGetRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: NonNullable<HotelApiClientOptions['clock']>;
  private readonly onRequest?: HotelApiClientOptions['onRequest'];
  private readonly mutationJournal?: MutationJournal;
  private mutationSession = 'unidentified';
  private lastObservedHotelTime: string | null = null;

  private queueChain: Promise<void> = Promise.resolve();
  private lastDispatchMs = -Infinity;
  private totalRequests = 0;
  private totalErrors = 0;
  private writesClosed = false;

  constructor(options: HotelApiClientOptions = {}) {
    this.baseUrl = validateBaseUrl(
      options.baseUrl || process.env.HOTEL_API_BASE_URL || DEFAULT_HOTEL_API_BASE_URL
    );
    this.apiKey = normalizeSecretKey(options.apiKey ?? process.env.HOTEL_API_KEY ?? '');
    const configuredRps = Number(
      options.maxRps ?? process.env.MAX_RPS ?? 3.5
    );
    // Hard safety cap strictly below the API's 5 req/sec ceiling
    const safeRps = Math.max(0.5, Math.min(4, Number.isFinite(configuredRps) ? configuredRps : 3.5));
    this.minIntervalMs = Math.ceil(1000 / safeRps);
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.maxGetRetries = options.maxGetRetries ?? 2;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.clock = options.clock ?? { now: () => performance.now(), sleep };
    this.onRequest = options.onRequest;
    if (options.mutationJournalPath) this.mutationJournal = new MutationJournal(options.mutationJournalPath);
  }

  public isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  public getMaxRps(): number {
    return Number((1000 / this.minIntervalMs).toFixed(2));
  }

  public getStats(): { totalRequests: number; totalErrors: number } {
    return {
      totalRequests: this.totalRequests,
      totalErrors: this.totalErrors,
    };
  }

  public resetStats(): void {
    this.totalRequests = 0;
    this.totalErrors = 0;
  }

  public setSessionWritable(writable: boolean): void {
    this.writesClosed = !writable;
  }

  public setMutationSession(identity: string | null): void {
    if (identity) this.mutationSession = identity;
  }

  public getJournaledStaffRooms(
    kind: 'clean' | 'repair',
    rooms: Iterable<string>,
    hotelTime: string | null,
    duration: number
  ): string[] {
    if (!this.mutationJournal) return [];
    const active = this.mutationJournal.activeConflicts(hotelTime, duration);
    return [...rooms].filter((room) => active.has(mutationDigest(this.baseUrl, this.mutationSession, `${kind}-room:${room}`)));
  }

  public confirmRoomWrite(path: '/assign' | '/clean', id: string, hotelTime: string | null): void {
    const verifiedTime = journalHotelTime(hotelTime);
    if (!this.mutationJournal || !verifiedTime) return;
    const key = mutationDigest(this.baseUrl, this.mutationSession, path, id);
    this.mutationJournal.acknowledge(key, { hotelTime: verifiedTime, statusCode: 200, outcomeVerified: true });
  }

  /** Called only after a prior 2xx is replayed and another GET still verifies vacancy. */
  public reopenUnappliedAssignment(
    bookingId: string,
    room: string,
    sourceRoom: string | undefined,
    receiptTime: string | null,
    observedTime: string | null
  ): boolean {
    const recordedAt = journalHotelTime(receiptTime);
    const verifiedAt = journalHotelTime(observedTime);
    if (!this.mutationJournal || !recordedAt || !verifiedAt) return false;
    const key = mutationDigest(this.baseUrl, this.mutationSession, '/assign', JSON.stringify([bookingId, room, sourceRoom ?? null]));
    return this.mutationJournal.reopenUnverifiedAcknowledgement(key, recordedAt, verifiedAt);
  }

  public reconcileObservedAssignments(
    occupied: ReadonlyArray<{ room: string; currentBookingId?: string; occupied: boolean }>,
    hotelTime: string | null
  ): void {
    if (!this.mutationJournal) return;
    const time = journalHotelTime(hotelTime);
    if (!time) return;
    const proofs = new Set(occupied.flatMap((room) => room.occupied && room.currentBookingId
      ? [mutationDigest(this.baseUrl, this.mutationSession, `assign-proof:${room.currentBookingId}:${room.room}`)]
      : []));
    if (proofs.size) this.mutationJournal.reconcileObserved(proofs, time, 0);
  }

  public reconcileStaffCompletion(kind: 'clean' | 'repair', room: string, hotelTime: string, duration: number): void {
    if (!this.mutationJournal) return;
    const time = journalHotelTime(hotelTime);
    if (!time) return;
    const proof = mutationDigest(this.baseUrl, this.mutationSession, `${kind}-room:${room}`);
    this.mutationJournal.reconcileObserved(new Set([proof]), time, duration);
  }

  /**
   * Serializes outbound operations, including local mutation journal claims.
   */
  private async schedule<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.queueChain;
    this.queueChain = new Promise<void>((resolve) => {
      release = resolve;
    });

    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async request<T extends Record<string, unknown>>(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    mutation?: MutationIdentity
  ): Promise<ApiRequestResult<T>> {
    if (!this.isConfigured()) {
      throw new HotelApiError({
        message: 'HOTEL_API_KEY is not configured in the server environment.',
        method,
        path,
        uncertain: false,
      });
    }

    const attempts = method === 'GET' ? this.maxGetRetries + 1 : 1;
    let lastError: HotelApiError | null = null;

    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const result = await this.schedule(async () => {
          if (method === 'POST' && this.writesClosed) {
            throw new HotelApiError({ message: 'Hotel day is over; write suppressed.', statusCode: 410, method, path });
          }
          const journalKey = mutation && this.mutationJournal
            ? mutationDigest(this.baseUrl, this.mutationSession, path, mutation.id)
            : undefined;
          if (journalKey && mutation && this.mutationJournal) {
            const conflicts = mutation.conflicts.map((id) => mutationDigest(this.baseUrl, this.mutationSession, id));
            const claim = this.mutationJournal.claim(journalKey, conflicts, this.lastObservedHotelTime);
            if (claim === 'pending') {
              throw new HotelApiError({
                message: 'A prior matching write is unconfirmed. Verify its outcome before retrying.',
                method, path, uncertain: true,
              });
            }
            if (claim !== 'new') {
              return { data: {} as T, ...claim, replayedAcknowledgement: true };
            }
          }
          this.totalRequests += 1;
          const url = `${this.baseUrl}${path}`;
          const headers: Record<string, string> = {
            Authorization: `Bearer ${this.apiKey}`,
            Accept: 'application/json',
          };
          if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
          }

          let response: Response;
          try {
            // Pace the actual HTTP dispatch. Journal work can delay an earlier write,
            // and timers can wake before the target boundary.
            const earliest = this.lastDispatchMs + this.minIntervalMs + 1;
            for (let remaining = earliest - this.clock.now(); remaining > 0; remaining = earliest - this.clock.now()) {
              await this.clock.sleep(Math.ceil(remaining));
            }
            this.lastDispatchMs = this.clock.now();
            response = await this.fetchImpl(url, {
              method,
              headers,
              body: body !== undefined ? JSON.stringify(body) : undefined,
              signal: AbortSignal.timeout(this.timeoutMs),
            });
          } catch (err) {
            this.totalErrors += 1;
            const errMsg = err instanceof Error ? err.message : 'Network error';
            const sanitized = sanitizeSecret(errMsg, this.apiKey);
            this.onRequest?.({
              method,
              path,
              hotelTime: null,
              error: sanitized,
              kind: 'network_error',
            });
            throw new HotelApiError({
              message: `${method} ${path} failed: ${sanitized}`,
              method,
              path,
              kind: 'network_error',
              uncertain: method === 'POST',
            });
          }

          const rawText = await response.text();
          let parsed: Record<string, unknown> = {};
          if (rawText) {
            try {
              const jsonVal: unknown = JSON.parse(rawText);
              parsed =
                jsonVal && typeof jsonVal === 'object' && !Array.isArray(jsonVal)
                  ? (jsonVal as Record<string, unknown>)
                  : ({ items: jsonVal } as Record<string, unknown>);
            } catch {
              parsed = { rawText: rawText.slice(0, 300) };
            }
          }

          const hotelTime = extractHotelTime(parsed);
          const verifiedTime = journalHotelTime(hotelTime);
          if (verifiedTime) this.lastObservedHotelTime = verifiedTime;

          if (!response.ok) {
            if (response.status === 410) this.writesClosed = true;
            const errDetail = extractErrorMessage(parsed, rawText, response.status);
            const sanitized = sanitizeSecret(errDetail, this.apiKey);
            if (journalKey && response.status >= 400 && response.status < 500 && response.status !== 408 &&
                !(path === '/reply' && response.status === 409 && /already.*repl/i.test(sanitized))) {
              this.mutationJournal?.reject(journalKey);
            }
            const kind = classifyApiFailure(response.status, sanitized);
            if (kind !== 'inactive_day') {
              this.totalErrors += 1;
            }
            this.onRequest?.({
              method,
              path,
              statusCode: response.status,
              hotelTime,
              error: sanitized,
              kind,
            });
            throw new HotelApiError({
              message: `HTTP ${response.status} on ${method} ${path}: ${sanitized}`,
              method,
              path,
              statusCode: response.status,
              kind,
              // 5xx or 408 on POST means server may or may not have applied mutation
              uncertain:
                method === 'POST' &&
                (response.status >= 500 || response.status === 408),
              bodySnippet: sanitizeSecret(rawText.slice(0, 300), this.apiKey),
            });
          }

          if (journalKey) {
            if (!verifiedTime || parsed.ok === false || parsed.success === false) {
              throw new HotelApiError({
                message: 'The write response did not provide a verifiable acknowledgement. Outcome needs review.',
                method, path, uncertain: true,
              });
            }
            this.mutationJournal?.acknowledge(journalKey, { statusCode: response.status, hotelTime: verifiedTime });
          }
          this.onRequest?.({
            method,
            path,
            statusCode: response.status,
            hotelTime,
          });

          return {
            data: parsed as T,
            hotelTime,
            statusCode: response.status,
          };
        });

        return result;
      } catch (err) {
        const apiErr =
          err instanceof HotelApiError
            ? err
            : new HotelApiError({
                message: err instanceof Error ? err.message : String(err),
                method,
                path,
                uncertain: method === 'POST',
              });
        lastError = apiErr;

        // Only retry safe GET requests on transient errors (429, 5xx, network timeout)
        const retryable =
          method === 'GET' &&
          attempt < attempts - 1 &&
          (!apiErr.statusCode ||
            apiErr.statusCode === 429 ||
            apiErr.statusCode >= 500);

        if (!retryable) {
          throw apiErr;
        }
        const backoffMs =
          apiErr.statusCode === 429 ? 1200 * (attempt + 1) : 450 * (attempt + 1);
        await this.clock.sleep(backoffMs);
      }
    }

    throw lastError ?? new HotelApiError({ message: 'Unknown API error', method, path });
  }

  // --- Documented GET Endpoints ---

  public getStatus() {
    return this.request<Record<string, unknown>>('GET', '/status');
  }

  public getRooms() {
    return this.request<Record<string, unknown>>('GET', '/rooms');
  }

  public getBookings(page?: number) {
    const query = page && page > 1 ? `?page=${encodeURIComponent(String(page))}` : '';
    return this.request<Record<string, unknown>>('GET', `/bookings${query}`);
  }

  public async getEvents(after: string | number = 0): Promise<EventsPageResult> {
    const encoded = encodeURIComponent(String(after ?? 0));
    const res = await this.request<Record<string, unknown>>(
      'GET',
      `/events?after=${encoded}`
    );
    return normalizeEventsPage(res.data, after, res.hotelTime);
  }

  /**
   * Read-only diagnostic probe for all four documented GET endpoints.
   * Never executes any POST actions and never returns secret credentials.
   */
  public async probeReadOnlyEndpoints(): Promise<{
    baseUrl: string;
    hotelApiKeyConfigured: boolean;
    authHeaderAttached: boolean;
    results: EndpointProbeResult[];
  }> {
    const endpoints = ['/status', '/rooms', '/bookings', '/events?after=0'];
    const results: EndpointProbeResult[] = [];

    for (const endpoint of endpoints) {
      const url = `${this.baseUrl}${endpoint}`;
      if (!this.isConfigured()) {
        results.push({
          endpoint,
          url,
          httpStatus: null,
          status: 'invalid_credentials',
          hotelTime: null,
          message: 'HOTEL_API_KEY is not configured in server environment.',
        });
        continue;
      }

      try {
        const res = await this.request<Record<string, unknown>>('GET', endpoint);
        results.push({
          endpoint,
          url,
          httpStatus: res.statusCode,
          status: 'ok',
          hotelTime: res.hotelTime,
          message: 'OK',
          topLevelKeys: Object.keys(res.data).slice(0, 20),
          bodyPreview: sanitizeSecret(JSON.stringify(res.data).slice(0, 300), this.apiKey),
        });
      } catch (err) {
        if (err instanceof HotelApiError) {
          results.push({
            endpoint,
            url,
            httpStatus: err.statusCode ?? null,
            status: err.kind,
            hotelTime: null,
            message: sanitizeSecret(err.message, this.apiKey),
            bodyPreview: err.bodySnippet,
          });
        } else {
          results.push({
            endpoint,
            url,
            httpStatus: null,
            status: 'network_error',
            hotelTime: null,
            message: sanitizeSecret(
              err instanceof Error ? err.message : String(err),
              this.apiKey
            ),
          });
        }
      }
    }

    return {
      baseUrl: this.baseUrl,
      hotelApiKeyConfigured: this.isConfigured(),
      authHeaderAttached: this.isConfigured(),
      results,
    };
  }

  // --- Documented POST Endpoints ---

  public assignRoom(bookingId: string, room: string, sourceRoom?: string) {
    return this.request<Record<string, unknown>>('POST', '/assign', {
      booking_id: String(bookingId),
      room: String(room),
    }, {
      id: JSON.stringify([bookingId, room, sourceRoom ?? null]),
      conflicts: [`assign-booking:${bookingId}`, `assign-room:${room}`, `assign-proof:${bookingId}:${room}`],
    });
  }

  public cleanRoom(room: string, dirtySince?: string) {
    return this.request<Record<string, unknown>>('POST', '/clean', {
      room: String(room),
    }, { id: JSON.stringify([room, dirtySince ?? null]), conflicts: [`clean-room:${room}`] });
  }

  public repairRoom(room: string, reportId?: string) {
    return this.request<Record<string, unknown>>('POST', '/repair', {
      room: String(room),
    }, { id: JSON.stringify([room, reportId ?? null]), conflicts: [`repair-room:${room}`] });
  }

  public replyMessage(payload: {
    message_id: string;
    text: string;
    topics: MessageTopic[];
    escalate: boolean;
  }) {
    return this.request<Record<string, unknown>>('POST', '/reply', {
      message_id: String(payload.message_id),
      text: String(payload.text),
      topics: payload.topics,
      escalate: Boolean(payload.escalate),
    }, { id: String(payload.message_id), conflicts: [] });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeSecretKey(raw: string): string {
  let key = raw.trim();
  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) {
    key = key.slice(1, -1).trim();
  }
  if (/^bearer\s+/i.test(key)) {
    key = key.replace(/^bearer\s+/i, '').trim();
  }
  return key;
}

function sanitizeSecret(text: string, secret: string): string {
  if (!secret || !text) return text;
  return text.split(secret).join('[REDACTED]');
}

function extractErrorMessage(
  parsed: Record<string, unknown>,
  rawText: string,
  statusCode: number
): string {
  const candidates = [parsed.error, parsed.message, parsed.detail, parsed.reason];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
    if (c && typeof c === 'object') return JSON.stringify(c).slice(0, 200);
  }
  return rawText ? rawText.slice(0, 180) : `Status ${statusCode}`;
}

export function extractHotelTime(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const candidates = [obj.hotel_time, obj.hotelTime, obj.time, obj.now];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return null;
}

export function interpretDayStatus(
  statusPayload: Record<string, unknown> | null | undefined,
  hotelTime: string | null
): DayStatus {
  if (!statusPayload) return 'unknown';

  const finishedFlag =
    statusPayload.finished === true ||
    statusPayload.day_finished === true ||
    statusPayload.completed === true ||
    statusPayload.ended === true ||
    statusPayload.done === true;
  if (finishedFlag) return 'finished';

  const rawState = String(
    statusPayload.status ??
      statusPayload.day_status ??
      statusPayload.state ??
      statusPayload.phase ??
      ''
  )
    .trim()
    .toLowerCase();

  if (
    rawState.includes('finish') ||
    rawState.includes('complete') ||
    rawState.includes('closed') ||
    rawState.includes('ended') ||
    rawState === 'done'
  ) {
    return 'finished';
  }
  if (
    rawState.includes('not_started') ||
    rawState.includes('waiting') ||
    rawState.includes('idle') ||
    rawState.includes('pending')
  ) {
    return 'not_started';
  }
  if (
    rawState.includes('running') ||
    rawState.includes('active') ||
    rawState.includes('open') ||
    rawState.includes('in_progress') ||
    rawState.includes('started')
  ) {
    return 'running';
  }

  if (statusPayload.running === true || statusPayload.active === true) {
    return 'running';
  }

  // Heuristic if API only returns hotel_time without explicit status field
  if (hotelTime) {
    const match = hotelTime.match(/\b(\d{1,2}):(\d{2})\b/);
    if (match) {
      const mins = Number(match[1]) * 60 + Number(match[2]);
      if (mins >= 22 * 60) return 'finished';
      if (mins >= 6 * 60) return 'running';
      return 'not_started';
    }
  }

  return 'unknown';
}

export function normalizeRoomsResponse(
  payload: Record<string, unknown>
): RoomState[] {
  const list = extractArray(payload, ['rooms', 'items', 'data']);
  return list
    .map((item) => normalizeRoomRecord(item))
    .filter((r): r is RoomState => r !== null)
    .sort((a, b) => a.room.localeCompare(b.room, undefined, { numeric: true }));
}

export function normalizeRoomRecord(raw: unknown): RoomState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const roomIdRaw = obj.room ?? obj.room_number ?? obj.number ?? obj.id;
  if (roomIdRaw === undefined || roomIdRaw === null || String(roomIdRaw).trim() === '') {
    return null;
  }
  const room = String(roomIdRaw).trim();
  const topology = deriveRoomTopology(room);

  const statusStr = String(obj.status ?? obj.state ?? '').trim().toLowerCase();
  const cleanStr = String(obj.cleanliness ?? obj.clean_status ?? '').trim().toLowerCase();

  const cleaning =
    obj.cleaning === true ||
    obj.is_cleaning === true ||
    obj.being_cleaned === true ||
    obj.cleaner_inside === true ||
    statusStr === 'cleaning' ||
    cleanStr === 'cleaning' ||
    cleanStr === 'in_progress';

  const occupiedByRaw = obj.occupied_by ?? obj.occupiedBy;
  const occupiedById =
    typeof occupiedByRaw === 'string' && occupiedByRaw.trim()
      ? occupiedByRaw.trim()
      : typeof occupiedByRaw === 'number' && Number.isFinite(occupiedByRaw)
        ? String(occupiedByRaw)
        : undefined;

  const occupied =
    obj.occupied === true ||
    obj.is_occupied === true ||
    Boolean(occupiedById) ||
    statusStr === 'occupied' ||
    statusStr === 'checked_in' ||
    (obj.guest !== undefined && obj.guest !== null && String(obj.guest).trim() !== '' && statusStr !== 'vacant' && statusStr !== 'dirty' && statusStr !== 'clean');

  let clean = true;
  if (typeof obj.clean === 'boolean') {
    clean = obj.clean;
  } else if (typeof obj.is_clean === 'boolean') {
    clean = obj.is_clean;
  } else if (typeof obj.dirty === 'boolean') {
    clean = !obj.dirty;
  } else if (
    cleanStr === 'dirty' ||
    cleanStr === 'needs_cleaning' ||
    cleanStr === 'unclean' ||
    statusStr === 'dirty' ||
    cleaning
  ) {
    clean = false;
  }

  const repairing =
    obj.repairing === true ||
    obj.under_repair === true ||
    obj.in_maintenance === true ||
    obj.technician_inside === true ||
    obj.repair_inside === true ||
    statusStr === 'repairing' ||
    statusStr === 'maintenance';

  const outOfOrder =
    obj.out_of_order === true ||
    obj.outOfOrder === true ||
    obj.unavailable === true ||
    statusStr === 'out_of_order';

  const needsRepair =
    obj.needs_repair === true ||
    obj.broken === true ||
    obj.maintenance_required === true ||
    (typeof obj.issue === 'string' && obj.issue.trim().length > 0);

  const apiMeta = extractRoomAttributes(obj);

  return {
    room,
    floor:
      typeof obj.floor === 'number' && Number.isFinite(obj.floor)
        ? obj.floor
        : topology.floor,
    numberOnFloor: topology.numberOnFloor,
    type: obj.type ? normalizeRoomType(obj.type) : topology.type,
    sizeRank: topology.sizeRank,
    occupied,
    clean,
    cleaning,
    repairing,
    needsRepair,
    outOfOrder,
    noticeRestricted: false,
    currentBookingId:
      occupiedById ?? pickString(obj, ['booking_id', 'bookingId', 'current_booking_id']),
    currentGuestName: pickString(obj, ['guest_name', 'guestName', 'guest']),
    repairIssue: pickString(obj, ['issue', 'repair_issue', 'fault', 'maintenance_issue']),
    dirtySince: pickString(obj, ['dirty_since', 'dirtySince', 'checkout_time']),
    cleaningStartedAt: pickString(obj, ['cleaning_started_at', 'cleaningStartedAt']),
    repairStartedAt: pickString(obj, ['repair_started_at', 'repairStartedAt']),
    apiMeta,
    raw: obj,
  };
}

function extractRoomAttributes(obj: Record<string, unknown>): RoomAttributes {
  const attrs: Record<string, string | number | boolean | null> = {};
  const metaKeys = [
    'accessible',
    'step_free',
    'quiet',
    'corner',
    'view',
    'near_elevator',
    'away_from_elevator',
    'features',
    'notes',
    'attributes',
    'amenities',
    'description',
  ];

  for (const k of metaKeys) {
    if (obj[k] !== undefined && obj[k] !== null) {
      const val = obj[k];
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        attrs[k] = val;
      } else if (Array.isArray(val)) {
        attrs[k] = val.map((x) => String(x)).join(', ');
      }
    }
  }

  const combinedText = Object.values(attrs)
    .filter((v) => typeof v === 'string')
    .join(' ')
    .toLowerCase();

  return {
    attributes: attrs,
    isCorner:
      typeof obj.corner === 'boolean'
        ? obj.corner
        : combinedText.includes('corner')
          ? true
          : undefined,
    isQuiet:
      typeof obj.quiet === 'boolean'
        ? obj.quiet
        : combinedText.includes('quiet')
          ? true
          : combinedText.includes('noisy')
            ? false
            : undefined,
    nearElevator:
      typeof obj.near_elevator === 'boolean'
        ? obj.near_elevator
        : combinedText.includes('near elevator') || combinedText.includes('near lift')
          ? true
          : undefined,
    awayFromElevator:
      typeof obj.away_from_elevator === 'boolean'
        ? obj.away_from_elevator
        : combinedText.includes('away from elevator') || combinedText.includes('away from lift')
          ? true
          : undefined,
    rawNotes: pickString(obj, ['notes', 'description']),
  };
}

export function normalizeBookingsResponse(
  payload: Record<string, unknown>,
  hotelTime: string | null
): BookingState[] {
  const list = extractArray(payload, ['bookings', 'items', 'data']);
  return list
    .map((item) => normalizeBookingRecord(item, 'report', hotelTime))
    .filter((b): b is BookingState => b !== null);
}

export function normalizeBookingRecord(
  raw: unknown,
  source: 'report' | 'event',
  hotelTime: string | null
): BookingState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const idRaw = obj.booking_id ?? obj.bookingId ?? obj.id;
  if (idRaw === undefined || idRaw === null || String(idRaw).trim() === '') {
    return null;
  }
  const bookingId = String(idRaw).trim();
  const guestName =
    pickString(obj, ['guest_name', 'guestName', 'guest', 'name']) ?? `Guest ${bookingId}`;

  const adultsRaw = Number(obj.adults);
  const hasAdults = obj.adults !== undefined && Number.isFinite(adultsRaw) && adultsRaw > 0;
  const childrenRaw = Number(obj.children ?? 0);
  const childrenCount = Number.isFinite(childrenRaw) && childrenRaw > 0 ? Math.round(childrenRaw) : 0;
  const explicitParty = obj.party_size ?? obj.guests ?? obj.occupancy ?? obj.people;
  const partyRaw =
    explicitParty !== undefined
      ? Number(explicitParty)
      : hasAdults
        ? Math.round(adultsRaw) + childrenCount
        : 1 + childrenCount;
  const partySize = Number.isFinite(partyRaw) && partyRaw > 0 ? Math.round(partyRaw) : 1;

  const rawType = obj.room_type ?? obj.roomType ?? obj.type ?? obj.requested_type ?? obj.category;
  const requestedType = rawType
    ? normalizeRoomType(rawType)
    : inferTypeFromPartySize(partySize);

  const comment =
    pickString(obj, ['comment', 'comments', 'notes', 'special_requests', 'requests', 'request']) ??
    '';

  const status = normalizeBookingStatus(obj.status ?? obj.state);
  const requirements = parseBookingCommentDeterministic(comment, requestedType);
  if (obj.step_free === true || obj.stepFree === true || obj.accessible === true) {
    requirements.stepFreeRequired = true;
    if (!requirements.notes.some((n) => /step-free/i.test(n))) {
      requirements.notes.unshift('Mandatory step-free access: Floor 1 only (booking field)');
    }
  }

  return {
    bookingId,
    guestName,
    requestedType,
    partySize,
    checkInDate: pickString(obj, ['check_in', 'checkIn', 'checkin', 'arrival_date']),
    checkOutDate: pickString(obj, ['check_out', 'checkOut', 'checkout', 'departure_date']),
    expectedArrival: pickString(obj, ['expected_arrival', 'arrival_time', 'eta', 'arrives_at']),
    arrivedAt: pickString(obj, ['arrived_at', 'arrivedAt']),
    assignedRoom: pickString(obj, ['room', 'assigned_room', 'assignedRoom']),
    status,
    comment,
    requirements,
    lastUpdatedAt: hotelTime ?? undefined,
    lastUpdatedSource: source,
    raw: obj,
  };
}

function normalizeBookingStatus(raw: unknown): BookingStatus {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s.includes('cancel')) return 'cancelled';
  if (s.includes('check_out') || s.includes('checked_out') || s.includes('depart')) {
    return 'checked_out';
  }
  if (s.includes('check_in') || s.includes('checked_in') || s.includes('in_house') || s.includes('seated')) {
    return 'checked_in';
  }
  if (s.includes('arriv') || s.includes('waiting')) return 'arrived';
  if (s.includes('left') || s.includes('no_show') || s.includes('walked')) return 'left';
  return 'confirmed';
}

export function normalizeEventsPage(
  payload: Record<string, unknown>,
  requestedAfter: string | number,
  hotelTime: string | null
): EventsPageResult {
  const rawList = extractArray(payload, ['events', 'items', 'data']);
  const events: NormalizedEvent[] = [];
  rawList.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const obj = item as Record<string, unknown>;
    const type = String(obj.type ?? obj.event ?? obj.event_type ?? 'unknown')
      .trim()
      .toLowerCase();
    const eventTime =
      extractHotelTime(obj) ??
      pickString(obj, ['occurred_at', 'occurredAt', 'timestamp', 'created_at', 'at']) ??
      hotelTime ??
      '';
    const cursorVal =
      typeof obj.seq === 'number' || typeof obj.seq === 'string'
        ? obj.seq
        : typeof obj.cursor === 'number' || typeof obj.cursor === 'string'
          ? obj.cursor
          : typeof obj.id === 'number' || typeof obj.id === 'string'
            ? obj.id
            : undefined;
    const nestedData =
      obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
        ? (obj.data as Record<string, unknown>)
        : obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)
          ? (obj.payload as Record<string, unknown>)
          : {};
    const mergedPayload: Record<string, unknown> = { ...obj, ...nestedData };
    const id = String(
      obj.event_id ?? obj.eventId ?? obj.id ?? obj.seq ?? `${type}-${eventTime}-${idx}`
    );
    events.push({
      id,
      ...(cursorVal !== undefined ? { cursor: cursorVal } : {}),
      type,
      hotelTime: eventTime,
      payload: mergedPayload,
    });
  });

  let nextCursor: string | number = requestedAfter;
  const apiNextCursor =
    payload.next ??
    payload.next_cursor ??
    payload.nextCursor ??
    payload.cursor ??
    payload.last_id ??
    payload.after;

  if (
    apiNextCursor !== undefined &&
    apiNextCursor !== null &&
    String(apiNextCursor) !== ''
  ) {
    nextCursor = apiNextCursor as string | number;
  } else if (events.length > 0) {
    const last = events[events.length - 1];
    if (last.cursor !== undefined) {
      nextCursor = last.cursor;
    } else if (typeof requestedAfter === 'number') {
      nextCursor = requestedAfter + events.length;
    }
  }

  const hasMore =
    payload.has_more === true ||
    payload.hasMore === true ||
    payload.more === true ||
    (events.length > 0 &&
      apiNextCursor !== undefined &&
      apiNextCursor !== null &&
      String(apiNextCursor) !== String(requestedAfter) &&
      payload.has_more !== false &&
      payload.hasMore !== false);

  return {
    hotelTime,
    events,
    nextCursor,
    hasMore,
    raw: payload,
  };
}

function extractArray(
  payload: Record<string, unknown>,
  keys: string[]
): unknown[] {
  for (const k of keys) {
    if (Array.isArray(payload[k])) {
      return payload[k] as unknown[];
    }
  }
  return [];
}

function pickString(
  obj: Record<string, unknown>,
  keys: string[]
): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return undefined;
}
