import { deriveRoomTopology } from '../src/shared/rules.ts';
import { addHotelMinutes, diffHotelMinutes, parseHotelTime } from '../src/shared/time.ts';
import { MessageTopic, RoomType } from '../src/shared/types.ts';

function parseHotelMinutes(raw: string | null | undefined): number | null {
  return parseHotelTime(raw).minutesOfDay;
}

function formatHotelClock(mins: number): string {
  const wrapped = ((mins % 1440) + 1440) % 1440;
  const hh = String(Math.floor(wrapped / 60)).padStart(2, '0');
  const mm = String(wrapped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

export interface SimRoom {
  room: string;
  floor: number;
  type: RoomType;
  sizeRank: 1 | 2 | 3;
  step_free: boolean;
  occupied_by: string | null;
  clean: boolean;
  cleaner_inside: boolean;
  cleaning_until: string | null;
  repairing: boolean;
  repair_until: string | null;
  out_of_order: boolean;
  needs_repair: boolean;
  repair_issue?: string;
}

export interface SimBooking {
  booking_id: string;
  guest_name: string;
  room_type: RoomType;
  party_size: number;
  children?: number;
  step_free?: boolean;
  comment: string;
  status: 'expected' | 'arrived' | 'in_house' | 'checked_out' | 'cancelled';
  assigned_room: string | null;
  arrived_at?: string;
  checked_out_at?: string;
  // Ground-truth expectations for strict state-based evaluation
  expectedConstraints?: {
    minFloor?: number;
    maxFloor?: number;
    requiredFloor?: number;
    allowedFloors?: number[];
    excludedFloors?: number[];
    minRoomType?: RoomType;
    stepFree?: boolean;
    avoidRooms?: string[];
  };
}

export interface SimMessage {
  message_id: string;
  booking_id?: string;
  room?: string;
  guest_name?: string;
  text: string;
  received_at: string;
  expectedTopics?: MessageTopic[];
  expectedEscalate?: boolean;
  isSafety?: boolean;
  isRefund?: boolean;
  hasRepairRoom?: string;
  replies: Array<{
    text: string;
    topic: string;
    escalate: boolean;
    at: string;
  }>;
}

export interface SimNoticeCheck {
  notice_id: string;
  text: string;
  issued_at: string;
  deadline: string;
  required_rooms: string[];
  require_vacant?: boolean;
  require_clean?: boolean;
  require_repaired?: boolean;
  checked?: boolean;
  passed?: boolean;
  failure_reason?: string;
}

export interface SimScheduledEvent {
  at: string; // HH:MM
  type:
    | 'booking.created'
    | 'booking.changed'
    | 'booking.cancelled'
    | 'guest.arrived'
    | 'guest.checked_out'
    | 'message.received'
    | 'notice'
    | 'room.dirty'
    | 'room.broken';
  payload: Record<string, unknown>;
  fired?: boolean;
}

export interface SimViolations {
  occupiedRoomAssignments: string[];
  downgrades: string[];
  accessibilityViolations: string[];
  mandatoryFloorViolations: string[];
  avoidedRoomViolations: string[];
  missedArrivalDeadlines: string[];
  cleaningOccupiedRooms: string[];
  staffCapacityViolations: string[];
  duplicateGuestReplies: string[];
  incorrectRefundPromises: string[];
  incorrectEscalations: string[];
  wrongMessageTopics: string[];
  missedMessageSlas: string[];
  overdueCleanings: string[];
  overdueRepairs: string[];
  noticeDeadlineFailures: string[];
  rateLimitViolations: string[];
}

export interface SimFaultOptions {
  /** Force POST /assign to return HTTP 200 without updating GET /rooms (tests readback rejection) */
  dropAssignWritesCount?: number;
  /** Transient HTTP 500 errors on specified path prefix */
  transientErrors?: Array<{ method: string; pathIncludes: string; status: number; body: string; remaining: number }>;
  /** Inject HTTP 409 cleaner busy response */
  cleanerBusyOnceRoom?: string;
  /** Return HTTP 410 once day finishes */
  return410WhenFinished?: boolean;
  /** Page size for GET /bookings */
  bookingsPageSize?: number;
  /** Enforce real rate-limit window check */
  rateLimitMaxPerSec?: number;
  /** Mark rooms with delayed occupied_by readback after assign */
  delayAssignReadbackPolls?: number;
}

export class HotelApiSimulator {
  public hotelTime = '06:00';
  public dayStatus: 'running' | 'finished' = 'running';
  public sessionId = 'sim-session-1';
  public rooms = new Map<string, SimRoom>();
  public bookings = new Map<string, SimBooking>();
  public messages = new Map<string, SimMessage>();
  public notices: SimNoticeCheck[] = [];
  public scheduledEvents: SimScheduledEvent[] = [];
  public events: Array<{ seq: number; event_id: string; type: string; occurred_at: string; payload: Record<string, unknown> }> = [];
  public faults: SimFaultOptions;
  public requestTimestamps: number[] = [];
  public requestLog: Array<{ method: string; path: string; status: number; at: string }> = [];
  public violations: SimViolations = {
    occupiedRoomAssignments: [],
    downgrades: [],
    accessibilityViolations: [],
    mandatoryFloorViolations: [],
    avoidedRoomViolations: [],
    missedArrivalDeadlines: [],
    cleaningOccupiedRooms: [],
    staffCapacityViolations: [],
    duplicateGuestReplies: [],
    incorrectRefundPromises: [],
    incorrectEscalations: [],
    wrongMessageTopics: [],
    missedMessageSlas: [],
    overdueCleanings: [],
    overdueRepairs: [],
    noticeDeadlineFailures: [],
    rateLimitViolations: [],
  };

  private nextSeq = 1;
  private dirtySince = new Map<string, string>();
  private repairNeededSince = new Map<string, string>();
  private assignedAt = new Map<string, string>();
  private pendingReadback = new Map<string, { bookingId: string; pollsLeft: number }>();
  private cleanerBusyFired = false;

  // Counters for scoring-aligned report
  public stats = {
    arrivalsTotal: 0,
    arrivalsAssignedOnTime: 0,
    commentsEvaluated: 0,
    commentsPassed: 0,
    cleaningsTotal: 0,
    cleaningsOnTime: 0,
    messagesTotal: 0,
    messagesPassed: 0,
    repairsTotal: 0,
    repairsOnTime: 0,
    noticesTotal: 0,
    noticesPassed: 0,
    maxRequestsIn1Sec: 0,
    totalApiRequests: 0,
    totalPostAssigns: 0,
    totalPostCleans: 0,
    totalPostRepairs: 0,
    totalPostReplies: 0,
  };

  constructor(options?: { startTime?: string; sessionId?: string; faults?: SimFaultOptions }) {
    this.hotelTime = options?.startTime ?? '06:00';
    this.sessionId = options?.sessionId ?? 'sim-session-1';
    this.faults = options?.faults ?? {};
    this.seedDefaultRooms();
  }

  private seedDefaultRooms(): void {
    this.rooms.clear();
    for (let floor = 1; floor <= 4; floor++) {
      for (let num = 1; num <= 5; num++) {
        const room = `${floor}0${num}`;
        const topo = deriveRoomTopology(room);
        this.rooms.set(room, {
          room,
          floor: topo.floor,
          type: topo.type,
          sizeRank: topo.sizeRank,
          step_free: floor === 1,
          occupied_by: null,
          clean: true,
          cleaner_inside: false,
          cleaning_until: null,
          repairing: false,
          repair_until: null,
          out_of_order: false,
          needs_repair: false,
        });
      }
    }
  }

  public addBooking(booking: SimBooking): void {
    this.bookings.set(booking.booking_id, { ...booking });
    if (booking.assigned_room) {
      const rm = this.rooms.get(booking.assigned_room);
      if (rm) {
        rm.occupied_by = booking.booking_id;
        rm.clean = true;
      }
    }
  }

  public scheduleEvent(evt: SimScheduledEvent): void {
    this.scheduledEvents.push(evt);
    this.scheduledEvents.sort((a, b) => (parseHotelMinutes(a.at) ?? 0) - (parseHotelMinutes(b.at) ?? 0));
  }

  public addNoticeCheck(check: SimNoticeCheck): void {
    this.notices.push(check);
    this.stats.noticesTotal += 1;
  }

  public emitEvent(type: string, payload: Record<string, unknown>, occurredAt?: string): void {
    const seq = this.nextSeq++;
    this.events.push({
      seq,
      event_id: `evt-${seq}`,
      type,
      occurred_at: occurredAt ?? this.hotelTime,
      payload,
    });
  }

  /**
   * Advances simulated hotel clock and fires scheduled events, finishes cleans/repairs,
   * and audits SLA / notice deadlines strictly against real simulator state.
   */
  public advanceTo(nextTime: string): void {
    const targetMins = parseHotelMinutes(nextTime);
    const curMins = parseHotelMinutes(this.hotelTime);
    if (targetMins === null || curMins === null) return;

    // Step in 1-minute increments so deadlines and completions fire in exact causal order
    for (let m = curMins; m <= targetMins; m++) {
      this.hotelTime = formatHotelClock(m);

      // Complete cleaning jobs
      for (const rm of this.rooms.values()) {
        if (rm.cleaner_inside && rm.cleaning_until && (parseHotelMinutes(rm.cleaning_until) ?? 9999) <= m) {
          rm.cleaner_inside = false;
          rm.cleaning_until = null;
          rm.clean = true;
          const dirtyAt = this.dirtySince.get(rm.room);
          this.dirtySince.delete(rm.room);
          this.stats.cleaningsTotal += 1;
          if (!dirtyAt || (diffHotelMinutes(dirtyAt, this.hotelTime) ?? 0) <= 240) {
            this.stats.cleaningsOnTime += 1;
          } else {
            this.violations.overdueCleanings.push(`Room ${rm.room} finished cleaning at ${this.hotelTime} (dirty since ${dirtyAt})`);
          }
          this.emitEvent('cleaning.finished', { room: rm.room }, this.hotelTime);
        }

        if (rm.repairing && rm.repair_until && (parseHotelMinutes(rm.repair_until) ?? 9999) <= m) {
          rm.repairing = false;
          rm.repair_until = null;
          rm.needs_repair = false;
          rm.out_of_order = false;
          rm.repair_issue = undefined;
          this.emitEvent('repair.finished', { room: rm.room }, this.hotelTime);
        }
      }

      // Fire scheduled events due at this exact minute
      for (const se of this.scheduledEvents) {
        if (se.fired) continue;
        const seMins = parseHotelMinutes(se.at);
        if (seMins !== null && seMins <= m) {
          se.fired = true;
          this.applyScheduledEvent(se);
        }
      }

      // Audit notice deadlines at exact deadline minute
      for (const nc of this.notices) {
        if (nc.checked) continue;
        const dlMins = parseHotelMinutes(nc.deadline);
        if (dlMins !== null && dlMins === m) {
          this.evaluateNoticeDeadline(nc);
        }
      }

      // Audit arrival 30-minute waiting deadlines
      for (const bk of this.bookings.values()) {
        if (bk.status === 'arrived' && bk.arrived_at && !bk.assigned_room) {
          const waited = diffHotelMinutes(bk.arrived_at, this.hotelTime) ?? 0;
          if (waited > 30) {
            const msg = `Booking ${bk.booking_id} (${bk.guest_name}) waited >30m (arrived ${bk.arrived_at}, current ${this.hotelTime})`;
            if (!this.violations.missedArrivalDeadlines.includes(msg)) {
              this.violations.missedArrivalDeadlines.push(msg);
            }
            bk.status = 'cancelled'; // guest walked away!
          }
        }
      }
    }

    if (targetMins >= parseHotelMinutes('22:00')!) {
      // Evaluate any remaining unchecked notices
      for (const nc of this.notices) {
        if (!nc.checked) this.evaluateNoticeDeadline(nc);
      }
      // Audit unreplied messages and unfinished repairs/cleanings
      for (const msg of this.messages.values()) {
        if (msg.replies.length === 0) {
          const sla = msg.isSafety ? 30 : 120;
          const elapsed = diffHotelMinutes(msg.received_at, this.hotelTime) ?? 0;
          if (elapsed >= sla) {
            this.violations.missedMessageSlas.push(`Message ${msg.message_id} unreplied after ${elapsed}m (SLA ${sla}m)`);
          }
        }
      }
      for (const [roomId, since] of this.dirtySince.entries()) {
        const rm = this.rooms.get(roomId);
        if (rm && !rm.clean) {
          const elapsed = diffHotelMinutes(since, this.hotelTime) ?? 0;
          if (elapsed > 240) {
            this.violations.overdueCleanings.push(`Room ${roomId} still dirty after ${elapsed}m (dirty since ${since})`);
          }
        }
      }
      for (const [roomId, since] of this.repairNeededSince.entries()) {
        const rm = this.rooms.get(roomId);
        if (rm && rm.needs_repair && !rm.repairing) {
          const elapsed = diffHotelMinutes(since, this.hotelTime) ?? 0;
          if (elapsed > 120) {
            this.violations.overdueRepairs.push(`Room ${roomId} repair not dispatched after ${elapsed}m (reported ${since})`);
          }
        }
      }
    }
  }

  private applyScheduledEvent(se: SimScheduledEvent): void {
    const p = se.payload;
    switch (se.type) {
      case 'booking.created': {
        const b = p as unknown as SimBooking;
        this.bookings.set(b.booking_id, {
          ...b,
          status: b.status ?? 'expected',
          assigned_room: b.assigned_room ?? null,
          comment: b.comment ?? '',
        });
        this.emitEvent('booking.created', { booking: { ...b } }, se.at);
        break;
      }
      case 'booking.changed': {
        const bid = String(p.booking_id ?? '');
        const existing = this.bookings.get(bid);
        if (existing) {
          if (typeof p.comment === 'string') existing.comment = p.comment;
          if (typeof p.room_type === 'string') existing.room_type = p.room_type as RoomType;
          if (typeof p.party_size === 'number') existing.party_size = p.party_size;
          if (typeof p.children === 'number') existing.children = p.children;
          if (typeof p.step_free === 'boolean') existing.step_free = p.step_free;
        }
        this.emitEvent('booking.changed', { ...p }, se.at);
        break;
      }
      case 'booking.cancelled': {
        const bid = String(p.booking_id ?? '');
        const existing = this.bookings.get(bid);
        if (existing) {
          existing.status = 'cancelled';
          if (existing.assigned_room) {
            const rm = this.rooms.get(existing.assigned_room);
            if (rm && rm.occupied_by === bid) {
              rm.occupied_by = null;
            }
          }
        }
        this.emitEvent('booking.cancelled', { booking_id: bid }, se.at);
        break;
      }
      case 'guest.arrived': {
        const bid = String(p.booking_id ?? '');
        const existing = this.bookings.get(bid);
        if (existing && existing.status !== 'cancelled' && existing.status !== 'in_house') {
          existing.status = 'arrived';
          existing.arrived_at = se.at;
          this.stats.arrivalsTotal += 1;
        }
        this.emitEvent('guest.arrived', { booking_id: bid, ...p }, se.at);
        break;
      }
      case 'guest.checked_out': {
        const roomId = String(p.room ?? '');
        const rm = this.rooms.get(roomId);
        let bid = p.booking_id ? String(p.booking_id) : undefined;
        if (rm) {
          bid = bid ?? rm.occupied_by ?? undefined;
          rm.occupied_by = null;
          rm.clean = false;
          this.dirtySince.set(roomId, se.at);
        }
        if (bid) {
          const bk = this.bookings.get(bid);
          if (bk) {
            bk.status = 'checked_out';
            bk.checked_out_at = se.at;
          }
        }
        this.emitEvent('guest.checked_out', { room: roomId, booking_id: bid }, se.at);
        break;
      }
      case 'message.received': {
        const msgId = String(p.message_id ?? `msg-${this.nextSeq}`);
        const msg: SimMessage = {
          message_id: msgId,
          booking_id: p.booking_id ? String(p.booking_id) : undefined,
          room: p.room ? String(p.room) : undefined,
          guest_name: p.guest_name ? String(p.guest_name) : undefined,
          text: String(p.text ?? ''),
          received_at: se.at,
          expectedTopics: p.expectedTopics as MessageTopic[] | undefined,
          expectedEscalate: p.expectedEscalate as boolean | undefined,
          isSafety: Boolean(p.isSafety),
          isRefund: Boolean(p.isRefund),
          hasRepairRoom: p.hasRepairRoom ? String(p.hasRepairRoom) : undefined,
          replies: [],
        };
        this.messages.set(msgId, msg);
        this.stats.messagesTotal += 1;
        if (msg.hasRepairRoom) {
          const rm = this.rooms.get(msg.hasRepairRoom);
          if (rm) {
            rm.needs_repair = true;
            rm.repair_issue = msg.text;
            this.repairNeededSince.set(rm.room, se.at);
            this.stats.repairsTotal += 1;
          }
        }
        this.emitEvent(
          'message.received',
          {
            message_id: msg.message_id,
            booking_id: msg.booking_id,
            room: msg.room,
            guest_name: msg.guest_name,
            text: msg.text,
          },
          se.at
        );
        break;
      }
      case 'notice': {
        this.emitEvent(
          'notice',
          {
            notice_id: p.notice_id ?? `notice-${this.nextSeq}`,
            text: p.text,
            deadline: p.deadline,
          },
          se.at
        );
        break;
      }
      case 'room.dirty': {
        const roomId = String(p.room ?? '');
        const rm = this.rooms.get(roomId);
        if (rm) {
          rm.clean = false;
          this.dirtySince.set(roomId, se.at);
        }
        break;
      }
      case 'room.broken': {
        const roomId = String(p.room ?? '');
        const rm = this.rooms.get(roomId);
        if (rm) {
          rm.needs_repair = true;
          rm.out_of_order = Boolean(p.out_of_order ?? false);
          rm.repair_issue = String(p.issue ?? 'Maintenance needed');
          this.repairNeededSince.set(roomId, se.at);
          this.stats.repairsTotal += 1;
        }
        break;
      }
    }
  }

  private evaluateNoticeDeadline(nc: SimNoticeCheck): void {
    nc.checked = true;
    const failures: string[] = [];
    for (const roomId of nc.required_rooms) {
      const rm = this.rooms.get(roomId);
      if (!rm) {
        failures.push(`Room ${roomId} missing`);
        continue;
      }
      if (nc.require_vacant && rm.occupied_by !== null) {
        failures.push(`Room ${roomId} still occupied by ${rm.occupied_by}`);
      }
      if (nc.require_clean && (!rm.clean || rm.cleaner_inside)) {
        failures.push(`Room ${roomId} not clean (clean=${rm.clean}, cleaning=${rm.cleaner_inside})`);
      }
      if (nc.require_repaired && (rm.needs_repair || rm.repairing || rm.out_of_order)) {
        failures.push(`Room ${roomId} not repaired (needs_repair=${rm.needs_repair}, repairing=${rm.repairing})`);
      }
    }
    if (failures.length === 0) {
      nc.passed = true;
      this.stats.noticesPassed += 1;
    } else {
      nc.passed = false;
      nc.failure_reason = failures.join('; ');
      this.violations.noticeDeadlineFailures.push(
        `Notice ${nc.notice_id} missed deadline ${nc.deadline}: ${nc.failure_reason}`
      );
    }
  }

  private recordRequest(method: string, path: string, status: number): void {
    const now = Date.now();
    this.requestTimestamps.push(now);
    const cutoff = now - 1000;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0] < cutoff) {
      this.requestTimestamps.shift();
    }
    const rps = this.requestTimestamps.length;
    if (rps > this.stats.maxRequestsIn1Sec) {
      this.stats.maxRequestsIn1Sec = rps;
    }
    const limit = this.faults.rateLimitMaxPerSec ?? 5;
    if (rps >= limit) {
      this.violations.rateLimitViolations.push(`Observed ${rps} req/sec (>= ${limit}) at ${method} ${path}`);
    }
    this.stats.totalApiRequests += 1;
    this.requestLog.push({ method, path, status, at: this.hotelTime });
  }

  public createFetch(): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(urlStr);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace(/^\/api\/hotel\/v1/, '') || '/';
      const jsonResp = (status: number, body: unknown) => {
        this.recordRequest(method, path, status);
        return new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      // Auth check
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ??
        (init?.headers instanceof Headers ? init.headers.get('Authorization') : '');
      if (!auth || !auth.startsWith('Bearer ')) {
        return jsonResp(401, { error: 'Unauthorized' });
      }

      // Fault injection: transient errors
      if (this.faults.transientErrors) {
        for (const te of this.faults.transientErrors) {
          if (te.remaining > 0 && te.method === method && path.includes(te.pathIncludes)) {
            te.remaining -= 1;
            return jsonResp(te.status, { error: te.body });
          }
        }
      }

      // Finished day 410 simulation
      if (this.dayStatus === 'finished' && this.faults.return410WhenFinished && method === 'POST') {
        return jsonResp(410, { error: 'hotel day is over' });
      }

      // GET /status
      if (method === 'GET' && path === '/status') {
        return jsonResp(200, {
          session_id: this.sessionId,
          hotel_time: this.hotelTime,
          running: this.dayStatus === 'running',
          status: this.dayStatus,
        });
      }

      // GET /rooms
      if (method === 'GET' && path === '/rooms') {
        // Decrement any delayed readback timers
        for (const [roomId, rb] of this.pendingReadback.entries()) {
          rb.pollsLeft -= 1;
          if (rb.pollsLeft <= 0) {
            const rm = this.rooms.get(roomId);
            if (rm) rm.occupied_by = rb.bookingId;
            this.pendingReadback.delete(roomId);
          }
        }
        return jsonResp(200, {
          hotel_time: this.hotelTime,
          rooms: [...this.rooms.values()].map((r) => ({
            room: r.room,
            type: r.type,
            floor: r.floor,
            step_free: r.step_free,
            occupied_by: r.occupied_by,
            clean: r.clean,
            cleaner_inside: r.cleaner_inside,
            repairing: r.repairing,
            out_of_order: r.out_of_order,
          })),
        });
      }

      // GET /bookings
      if (method === 'GET' && path === '/bookings') {
        const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));
        const pageSize = this.faults.bookingsPageSize ?? 50;
        const all = [...this.bookings.values()];
        const pages = Math.max(1, Math.ceil(all.length / pageSize));
        const slice = all.slice((page - 1) * pageSize, page * pageSize);
        return jsonResp(200, {
          hotel_time: this.hotelTime,
          page,
          pages,
          total: all.length,
          bookings: slice.map((b) => ({
            booking_id: b.booking_id,
            guest_name: b.guest_name,
            room_type: b.room_type,
            party_size: b.party_size,
            children: b.children ?? 0,
            step_free: Boolean(b.step_free),
            comment: b.comment,
            status: b.status,
            room: b.assigned_room,
            arrived_at: b.arrived_at,
          })),
        });
      }

      // GET /events
      if (method === 'GET' && path === '/events') {
        const after = Number(url.searchParams.get('after') ?? 0);
        const filtered = this.events.filter((e) => e.seq > after);
        const next = filtered.length > 0 ? filtered[filtered.length - 1].seq : after;
        return jsonResp(200, {
          hotel_time: this.hotelTime,
          events: filtered.map((e) => ({
            event_id: e.event_id,
            seq: e.seq,
            type: e.type,
            occurred_at: e.occurred_at,
            ...e.payload,
          })),
          next,
          has_more: false,
        });
      }

      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      // POST /assign
      if (method === 'POST' && path === '/assign') {
        this.stats.totalPostAssigns += 1;
        const bookingId = String(body.booking_id ?? '');
        const roomId = String(body.room ?? '');
        const bk = this.bookings.get(bookingId);
        const rm = this.rooms.get(roomId);
        if (!bk || !rm) return jsonResp(404, { error: 'Booking or room not found' });

        // Drop write fault (tests readback verification!)
        if ((this.faults.dropAssignWritesCount ?? 0) > 0) {
          this.faults.dropAssignWritesCount! -= 1;
          return jsonResp(200, { ok: true, hotel_time: this.hotelTime });
        }

        // Strict violation audits
        if (rm.occupied_by && rm.occupied_by !== bookingId) {
          this.violations.occupiedRoomAssignments.push(
            `Assigned ${bookingId} (${bk.guest_name}) to OCCUPIED room ${roomId} (occupied by ${rm.occupied_by}) at ${this.hotelTime}`
          );
          return jsonResp(409, { error: `Room ${roomId} is already occupied` });
        }

        if (!rm.clean || rm.cleaner_inside) {
          return jsonResp(409, { error: `Room ${roomId} is not ready/clean` });
        }

        // Check room size downgrade
        const reqRank = Math.max(
          sizeRankOf(bk.room_type),
          bk.party_size + (bk.children ?? 0) >= 3 ? 3 : bk.party_size === 2 ? 2 : 1,
          bk.expectedConstraints?.minRoomType ? sizeRankOf(bk.expectedConstraints.minRoomType) : 1
        );
        if (rm.sizeRank < reqRank) {
          this.violations.downgrades.push(
            `Downgrade: ${bookingId} (${bk.guest_name}) required rank ${reqRank} but got ${rm.room} (${rm.type}, rank ${rm.sizeRank})`
          );
        }

        // Check accessibility
        if ((bk.step_free || bk.expectedConstraints?.stepFree) && !rm.step_free) {
          this.violations.accessibilityViolations.push(
            `Step-free violation: ${bookingId} (${bk.guest_name}) placed in ${rm.room} (floor ${rm.floor})`
          );
        }

        // Check mandatory floor constraints
        const ec = bk.expectedConstraints;
        if (ec) {
          if (ec.requiredFloor !== undefined && rm.floor !== ec.requiredFloor) {
            this.violations.mandatoryFloorViolations.push(
              `${bookingId} (${bk.guest_name}) required floor ${ec.requiredFloor}, got ${rm.room} (floor ${rm.floor})`
            );
          }
          if (ec.minFloor !== undefined && rm.floor < ec.minFloor) {
            this.violations.mandatoryFloorViolations.push(
              `${bookingId} (${bk.guest_name}) required floor >= ${ec.minFloor}, got ${rm.room} (floor ${rm.floor})`
            );
          }
          if (ec.maxFloor !== undefined && rm.floor > ec.maxFloor) {
            this.violations.mandatoryFloorViolations.push(
              `${bookingId} (${bk.guest_name}) required floor <= ${ec.maxFloor}, got ${rm.room} (floor ${rm.floor})`
            );
          }
          if (ec.allowedFloors && !ec.allowedFloors.includes(rm.floor)) {
            this.violations.mandatoryFloorViolations.push(
              `${bookingId} (${bk.guest_name}) allowed floors [${ec.allowedFloors}], got ${rm.room} (floor ${rm.floor})`
            );
          }
          if (ec.excludedFloors && ec.excludedFloors.includes(rm.floor)) {
            this.violations.mandatoryFloorViolations.push(
              `${bookingId} (${bk.guest_name}) excluded floor ${rm.floor}, got ${rm.room}`
            );
          }
          if (ec.avoidRooms && ec.avoidRooms.includes(rm.room)) {
            this.violations.avoidedRoomViolations.push(
              `${bookingId} (${bk.guest_name}) avoided room ${rm.room}`
            );
          }
        }

        // If relocating an already checked-in guest, vacate their old room!
        if (bk.assigned_room && bk.assigned_room !== roomId) {
          const oldRm = this.rooms.get(bk.assigned_room);
          if (oldRm && oldRm.occupied_by === bookingId) {
            oldRm.occupied_by = null;
            oldRm.clean = false; // vacated room needs turnover clean
            this.dirtySince.set(oldRm.room, this.hotelTime);
          }
        }

        const wasUnassigned = !bk.assigned_room;
        if (bk.arrived_at && wasUnassigned) {
          const waited = diffHotelMinutes(bk.arrived_at, this.hotelTime) ?? 0;
          if (waited <= 30) {
            this.stats.arrivalsAssignedOnTime += 1;
          } else {
            this.violations.missedArrivalDeadlines.push(
              `${bookingId} (${bk.guest_name}) assigned after ${waited}m (>30m SLA)`
            );
          }
        }

        if (bk.comment.trim() || ec) {
          this.stats.commentsEvaluated += 1;
          const hasFloorErr = this.violations.mandatoryFloorViolations.some((v) => v.startsWith(bookingId));
          const hasStepErr = this.violations.accessibilityViolations.some((v) => v.includes(bookingId));
          const hasDownErr = this.violations.downgrades.some((v) => v.includes(bookingId));
          if (!hasFloorErr && !hasStepErr && !hasDownErr) {
            this.stats.commentsPassed += 1;
          }
        }

        bk.assigned_room = roomId;
        bk.status = 'in_house';
        this.assignedAt.set(bookingId, this.hotelTime);

        if ((this.faults.delayAssignReadbackPolls ?? 0) > 0) {
          this.pendingReadback.set(roomId, {
            bookingId,
            pollsLeft: this.faults.delayAssignReadbackPolls!,
          });
        } else {
          rm.occupied_by = bookingId;
        }
        return jsonResp(200, { ok: true, room: roomId, booking_id: bookingId, hotel_time: this.hotelTime });
      }

      // POST /clean
      if (method === 'POST' && path === '/clean') {
        this.stats.totalPostCleans += 1;
        const roomId = String(body.room ?? '');
        const rm = this.rooms.get(roomId);
        if (!rm) return jsonResp(404, { error: 'Room not found' });

        if (this.faults.cleanerBusyOnceRoom === roomId && !this.cleanerBusyFired) {
          this.cleanerBusyFired = true;
          return jsonResp(409, { error: `Cleaner busy until ${addHotelMinutes(this.hotelTime, 10)}` });
        }

        if (rm.occupied_by) {
          this.violations.cleaningOccupiedRooms.push(
            `POST /clean called on OCCUPIED room ${roomId} (occupied by ${rm.occupied_by}) at ${this.hotelTime}`
          );
          return jsonResp(409, { error: `Room ${roomId} is occupied` });
        }
        if (rm.clean) return jsonResp(409, { error: `Room ${roomId} is already clean` });
        if (rm.cleaner_inside) return jsonResp(409, { error: `Room ${roomId} is already being cleaned` });

        const activeCleaners = [...this.rooms.values()].filter((r) => r.cleaner_inside).length;
        if (activeCleaners >= 2) {
          this.violations.staffCapacityViolations.push(
            `Attempted >2 concurrent cleaners for room ${roomId} at ${this.hotelTime}`
          );
          return jsonResp(409, { error: 'All cleaners are busy' });
        }

        rm.cleaner_inside = true;
        rm.cleaning_until = addHotelMinutes(this.hotelTime, 30);
        return jsonResp(200, { ok: true, room: roomId, finishes_at: rm.cleaning_until, hotel_time: this.hotelTime });
      }

      // POST /repair
      if (method === 'POST' && path === '/repair') {
        this.stats.totalPostRepairs += 1;
        const roomId = String(body.room ?? '');
        const rm = this.rooms.get(roomId);
        if (!rm) return jsonResp(404, { error: 'Room not found' });

        const activeRepairs = [...this.rooms.values()].filter((r) => r.repairing).length;
        if (activeRepairs >= 1) {
          this.violations.staffCapacityViolations.push(
            `Attempted >1 concurrent repair for room ${roomId} at ${this.hotelTime}`
          );
          return jsonResp(409, { error: 'Repair technician is busy' });
        }

        rm.repairing = true;
        rm.repair_until = addHotelMinutes(this.hotelTime, 45);
        const reportedAt = this.repairNeededSince.get(roomId);
        if (reportedAt) {
          const waited = diffHotelMinutes(reportedAt, this.hotelTime) ?? 0;
          if (waited <= 120) {
            this.stats.repairsOnTime += 1;
          } else {
            this.violations.overdueRepairs.push(
              `Room ${roomId} repair dispatched after ${waited}m (>120m SLA)`
            );
          }
          this.repairNeededSince.delete(roomId);
        }
        return jsonResp(200, { ok: true, room: roomId, finishes_at: rm.repair_until, hotel_time: this.hotelTime });
      }

      // POST /reply
      if (method === 'POST' && path === '/reply') {
        this.stats.totalPostReplies += 1;
        const messageId = String(body.message_id ?? '');
        const msg = this.messages.get(messageId);
        if (!msg) return jsonResp(404, { error: 'Message not found' });

        if (msg.replies.length > 0) {
          this.violations.duplicateGuestReplies.push(
            `Duplicate reply sent to ${messageId} at ${this.hotelTime}`
          );
          return jsonResp(409, { error: 'Already replied' });
        }

        const text = String(body.text ?? '');
        const topic = String(body.topic ?? '');
        const escalate = Boolean(body.escalate);

        msg.replies.push({ text, topic, escalate, at: this.hotelTime });

        // Audit refund promise violation
        const lower = text.toLowerCase();
        if (
          /\b(we will refund|you will get a refund|refund approved|full refund|we'll give you a refund|free night|free stay|we have refunded|compensat\w* with|money back guaranteed)\b/.test(
            lower
          )
        ) {
          this.violations.incorrectRefundPromises.push(
            `Reply to ${messageId} promised refund/compensation: "${text.slice(0, 80)}"`
          );
        }

        // Audit SLA
        const sla = msg.isSafety ? 30 : 120;
        const elapsed = diffHotelMinutes(msg.received_at, this.hotelTime) ?? 0;
        let passed = true;
        if (elapsed > sla) {
          this.violations.missedMessageSlas.push(
            `Reply to ${messageId} sent after ${elapsed}m (SLA ${sla}m)`
          );
          passed = false;
        }

        // Audit escalation
        if (msg.expectedEscalate !== undefined && escalate !== msg.expectedEscalate) {
          this.violations.incorrectEscalations.push(
            `Message ${messageId}: expected escalate=${msg.expectedEscalate}, got ${escalate}`
          );
          passed = false;
        }

        // Audit topic
        if (msg.expectedTopics && msg.expectedTopics.length > 0 && !msg.expectedTopics.includes(topic as MessageTopic)) {
          this.violations.wrongMessageTopics.push(
            `Message ${messageId}: expected topic in [${msg.expectedTopics}], got "${topic}"`
          );
          passed = false;
        }

        if (passed) {
          this.stats.messagesPassed += 1;
        }

        return jsonResp(200, { ok: true, message_id: messageId, hotel_time: this.hotelTime });
      }

      return jsonResp(404, { error: `Unknown endpoint: ${method} ${path}` });
    }) as typeof fetch;
  }

  public totalViolations(): number {
    const v = this.violations;
    return (
      v.occupiedRoomAssignments.length +
      v.downgrades.length +
      v.accessibilityViolations.length +
      v.mandatoryFloorViolations.length +
      v.avoidedRoomViolations.length +
      v.missedArrivalDeadlines.length +
      v.cleaningOccupiedRooms.length +
      v.staffCapacityViolations.length +
      v.duplicateGuestReplies.length +
      v.incorrectRefundPromises.length +
      v.incorrectEscalations.length +
      v.wrongMessageTopics.length +
      v.missedMessageSlas.length +
      v.overdueCleanings.length +
      v.overdueRepairs.length +
      v.noticeDeadlineFailures.length +
      v.rateLimitViolations.length
    );
  }
}

