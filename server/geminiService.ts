import { GoogleGenAI } from '@google/genai';
import {
  ALLOWED_MESSAGE_TOPICS,
  BookingState,
  MessageTopic,
  ParsedBookingRequirements,
  ProposedNoticeAction,
  RoomState,
} from '../src/shared/types.ts';
import {
  buildDeterministicReply,
  classifyMessageDeterministic,
  mergeBookingRequirements,
  parseBookingCommentDeterministic,
  sanitizeReplyText,
  sanitizeTopics,
} from '../src/shared/rules.ts';

export const GEMINI_MODEL = 'gemini-helium';

export interface NoticeInterpretationResult {
  source: 'gemini' | 'deterministic';
  summary: string;
  deadline?: string;
  affectedRooms: string[];
  affectedBookings: string[];
  constraints: string[];
  requiredActionsSummary: string[];
  proposedActions: Array<{
    type: ProposedNoticeAction['type'];
    description: string;
    reason: string;
    riskLevel: 'low' | 'medium' | 'high';
    payload: ProposedNoticeAction['payload'];
  }>;
}

/**
 * Server-side Gemini reasoning service using the modern @google/genai Interactions API.
 * Every call uses store: false and falls back cleanly to deterministic logic on timeout or error.
 */
export class GeminiHotelService {
  private readonly client: GoogleGenAI | null;
  private readonly interactionOverride?: () => Promise<{ output_text?: string }>;
  private readonly timeoutMs: number;
  private readonly onError?: (info: {
    operation: string;
    message: string;
    isQuotaError: boolean;
  }) => void;
  private quotaCooldownUntilMs = 0;
  private timeoutCooldownUntilMs = 0;

