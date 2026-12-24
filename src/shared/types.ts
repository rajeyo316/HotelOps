/**
 * Shared domain types for HotelOps — Autonomous Hotel Operations Agent.
 * Strictly models the documented Azzurro Hotels API contract and operational state.
 */

export type RoomType = 'single' | 'double' | 'family';

export const ALLOWED_MESSAGE_TOPICS = [
  'room_problem',
  'noise',
  'late_arrival',
  'early_checkin',
  'refund',
  'lost_property',
  'safety',
  'question',
] as const;

export type MessageTopic = (typeof ALLOWED_MESSAGE_TOPICS)[number];

export type AutomationMode = 'read_only' | 'active' | 'stopping';
export type DayStatus = 'unknown' | 'not_started' | 'running' | 'finished';

export type LogLevel = 'info' | 'warn' | 'error' | 'action' | 'decision';

export interface HotelTimeInfo {
  raw: string;
  /** Minutes since hotel day midnight (06:00 = 360, 22:00 = 1320) */
  minutesOfDay: number | null;
  /** Full parsed epoch ms if ISO date/time was provided */
  epochMs: number | null;
  /** Comparable monotonic hotel minute index (epochMs/60000 or minutesOfDay) */
  comparableMinutes: number | null;
}

export interface RoomAttributes {
  /** Only populated when actually provided by the API payload */
  attributes: Record<string, string | number | boolean | null>;
  isCorner?: boolean;
  isQuiet?: boolean;
  hasView?: boolean;
  nearElevator?: boolean;
  awayFromElevator?: boolean;
  adjacentRooms?: string[];
  rawNotes?: string;
}

export interface RoomState {
  room: string;
  floor: number;
  numberOnFloor: number;
  type: RoomType;
  sizeRank: 1 | 2 | 3;
  occupied: boolean;
  clean: boolean;
  cleaning: boolean;
  repairing: boolean;
  needsRepair: boolean;
  outOfOrder: boolean;
  /** Dynamic restrictions introduced by unexpected mid-day notices */
  noticeRestricted: boolean;
  noticeRestrictionReason?: string;
  /** Booking ID or guest currently occupying/assigned to the room */
  currentBookingId?: string;
  currentGuestName?: string;
  /** Timestamp (hotel_time raw) when room became dirty */
  dirtySince?: string;
  /** Calculated 4-hour cleaning deadline (hotel_time raw) */
  cleaningDeadline?: string;
  /** Timestamp (hotel_time raw) when cleaning started */
  cleaningStartedAt?: string;
  /** Estimated finish time (+30 hotel mins from start) */
  cleaningExpectedFinish?: string;
  /** Timestamp (hotel_time raw) when repair issue was reported */
  repairReportedAt?: string;
  /** Calculated 2-hour repair dispatch deadline */
  repairDeadline?: string;
  /** Timestamp (hotel_time raw) when repair started */
  repairStartedAt?: string;
  /** Estimated finish time (+45 hotel mins from start) */
  repairExpectedFinish?: string;
  /** Issue summary if broken equipment reported */
  repairIssue?: string;
  /** Optional API-provided metadata (never fabricated) */
  apiMeta: RoomAttributes;
  /** Last raw JSON object received from API */
  raw?: Record<string, unknown>;
}

export interface ParsedBookingRequirements {
  rawComment: string;
  source: 'gemini' | 'deterministic' | 'none';
  stepFreeRequired: boolean;
  mandatoryFloor: number | null;
  /** Enforceable lower floor bound (e.g. "floor 3 or higher" -> 3) */
  minFloor: number | null;
  /** Enforceable upper floor bound (e.g. "nothing above second floor" -> 2) */
  maxFloor: number | null;
  /** Enforceable exact floor requirement (kept in sync with mandatoryFloor) */
  requiredFloor: number | null;
  /** Enforceable explicit floor allow-list (null = unrestricted) */
  allowedFloors: number[] | null;
  /** Enforceable hard-excluded floors (e.g. "avoid floor 1" -> [1]) */
  excludedFloors: number[];
  preferredFloors: number[];
  avoidFloors: number[];
  mandatoryMinRoomType: RoomType | null;
  preferQuiet: boolean;
  preferHighFloor: boolean;
  preferLowFloor: boolean;
  preferNearElevator: boolean;
  preferAwayFromElevator: boolean;
  preferExactRoom: string | null;
  avoidRooms: string[];
  adjacentGroupKey: string | null;
  notes: string[];
  unsupportedRequests: string[];
  confidence: number;
}

export type BookingStatus =
  | 'confirmed'
  | 'arrived'
  | 'checked_in'
  | 'checked_out'
  | 'cancelled'
  | 'left';

export interface BookingState {
  bookingId: string;
  guestName: string;
  requestedType: RoomType;
  partySize: number;
  checkInDate?: string;
  checkOutDate?: string;
  expectedArrival?: string;
  arrivedAt?: string;
  waitDeadline?: string;
  checkedOutAt?: string;
  assignedRoom?: string;
  status: BookingStatus;
  comment: string;
  requirements: ParsedBookingRequirements;
  /** Last hotel_time when booking was updated via report or event */
  lastUpdatedAt?: string;
  lastUpdatedSource: 'report' | 'event';
  assignmentRationale?: string;
  raw?: Record<string, unknown>;
}