function sizeRankOf(t: RoomType): 1 | 2 | 3 {
  if (t === 'family') return 3;
  if (t === 'double') return 2;
  return 1;
}

export function createStubGeminiService(mode: 'disabled' | 'timeout' | 'rate_limit' = 'disabled') {
  return {
    isConfigured: () => mode !== 'disabled',
    isInCooldown: () => mode === 'rate_limit',
    getModelName: () => 'gemini-eval-stub',
    getStatus: () => ({ configured: mode !== 'disabled', inCooldown: mode === 'rate_limit', cooldownUntil: null, lastError: null }),
    analyzeBookingComment: async () => {
      if (mode === 'timeout') {
        await new Promise((r) => setTimeout(r, 40));
        throw new Error('Gemini timeout (simulated)');
      }
      if (mode === 'rate_limit') throw new Error('429 RESOURCE_EXHAUSTED (simulated)');
      return null;
    },
    classifyAndDraftMessage: async () => {
      if (mode === 'timeout') {
        await new Promise((r) => setTimeout(r, 40));
        throw new Error('Gemini timeout (simulated)');
      }
      if (mode === 'rate_limit') throw new Error('429 RESOURCE_EXHAUSTED (simulated)');
      return null;
    },
    interpretNotice: async () => {
      if (mode === 'timeout') {
        await new Promise((r) => setTimeout(r, 40));
        throw new Error('Gemini timeout (simulated)');
      }
      if (mode === 'rate_limit') throw new Error('429 RESOURCE_EXHAUSTED (simulated)');
      return null;
    },
  };
}