  constructor(options?: {
    apiKey?: string;
    timeoutMs?: number;
    interactionOverride?: () => Promise<{ output_text?: string }>;
    onError?: (info: {
      operation: string;
      message: string;
      isQuotaError: boolean;
    }) => void;
  }) {
    const apiKey = (options?.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
    this.timeoutMs = options?.timeoutMs ?? 7500;
    this.interactionOverride = options?.interactionOverride;
    this.onError = options?.onError;
    this.client = apiKey
      ? new GoogleGenAI({
          apiKey,
          httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
        })
      : null;
  }

  public isConfigured(): boolean {
    return this.client !== null || this.interactionOverride !== undefined;
  }

  public isInQuotaCooldown(): boolean {
    return Date.now() < this.quotaCooldownUntilMs;
  }

  private useFallback(): boolean {
    return !this.isConfigured() || this.isInQuotaCooldown() || Date.now() < this.timeoutCooldownUntilMs;
  }

  public getModelName(): string {
    return GEMINI_MODEL;
  }

  private handleGeminiError(operation: string, err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    const isQuotaError = /\b429\b|rate limit|quota|resource_exhausted/i.test(msg);
    const timedOut = /timed?\s*out|timeout|deadline exceeded/i.test(msg);
    if (isQuotaError) {
      // Back off for 5 minutes to avoid hanging requests and spamming logs
      this.quotaCooldownUntilMs = Date.now() + 5 * 60 * 1000;
    } else if (timedOut) {
      this.timeoutCooldownUntilMs = Date.now() + 30_000;
    }
    this.onError?.({
      operation,
      message: isQuotaError ? 'Gemini quota or rate limit reached'
        : timedOut ? 'Gemini request timed out'
          : 'Gemini request or response validation failed',
      isQuotaError,
    });
  }

  private async runStructuredJson<T>(
    systemInstruction: string,
    input: string,
    schema: Record<string, unknown>,
    timeoutMs = this.timeoutMs
  ): Promise<T> {
    if (!this.isConfigured()) {
      throw new Error('GEMINI_API_KEY not configured');
    }
    if (this.isInQuotaCooldown()) {
      throw new Error('Gemini API is in rate-limit cooldown');
    }

    const call = this.interactionOverride?.() ?? this.client!.interactions.create({
      model: GEMINI_MODEL,
      system_instruction: systemInstruction,
      input,
      store: false,
      generation_config: { thinking_level: 'low' },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema,
      },
    }, { timeout_ms: timeoutMs, retries: { strategy: 'none' } });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Gemini request timed out')), timeoutMs);
      });
      const interaction = await Promise.race([call, timeoutPromise]);
      const raw = interaction.output_text?.trim();
      if (!raw) throw new Error('Empty JSON response from Gemini');
      return JSON.parse(raw) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Interprets a guest booking comment into structured mandatory vs optional requirements.
   * Deterministic constraints are merged conservatively so accessibility/safety rules are never lost.
   */
  public async analyzeBookingComment(
    comment: string,
    context?: { requestedType?: string; partySize?: number; availableRooms?: string[] }
  ): Promise<ParsedBookingRequirements> {
    const reqType =
      context?.requestedType === 'double' || context?.requestedType === 'family'
        ? context.requestedType
        : 'single';
    const deterministic = parseBookingCommentDeterministic(comment, reqType);
    if (!comment.trim() || this.useFallback() || isTrivialComment(comment)) {
      return deterministic;
    }

    try {
      const schema = {
        type: 'object',
        properties: {
          stepFreeRequired: { type: 'boolean' },
          mandatoryFloor: { type: 'integer' },
          requiredFloor: { type: 'integer' },
          minFloor: { type: 'integer' },
          maxFloor: { type: 'integer' },
          allowedFloors: { type: 'array', items: { type: 'integer' } },
          excludedFloors: { type: 'array', items: { type: 'integer' } },
          preferredFloors: { type: 'array', items: { type: 'integer' } },
          avoidFloors: { type: 'array', items: { type: 'integer' } },
          mandatoryMinRoomType: {
            type: 'string',
            enum: ['none', 'single', 'double', 'family'],
          },
          preferQuiet: { type: 'boolean' },
          preferHighFloor: { type: 'boolean' },
          preferLowFloor: { type: 'boolean' },
          preferNearElevator: { type: 'boolean' },
          preferAwayFromElevator: { type: 'boolean' },
          preferExactRoom: { type: 'string' },
          avoidRooms: { type: 'array', items: { type: 'string' } },
          notes: { type: 'array', items: { type: 'string' } },
          unsupportedRequests: { type: 'array', items: { type: 'string' } },
          confidence: { type: 'number' },
        },
        required: [
          'stepFreeRequired',
          'preferredFloors',
          'avoidFloors',
          'mandatoryMinRoomType',
          'preferQuiet',
          'preferHighFloor',
          'preferLowFloor',
          'preferNearElevator',
          'preferAwayFromElevator',
          'avoidRooms',
          'notes',
          'unsupportedRequests',
          'confidence',
        ],
      };

      const result = await this.runStructuredJson<{
        stepFreeRequired: boolean;
        mandatoryFloor?: number | null;
        requiredFloor?: number | null;
        minFloor?: number | null;
        maxFloor?: number | null;
        allowedFloors?: number[] | null;
        excludedFloors?: number[];
        preferredFloors: number[];
        avoidFloors: number[];
        mandatoryMinRoomType: 'none' | 'single' | 'double' | 'family';
        preferQuiet: boolean;
        preferHighFloor: boolean;
        preferLowFloor: boolean;
        preferNearElevator: boolean;
        preferAwayFromElevator: boolean;
        preferExactRoom?: string | null;
        avoidRooms: string[];
        notes: string[];
        unsupportedRequests: string[];
        confidence: number;
      }>(
        'You analyze hotel booking comments for a 20-room property (Floors 1-4; rooms x01/x02 single, x03/x04 double, x05 family). ' +
          'Step-free/wheelchair/mobility/no-stairs requirements MUST set stepFreeRequired=true (Floor 1 only). ' +
          'Extract ENFORCEABLE floor constraints strictly: ' +
          '"floor 3 or higher" / "at least third floor" / "higher floors only" -> minFloor=3; ' +
          '"nothing above second floor" / "second floor or below" / "scared of heights" -> maxFloor=2; ' +
          '"ground floor only" / "floor 4 only" -> requiredFloor=1 or 4; ' +
          '"avoid floor X" / "not floor X" -> excludedFloors=[X]. ' +
          'NEVER downgrade an explicit minimum/maximum/excluded floor requirement into preferredFloors only. ' +
          'NEVER invent room attributes (e.g., sea view, balcony, jacuzzi); place unsupported requests in unsupportedRequests. ' +
          'Only reference rooms 101-105, 201-205, 301-305, 401-405.',
        `Booking requested type: ${context?.requestedType ?? 'unknown'}, party size: ${context?.partySize ?? 1}.\nComment: "${comment}"`,
        schema
      );

      const validRoomSet = new Set(
        ['101', '102', '103', '104', '105', '201', '202', '203', '204', '205', '301', '302', '303', '304', '305', '401', '402', '403', '404', '405']
      );

      const clampFloor = (f: number | null | undefined): number | null =>
        typeof f === 'number' && f >= 1 && f <= 4 ? Math.round(f) : null;

      const geminiParsed: ParsedBookingRequirements = {
        rawComment: comment,
        source: 'gemini',
        stepFreeRequired: Boolean(result.stepFreeRequired),
        mandatoryFloor: clampFloor(result.requiredFloor ?? result.mandatoryFloor),
        requiredFloor: clampFloor(result.requiredFloor ?? result.mandatoryFloor),
        minFloor: clampFloor(result.minFloor),
        maxFloor: clampFloor(result.maxFloor),
        allowedFloors: Array.isArray(result.allowedFloors)
          ? result.allowedFloors.filter((f) => f >= 1 && f <= 4)
          : null,
        excludedFloors: [
          ...new Set([
            ...(result.excludedFloors ?? []).filter((f) => f >= 1 && f <= 4),
            ...(result.avoidFloors ?? []).filter((f) => f >= 1 && f <= 4),
          ]),
        ],
        preferredFloors: (result.preferredFloors ?? []).filter((f) => f >= 1 && f <= 4),
        avoidFloors: (result.avoidFloors ?? []).filter((f) => f >= 1 && f <= 4),
        mandatoryMinRoomType:
          result.mandatoryMinRoomType && result.mandatoryMinRoomType !== 'none'
            ? result.mandatoryMinRoomType
            : null,
        preferQuiet: Boolean(result.preferQuiet),
        preferHighFloor: Boolean(result.preferHighFloor),
        preferLowFloor: Boolean(result.preferLowFloor),
        preferNearElevator: Boolean(result.preferNearElevator),
        preferAwayFromElevator: Boolean(result.preferAwayFromElevator),
        preferExactRoom:
          result.preferExactRoom && validRoomSet.has(result.preferExactRoom)
            ? result.preferExactRoom
            : null,
        avoidRooms: (result.avoidRooms ?? []).filter((r) => validRoomSet.has(r)),
        adjacentGroupKey: deterministic.adjacentGroupKey,
        notes: result.notes?.length ? result.notes.slice(0, 6) : deterministic.notes,
        unsupportedRequests: result.unsupportedRequests ?? [],
        confidence:
          typeof result.confidence === 'number'
            ? Math.max(0, Math.min(1, result.confidence))
            : 0.85,
      };

      // Conservatively union Gemini + deterministic so NEITHER can drop a mandatory floor, accessibility, or room-size constraint
      return mergeBookingRequirements(deterministic, geminiParsed);
    } catch (err) {
      this.handleGeminiError('analyzeBookingComment', err);
      return deterministic;
    }
  }

  /**
   * Classifies a guest message into strictly allowed topics, determines escalation,
   * identifies broken equipment repair needs, and generates a safe professional reply.
   */
  public async analyzeAndDraftMessageReply(params: {
    text: string;
    guestName?: string;
    room?: string;
    hotelTime?: string | null;
    repairDispatched: boolean;
    repairQueued: boolean;
    roomStatusSummary?: string;
    preferDeterministic?: boolean;
  }): Promise<{
    topics: MessageTopic[];
    escalate: boolean;
    escalationReasons: string[];
    requiresRepair: boolean;
    repairIssue?: string;
    replyText: string;
    source: 'gemini' | 'deterministic';
  }> {
    const det = classifyMessageDeterministic(params.text);

    if (params.preferDeterministic || this.useFallback()) {
      const reply = buildDeterministicReply(det.topics, {
        guestName: params.guestName,
        room: params.room,
        repairDispatched: params.repairDispatched,
        repairQueued: params.repairQueued || det.requiresRepair,
      });
      return {
        topics: det.topics,
        escalate: det.escalate,
        escalationReasons: det.escalationReasons,
        requiresRepair: det.requiresRepair,
        repairIssue: det.repairIssue,
        replyText: sanitizeReplyText(reply, {
          isRefundRequest: det.topics.includes('refund'),
          isSafety: det.topics.includes('safety'),
          repairDispatched: params.repairDispatched,
        }),
        source: 'deterministic',
      };
    }

    try {
      const schema = {
        type: 'object',
        properties: {
          topics: {
            type: 'array',
            items: {
              type: 'string',
              enum: [...ALLOWED_MESSAGE_TOPICS],
            },
          },
          escalate: { type: 'boolean' },
          escalationReasons: { type: 'array', items: { type: 'string' } },
          requiresRepair: { type: 'boolean' },
          repairIssue: { type: 'string' },
          replyText: { type: 'string' },
        },
        required: [
          'topics',
          'escalate',
          'escalationReasons',
          'requiresRepair',
          'replyText',
        ],
      };

      const result = await this.runStructuredJson<{
        topics: string[];
        escalate: boolean;
        escalationReasons: string[];
        requiresRepair: boolean;
        repairIssue?: string;
        replyText: string;
      }>(
        'You are the front-desk guest relations agent for Azzurro Hotels. ' +
          `Classify every applicable topic using ONLY: ${ALLOWED_MESSAGE_TOPICS.join(', ')}. ` +
          'Set escalate=true whenever the guest asks for money back/refund OR someone could get hurt (safety hazard/injury/emergency). Otherwise escalate=false. ' +
          'CRITICAL RULES: ' +
          '1) NEVER promise, approve, or guarantee a refund — state that only a manager can approve refunds and you have escalated it. ' +
          '2) NEVER claim a repair, refund, or other action is already completed unless explicitly confirmed in the state below. ' +
          '3) Write a concise (2-4 sentences), professional, empathetic reply addressed to the guest. ' +
          '4) Set requiresRepair=true ONLY for broken physical room equipment/fixtures that need a maintenance technician.',
        [
          `Current hotel_time: ${params.hotelTime ?? 'unknown'}`,
          `Guest name: ${params.guestName ?? 'Guest'}`,
          `Room: ${params.room ?? 'unassigned'}`,
          `Room/maintenance state: ${params.roomStatusSummary ?? 'normal'}`,
          `Repair already dispatched now: ${params.repairDispatched}`,
          `Repair queued (tech busy): ${params.repairQueued}`,
          `Guest message: "${params.text}"`,
        ].join('\n'),
        schema,
        Math.min(this.timeoutMs, det.topics.includes('safety') ? 1200 : 2500)
      );

      if (!Array.isArray(result.topics) || !result.topics.length ||
          result.topics.some((topic) => !ALLOWED_MESSAGE_TOPICS.includes(topic as MessageTopic)) ||
          typeof result.requiresRepair !== 'boolean' || typeof result.replyText !== 'string' ||
          !result.replyText.trim() || !Array.isArray(result.escalationReasons) ||
          result.escalationReasons.some((reason) => typeof reason !== 'string') ||
          (result.repairIssue !== undefined && typeof result.repairIssue !== 'string')) {
        throw new Error('Gemini returned invalid guest message analysis');
      }
      const deterministicTopics = det.hasExplicitTopics ? det.topics : [];
      const sanitizedTopics = sanitizeTopics([...result.topics, ...deterministicTopics]);
      const escalate = Boolean(
        sanitizedTopics.includes('safety') || sanitizedTopics.includes('refund')
      );
      const reasons = escalate
        ? [...new Set([...(result.escalationReasons ?? []), ...det.escalationReasons])]
        : [];
      const requiresRepair = det.requiresRepair ||
        (result.requiresRepair && sanitizedTopics.includes('room_problem'));
      const draft = deterministicTopics.some((topic) => !result.topics.includes(topic))
        ? buildDeterministicReply(sanitizedTopics, {
            guestName: params.guestName,
            room: params.room,
            repairDispatched: params.repairDispatched,
            repairQueued: params.repairQueued || requiresRepair,
          })
        : result.replyText;
      const safeReply = sanitizeReplyText(draft, {
        isRefundRequest: sanitizedTopics.includes('refund'),
        isSafety: sanitizedTopics.includes('safety'),
        repairDispatched: params.repairDispatched,
      });

      return {
        topics: sanitizedTopics,
        escalate,
        escalationReasons: reasons,
        requiresRepair,
        repairIssue: result.repairIssue || det.repairIssue,
        replyText: safeReply,
        source: 'gemini',
      };
    } catch (err) {
      this.handleGeminiError('analyzeAndDraftMessageReply', err);
      const reply = buildDeterministicReply(det.topics, {
        guestName: params.guestName,
        room: params.room,
        repairDispatched: params.repairDispatched,
        repairQueued: params.repairQueued || det.requiresRepair,
      });
      return {
        topics: det.topics,
        escalate: det.escalate,
        escalationReasons: det.escalationReasons,
        requiresRepair: det.requiresRepair,
        repairIssue: det.repairIssue,
        replyText: sanitizeReplyText(reply, {
          isRefundRequest: det.topics.includes('refund'),
          isSafety: det.topics.includes('safety'),
          repairDispatched: params.repairDispatched,
        }),
        source: 'deterministic',
      };
    }
  }

  /**
   * Flexibly interprets an unexpected mid-day operational notice and produces a structured
   * plan using ONLY documented API actions (`assign`, `clean`, `repair`, `reply`) plus
   * internal local constraints (`restrict_room`, `unrestrict_room`, `manual_review`).
   */
  public async interpretNotice(params: {
    noticeText: string;
    hotelTime: string | null;
    rooms: RoomState[];
    bookings: BookingState[];
  }): Promise<NoticeInterpretationResult> {
    const det = interpretNoticeDeterministic(params.noticeText, params.rooms, params.bookings);
    if (this.useFallback()) {
      return det;
    }

    try {
      const schema = {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          deadline: { type: 'string' },
          affectedRooms: { type: 'array', items: { type: 'string' } },
          affectedBookings: { type: 'array', items: { type: 'string' } },
          constraints: { type: 'array', items: { type: 'string' } },
          requiredActionsSummary: { type: 'array', items: { type: 'string' } },
          proposedActions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: [
                    'assign',
                    'clean',
                    'repair',
                    'reply',
                    'restrict_room',
                    'unrestrict_room',
                    'manual_review',
                  ],
                },
                description: { type: 'string' },
                reason: { type: 'string' },
                riskLevel: { type: 'string', enum: ['low', 'medium', 'high'] },
                booking_id: { type: 'string' },
                room: { type: 'string' },
                restriction_reason: { type: 'string' },
              },
              required: ['type', 'description', 'reason', 'riskLevel'],
            },
          },
        },
        required: [
          'summary',
          'affectedRooms',
          'affectedBookings',
          'constraints',
          'requiredActionsSummary',
          'proposedActions',
        ],
      };

      const compactRooms = params.rooms
        .map(
          (r) =>
            `${r.room}(f${r.floor},${r.type},occ=${r.occupied},clean=${r.clean},cln=${r.cleaning},rep=${r.repairing})`
        )
        .join(', ');

      const compactBookings = params.bookings
        .filter((b) => b.status === 'confirmed' || b.status === 'arrived' || b.status === 'checked_in')
        .slice(0, 40)
        .map(
          (b) =>
            `${b.bookingId}:${b.guestName}(${b.requestedType},st=${b.status},rm=${b.assignedRoom ?? 'none'},stepFree=${b.requirements.stepFreeRequired})`
        )
        .join('; ');

      const result = await this.runStructuredJson<{
        summary: string;
        deadline?: string;
        affectedRooms: string[];
        affectedBookings: string[];
        constraints: string[];
        requiredActionsSummary: string[];
        proposedActions: Array<{
          type: ProposedNoticeAction['type'];
          description: string;
          reason: string;
          riskLevel: 'low' | 'medium' | 'high';
          booking_id?: string;
          room?: string;
          restriction_reason?: string;
        }>;
      }>(
        'You are an autonomous hotel operations strategist interpreting an unexpected plain-English operational notice. ' +
          'Extract the deadline (in HH:MM hotel time if stated), affected rooms/floors/bookings, operational constraints, and concrete actions. ' +
          'ONLY propose actions supported by the real API (`assign`, `clean`, `repair`, `reply`) or local constraint flags (`restrict_room`, `unrestrict_room`, `manual_review`). ' +
          'NEVER invent undocumented endpoints (like notice resolution, relocate-all, evacuate, or refund APIs). ' +
          'Mark moving an already checked-in guest or ambiguous decisions as riskLevel="high".',
        [
          `Current hotel_time: ${params.hotelTime ?? 'unknown'}`,
          `Notice text: "${params.noticeText}"`,
          `Current rooms: ${compactRooms}`,
          `Active bookings: ${compactBookings}`,
        ].join('\n'),
        schema
      );

      const mappedActions = (result.proposedActions ?? []).map((a) => ({
        type: a.type,
        description: a.description,
        reason: a.reason,
        riskLevel: a.riskLevel,
        payload: {
          booking_id: a.booking_id || undefined,
          room: a.room || undefined,
          restriction_reason: a.restriction_reason || undefined,
        },
      }));

      // Preserve deterministic room restrictions if the notice clearly mentions closures/maintenance/out-of-service
      const combinedRooms = [
        ...new Set([...(result.affectedRooms ?? []), ...det.affectedRooms]),
      ];

      const mergedActions: NoticeInterpretationResult['proposedActions'] =
        mappedActions.length > 0 ? [...mappedActions] : [...det.proposedActions];
      if (mappedActions.length > 0) {
        const coveredRestrictRooms = new Set(
          mappedActions
            .filter((a) => a.type === 'restrict_room' && a.payload.room)
            .map((a) => a.payload.room as string)
        );
        const coveredReviewRooms = new Set(
          mappedActions
            .filter((a) => a.type === 'manual_review' && a.payload.room)
            .map((a) => a.payload.room as string)
        );
        for (const detAct of det.proposedActions) {
          if (
            detAct.type === 'restrict_room' &&
            detAct.payload.room &&
            !coveredRestrictRooms.has(detAct.payload.room)
          ) {
            mergedActions.push(detAct);
            coveredRestrictRooms.add(detAct.payload.room);
          } else if (
            detAct.type === 'manual_review' &&
            detAct.payload.room &&
            !coveredReviewRooms.has(detAct.payload.room)
          ) {
            mergedActions.push(detAct);
            coveredReviewRooms.add(detAct.payload.room);
          }
        }
      }

      return {
        source: 'gemini',
        summary: result.summary || det.summary,
        deadline: result.deadline || det.deadline,
        affectedRooms: combinedRooms,
        affectedBookings: [
          ...new Set([...(result.affectedBookings ?? []), ...det.affectedBookings]),
        ],
        constraints: result.constraints?.length ? result.constraints : det.constraints,
        requiredActionsSummary: result.requiredActionsSummary?.length
          ? result.requiredActionsSummary
          : det.requiredActionsSummary,
        proposedActions: mergedActions,
      };
    } catch (err) {
      this.handleGeminiError('interpretNotice', err);
      return det;
    }
  }
}