export interface MessageState {
  messageId: string;
  bookingId?: string;
  room?: string;
  guestName?: string;
  text: string;
  receivedAt: string;
  slaDeadline?: string;
  topics: MessageTopic[];
  escalate: boolean;
  escalationReasons: string[];
  classificationSource: 'gemini' | 'deterministic' | 'manual';
  requiresRepair: boolean;
  repairIssue?: string;
  replied: boolean;
  replyText?: string;
  repliedAt?: string;
  replySource?: 'gemini' | 'deterministic' | 'manual';
  /** True when escalate=true and operator has not acknowledged yet */
  needsOperatorReview: boolean;
  operatorAcknowledged: boolean;
  raw?: Record<string, unknown>;
}

export interface HousekeepingJob {
  room: string;
  status: 'queued' | 'in_progress' | 'done';
  dirtySince: string;
  deadline: string;
  priorityScore: number;
  priorityReason: string;
  startedAt?: string;
  expectedFinish?: string;
  finishedAt?: string;
}

export interface MaintenanceJob {
  id: string;
  room: string;
  issue: string;
  urgent: boolean;
  status: 'queued' | 'in_progress' | 'done';
  reportedAt: string;
  deadline: string;
  priorityReason: string;
  startedAt?: string;
  expectedFinish?: string;
  finishedAt?: string;
  sourceMessageId?: string;
}

export type NoticeActionType =
  | 'assign'
  | 'clean'
  | 'repair'
  | 'reply'
  | 'restrict_room'
  | 'unrestrict_room'
  | 'manual_review';

export type NoticeActionVerdict =
  | 'safe_auto'
  | 'paused_risky'
  | 'rejected_invalid';

export interface ProposedNoticeAction {
  id: string;
  type: NoticeActionType;
  description: string;
  reason: string;
  riskLevel: 'low' | 'medium' | 'high';
  verdict: NoticeActionVerdict;
  validationNotes: string[];
  payload: {
    booking_id?: string;
    room?: string;
    message_id?: string;
    text?: string;
    topics?: MessageTopic[];
    escalate?: boolean;
    restriction_reason?: string;
  };
  status: 'pending' | 'executed' | 'dismissed' | 'failed';
  executedAt?: string;
  resultMessage?: string;
}

export type NoticeConditionType = 'vacant' | 'clean' | 'repaired' | 'restricted';

export interface NoticeObligation {
  id: string;
  room: string;
  requiredConditions: NoticeConditionType[];
  dependencies: string[];
  deadline?: string;
  estimatedDurationMinutes: number;
  latestStartTime?: string;
  feasible: boolean | null;
  feasibilityNote?: string;
  status: 'pending' | 'in_progress' | 'satisfied' | 'overdue' | 'infeasible';
  unmetConditions: NoticeConditionType[];
  lastVerifiedAt?: string;
}

export interface NoticeState {
  noticeId: string;
  text: string;
  receivedAt: string;
  deadline?: string;
  summary: string;
  affectedRooms: string[];
  affectedBookings: string[];
  constraints: string[];
  requiredActionsSummary: string[];
  interpreterSource: 'gemini' | 'deterministic';
  proposedActions: ProposedNoticeAction[];
  obligations?: NoticeObligation[];
  relocationRequired?: boolean;
  ambiguityAlert?: string;
  status: 'active' | 'partially_resolved' | 'resolved' | 'expired';
  raw?: Record<string, unknown>;
}

export interface HotelEventRecord {
  id: string;
  cursor?: number | string;
  type: string;
  hotelTime: string;
  payload: Record<string, unknown>;
  processedAt: string;
  summary: string;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  hotelTime: string | null;
  level: LogLevel;
  category:
    | 'engine'
    | 'api'
    | 'allocation'
    | 'comments'
    | 'housekeeping'
    | 'messages'
    | 'maintenance'
    | 'notice'
    | 'gemini'
    | 'manual';
  message: string;
  details?: string;
}

export interface ApiErrorEntry {
  id: string;
  timestamp: string;
  hotelTime: string | null;
  method: string;
  path: string;
  statusCode?: number;
  message: string;
  reconciled?: boolean;
}

export interface OperationalSummary {
  totalRooms: number;
  occupiedRooms: number;
  vacantCleanRooms: number;
  dirtyRooms: number;
  cleaningInProgress: number;
  repairInProgress: number;
  repairPending: number;
  restrictedRooms: number;
  arrivalsWaiting: number;
  bookingsAssigned: number;
  bookingsCheckedOut: number;
  bookingsCancelled: number;
  bookingsLeftUnserved: number;
  cleaningsCompleted: number;
  cleaningsOverdue: number;
  repairsCompleted: number;
  repairsOverdue: number;
  messagesTotal: number;
  messagesReplied: number;
  messagesPending: number;
  messagesEscalated: number;
  messagesNeedingReview: number;
  noticesActive: number;
  noticesTotal: number;
  eventsProcessed: number;
  apiRequestsTotal: number;
  apiErrorsTotal: number;
}