function isTrivialComment(comment: string): boolean {
  const cleaned = comment.trim().toLowerCase().replace(/[!.,?]+$/g, '');
  if (!cleaned) return true;
  if (
    /^(looking forward to (?:it|our stay|my stay|staying)|thank(?:s| you)(?: very much| so much)?|see you soon|excited to visit|no special requests?|none|n\/a|all good|happy to stay|can't wait)$/.test(
      cleaned
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Deterministic fallback notice parser. Extracts rooms, floors, deadlines, and basic constraints
 * flexibly without hardcoding any single scenario.
 */
export function interpretNoticeDeterministic(
  noticeText: string,
  rooms: RoomState[],
  bookings: BookingState[]
): NoticeInterpretationResult {
  const text = (noticeText ?? '').trim();
  const lower = text.toLowerCase();

  // Extract time deadline if present (e.g. "by 14:30", "before 15:00", "by 3:30pm", "before 5pm")
  const deadline24Match = text.match(
    /(?:by|before|until|deadline[:\s]+|no later than)\s*(\d{1,2}:\d{2})(?!\s*(?:am|pm)\b)/i
  );
  const deadline12Match = text.match(
    /(?:by|before|until|deadline[:\s]+|no later than)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i
  );
  let normalized12h: string | undefined;
  if (deadline12Match) {
    let h = Number(deadline12Match[1]);
    const m = deadline12Match[2] ? Number(deadline12Match[2]) : 0;
    const period = deadline12Match[3].toLowerCase();
    if (h >= 1 && h <= 12 && m >= 0 && m <= 59) {
      if (period === 'pm' && h < 12) h += 12;
      if (period === 'am' && h === 12) h = 0;
      normalized12h = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
  }
  const anyTimeMatch = text.match(/\b([0-2]\d:[0-5]\d)\b/);
  const deadline = deadline24Match?.[1] ?? normalized12h ?? anyTimeMatch?.[1];

  // Detect explicitly mentioned rooms and room ranges (e.g. "201", "201-204", "201 to 204")
  const validRoomIds = new Set(rooms.map((r) => r.room));
  const affectedRooms = new Set<string>();
  const rangeRegex = /\b([1-4]0[1-5])\s*(?:-|–|—|to|through)\s*([1-4]0[1-5])\b/gi;
  let rangeMatch: RegExpExecArray | null;
  while ((rangeMatch = rangeRegex.exec(text)) !== null) {
    const startNum = Number(rangeMatch[1]);
    const endNum = Number(rangeMatch[2]);
    if (endNum >= startNum) {
      for (let num = startNum; num <= endNum; num++) {
        const id = String(num);
        if (validRoomIds.has(id)) affectedRooms.add(id);
      }
    }
  }
  const roomMatches = text.match(/\b([1-4]0[1-5])\b/g) ?? [];
  for (const r of roomMatches) {
    if (validRoomIds.has(r)) affectedRooms.add(r);
  }

  // Detect floor-wide notices (e.g. "floor 3", "4th floor")
  const floorNums = new Set<number>();
  if (/\b(floor\s*1|1st\s*floor|first\s*floor|ground\s*floor)\b/i.test(lower)) floorNums.add(1);
  if (/\b(floor\s*2|2nd\s*floor|second\s*floor)\b/i.test(lower)) floorNums.add(2);
  if (/\b(floor\s*3|3rd\s*floor|third\s*floor)\b/i.test(lower)) floorNums.add(3);
  if (/\b(floor\s*4|4th\s*floor|fourth\s*floor)\b/i.test(lower)) floorNums.add(4);

  if (
    floorNums.size > 0 &&
    /\b(closed|out of service|unavailable|no guests|shutdown|shut off|evacuat|inspection|water shut|power out|fumigat|paint|renov|block|restrict)\b/.test(
      lower
    )
  ) {
    for (const r of rooms) {
      if (floorNums.has(r.floor)) {
        affectedRooms.add(r.room);
      }
    }
  }

  // Detect mentioned booking IDs
  const affectedBookings = new Set<string>();
  for (const b of bookings) {
    if (b.bookingId && text.includes(b.bookingId)) {
      affectedBookings.add(b.bookingId);
    }
    if (b.assignedRoom && affectedRooms.has(b.assignedRoom)) {
      affectedBookings.add(b.bookingId);
    }
  }

  const constraints: string[] = [];
  const requiredActionsSummary: string[] = [];
  const proposedActions: NoticeInterpretationResult['proposedActions'] = [];

  const isClosureOrRestriction =
    /\b(closed|out of service|unavailable|cannot be used|do not assign|avoid assigning|blocked|shut down|shutdown|no longer available|water shut|power out|leak|unsafe|quarantine|must be empty|keep empty|stay empty|empty and clean|must be ready|ready for|prepare|need to be moved|needs to be moved|must be moved|vacate|vacated|relocat\w*|reserve\w*|hold\b|safety inspector|safety inspection|inspection)\b/.test(
      lower
    );

  const isReopen = /\b(reopen|available again|back in service|cleared|resolved)\b/.test(lower);
  const needsClean = /\b(clean|deep clean|sanitize|housekeeping|inspection prep|vip ready|ready|prepared|prepare|turnover|turn over|spotless|fresh|safety inspector|safety inspection)\b/.test(lower);
  const needsRepair =
    /\b(repair|maintenance|technician|fix|fixed|broken|defect|fault|leak\w*|plumbing|electrical|wiring|boiler|hvac|heating|aircon|air conditioning|out of order)\b/.test(lower) ||
    /\b(maintenance|boiler|plumbing|electrical|hvac|elevator|lift|equipment)\s+inspect/.test(lower);

  if (isClosureOrRestriction && affectedRooms.size > 0) {
    constraints.push(
      `Avoid assigning new guests to room(s): ${[...affectedRooms].sort().join(', ')}`
    );
    requiredActionsSummary.push('Mark affected vacant rooms restricted against new assignments.');

    for (const roomId of [...affectedRooms].sort()) {
      const roomObj = rooms.find((r) => r.room === roomId);
      proposedActions.push({
        type: 'restrict_room',
        description: `Restrict room ${roomId} from new room assignments`,
        reason: 'Notice indicates room/floor is temporarily unavailable or restricted.',
        riskLevel: roomObj?.occupied ? 'high' : 'low',
        payload: {
          room: roomId,
          restriction_reason: `Operational notice: ${text.slice(0, 120)}`,
        },
      });
      if (roomObj?.occupied) {
        proposedActions.push({
          type: 'manual_review',
          description: `Review occupied guest in room ${roomId}`,
          reason: 'Relocating an already occupied guest requires operator verification.',
          riskLevel: 'high',
          payload: {
            room: roomId,
            booking_id: roomObj.currentBookingId,
          },
        });
      }
    }
  }

  if (isReopen && affectedRooms.size > 0) {
    requiredActionsSummary.push('Lift local restrictions on reopened rooms.');
    for (const roomId of [...affectedRooms].sort()) {
      proposedActions.push({
        type: 'unrestrict_room',
        description: `Clear restriction on room ${roomId}`,
        reason: 'Notice reports area/room is back in service.',
        riskLevel: 'low',
        payload: { room: roomId },
      });
    }
  }

  if (needsClean && affectedRooms.size > 0) {
    requiredActionsSummary.push(`Prioritize cleaning for room(s): ${[...affectedRooms].join(', ')}`);
    for (const roomId of [...affectedRooms].sort()) {
      const roomObj = rooms.find((r) => r.room === roomId);
      if (roomObj && !roomObj.occupied && !roomObj.cleaning && !roomObj.clean) {
        proposedActions.push({
          type: 'clean',
          description: `Dispatch cleaner to room ${roomId}`,
          reason: 'Notice requests cleaning/preparation before deadline.',
          riskLevel: 'low',
          payload: { room: roomId },
        });
      }
    }
  }

  if (needsRepair && affectedRooms.size > 0) {
    requiredActionsSummary.push(`Schedule maintenance check for room(s): ${[...affectedRooms].join(', ')}`);
    for (const roomId of [...affectedRooms].sort()) {
      const roomObj = rooms.find((r) => r.room === roomId);
      if (roomObj && !roomObj.repairing) {
        proposedActions.push({
          type: 'repair',
          description: `Dispatch repair technician to room ${roomId}`,
          reason: 'Notice mentions repair/maintenance need.',
          riskLevel: 'medium',
          payload: { room: roomId },
        });
      }
    }
  }

  if (proposedActions.length === 0) {
    requiredActionsSummary.push(
      'Review operational notice manually and apply any required room assignments, cleanings, or repairs.'
    );
    proposedActions.push({
      type: 'manual_review',
      description: 'Review notice and confirm operational plan',
      reason: 'Deterministic parser did not find an unambiguous automated API action.',
      riskLevel: 'high',
      payload: {},
    });
  }

  return {
    source: 'deterministic',
    summary: text.length > 160 ? `${text.slice(0, 157)}...` : text,
    deadline,
    affectedRooms: [...affectedRooms].sort(),
    affectedBookings: [...affectedBookings],
    constraints,
    requiredActionsSummary,
    proposedActions,
  };
}