export type AssessmentCategoryKey =
  | 'room_allocation'
  | 'guest_comments'
  | 'cleaning'
  | 'messages_and_repairs'
  | 'unexpected_notice';

export type MonitorIncidentType =
  | 'occupied_room_attempt'
  | 'unsuitable_room'
  | 'unconfirmed_assign'
  | 'ignored_comment'
  | 'guest_wait_risk'
  | 'guest_left_unserved'
  | 'cleaning_delayed'
  | 'cleaning_overdue'
  | 'message_topic_mismatch'
  | 'message_escalation_mismatch'
  | 'message_sla_missed'
  | 'repair_unlogged'
  | 'repair_delayed'
  | 'repair_overdue'
  | 'notice_deadline_risk'
  | 'notice_action_failed'
  | 'notice_action_paused'
  | 'api_mutation_error';

export interface MonitorIncident {
  id: string;
  timestamp: string;
  hotelTime: string | null;
  category: AssessmentCategoryKey;
  type: MonitorIncidentType;
  severity: 'critical' | 'warning' | 'info';
  reference: string;
  apiAction?: string;
  apiOutcome: string;
  message: string;
  rootCause: string;
  recommendedFix: string;
  source: 'runtime' | 'live_audit';
}

export interface CategoryPerformance {
  key: AssessmentCategoryKey;
  label: string;
  maxPoints: number;
  successfulOperations: number;
  failedOperations: number;
  pendingTasks: number;
  missedDeadlines: number;
  validationFailures: number;
  evaluatedOperations: number;
  /** Observed pass percentage (0–100) only when evaluatedOperations > 0 */
  observedPassRatePct: number | null;
  /** Transparent proportional reference only (passRate * maxPoints); NEVER an official score */
  estimatedPoints: number | null;
  potentialLossStatus: 'none' | 'at_risk' | 'likely_loss';
  potentialLossReasons: string[];
  status: 'healthy' | 'at_risk' | 'degraded' | 'awaiting_data';
}

export interface DiagnosticReportItem {
  id: string;
  timestamp: string;
  hotelTime: string;
  category: AssessmentCategoryKey;
  categoryLabel: string;
  severity: 'critical' | 'warning' | 'info';
  reference: string;
  apiAction: string;
  outcome: string;
  rootCause: string;
  recommendedFix: string;
}

export interface AssessmentPerformanceSnapshot {
  generatedAt: string;
  hotelTime: string | null;
  totalOfficialMaxPoints: 100;
  estimatedScoreNote: string;
  /** Sum of proportional estimates ONLY when all active evaluated categories have data */
  estimatedTotalPoints: number | null;
  evaluatedCategoriesCount: number;
  categories: CategoryPerformance[];
  activeAlerts: MonitorIncident[];
  incidentCount: number;
  criticalCount: number;
  warningCount: number;
  diagnosticItems: DiagnosticReportItem[];
}

export interface EndOfDayReport {
  generatedAt: string;
  hotelTime: string;
  dayStatus: DayStatus;
  summary: OperationalSummary;
  slaAudit: {
    arrivalsAssignedWithin30m: number;
    arrivalsMissedOrLeft: number;
    roomsCleanedWithin4h: number;
    roomsCleaningLateOrPending: number;
    messagesRepliedWithinSla: number;
    messagesLateOrPending: number;
    repairsDispatchedWithin2h: number;
    repairsLateOrPending: number;
    escalationsFlagged: number;
    noticesReceived: number;
    noticeActionsExecuted: number;
    noticeActionsPaused: number;
  };
  categories?: CategoryPerformance[];
  diagnosticItems?: DiagnosticReportItem[];
  estimatedScoreNote?: string;
  highlights: string[];
  issues: string[];
}

export interface ConfigStatus {
  hotelApiConfigured: boolean;
  hotelApiBaseUrl: string;
  geminiConfigured: boolean;
  geminiModel: string;
  maxRps: number;
  pollIntervalMs: number;
  runLockHeld: boolean;
}

export interface DashboardSnapshot {
  config: ConfigStatus;
  connected: boolean;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  hotelTime: string | null;
  dayStatus: DayStatus;
  automationMode: AutomationMode;
  eventCursor: string | number;
  activeCleaners: number;
  maxCleaners: 2;
  activeRepairs: number;
  maxRepairs: 1;
  rooms: RoomState[];
  bookings: BookingState[];
  messages: MessageState[];
  housekeepingQueue: HousekeepingJob[];
  maintenanceQueue: MaintenanceJob[];
  notices: NoticeState[];
  recentEvents: HotelEventRecord[];
  logs: LogEntry[];
  apiErrors: ApiErrorEntry[];
  summary: OperationalSummary;
  performance: AssessmentPerformanceSnapshot;
  report: EndOfDayReport | null;
  rawStatus?: Record<string, unknown>;
}
