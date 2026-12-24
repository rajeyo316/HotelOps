/**
 * Pure, read-only Assessment Performance Monitor computation engine.
 * Tracks all 5 official Azzurro Hotels scoring categories strictly from live API state,
 * confirmed outcomes, recorded runtime incidents, and hotel-time deadlines.
 *
 * IMPORTANT: Never fabricates points or assumes undocumented grading deductions.
 * Official assessment scores are graded exclusively by Azzurro Hotels.
 */

import {
  AssessmentCategoryKey,
  AssessmentPerformanceSnapshot,
  BookingState,
  CategoryPerformance,
  DiagnosticReportItem,
  HousekeepingJob,
  MaintenanceJob,
  MessageState,
  MonitorIncident,
  NoticeState,
  RoomState,
} from './types.ts';
import {
  classifyMessageDeterministic,
  evaluateRoomSuitability,
  parseBookingCommentDeterministic,
} from './rules.ts';
import { diffHotelMinutes } from './time.ts';

export const CATEGORY_WEIGHTS: Record<
  AssessmentCategoryKey,
  { label: string; maxPoints: number }
> = {
  room_allocation: { label: 'Room allocation', maxPoints: 30 },
  guest_comments: { label: 'Guest comments', maxPoints: 15 },
  cleaning: { label: 'Cleaning', maxPoints: 10 },
  messages_and_repairs: { label: 'Messages and repairs', maxPoints: 20 },
  unexpected_notice: { label: 'Unexpected notice', maxPoints: 25 },
};

export interface AssessmentMonitorInput {
  hotelTime: string | null;
  rooms: RoomState[];
  bookings: BookingState[];
  messages: MessageState[];
  housekeepingQueue: HousekeepingJob[];
  maintenanceQueue: MaintenanceJob[];
  notices: NoticeState[];
  incidents: MonitorIncident[];
  counters: {
    arrivalsWithin30m: number;
    cleaningsCompleted: number;
    cleaningsWithin4h: number;
    messagesWithinSla: number;
    repairsCompleted: number;
    repairsWithin2h: number;
    noticeActionsExecuted: number;
  };
}

export const ESTIMATED_SCORE_NOTE =
  'Observed pass rate × category weight. Separate from official Azzurro Hotels scores.';

function bookingHasActionableConstraint(booking: BookingState): boolean {
  const det = booking.comment.trim()
    ? parseBookingCommentDeterministic(booking.comment, booking.requestedType)
    : null;
  return Boolean(
    booking.requirements.stepFreeRequired ||
      booking.requirements.mandatoryFloor !== null ||
      booking.requirements.mandatoryMinRoomType !== null ||
      booking.requirements.avoidRooms.length > 0 ||
      det?.stepFreeRequired ||
      det?.mandatoryFloor !== null ||
      det?.mandatoryMinRoomType !== null ||
      (det?.avoidRooms.length ?? 0) > 0
  );
}

function getEffectiveRequirements(booking: BookingState) {
  if (!booking.comment.trim()) return booking.requirements;
  const det = parseBookingCommentDeterministic(booking.comment, booking.requestedType);
  const sizeRank: Record<string, number> = { single: 1, double: 2, family: 3 };
  const mergedMinType =
    (sizeRank[booking.requirements.mandatoryMinRoomType ?? ''] ?? 0) >=
    (sizeRank[det.mandatoryMinRoomType ?? ''] ?? 0)
      ? booking.requirements.mandatoryMinRoomType
      : det.mandatoryMinRoomType;
  return {
    ...booking.requirements,
    stepFreeRequired: booking.requirements.stepFreeRequired || det.stepFreeRequired,
    mandatoryFloor: booking.requirements.mandatoryFloor ?? det.mandatoryFloor,
    mandatoryMinRoomType: mergedMinType,
    avoidRooms: [...new Set([...booking.requirements.avoidRooms, ...det.avoidRooms])],
  };
}

function computeCategoryStatus(params: {
  evaluated: number;
  failed: number;
  missed: number;
  validationFailures: number;
  hasWarningAlerts: boolean;
  hasCriticalAlerts: boolean;
}): {
  status: CategoryPerformance['status'];
  lossStatus: CategoryPerformance['potentialLossStatus'];
} {
  if (params.failed > 0 || params.missed > 0 || params.validationFailures > 0 || params.hasCriticalAlerts) {
    return { status: 'degraded', lossStatus: 'likely_loss' };
  }
  if (params.hasWarningAlerts) {
    return { status: 'at_risk', lossStatus: 'at_risk' };
  }
  if (params.evaluated === 0) {
    return { status: 'awaiting_data', lossStatus: 'none' };
  }
  return { status: 'healthy', lossStatus: 'none' };
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

export function buildAssessmentPerformance(
  input: AssessmentMonitorInput
): AssessmentPerformanceSnapshot {
  const nowIso = new Date().toISOString();
  const ht = input.hotelTime;
  const roomMap = new Map(input.rooms.map((r) => [r.room, r]));
  const liveAlerts: MonitorIncident[] = [];
  const runtimeIncidents = [...input.incidents];

  const categoryIncidents = (key: AssessmentCategoryKey) =>
    [...runtimeIncidents, ...liveAlerts].filter((i) => i.category === key);

  // =========================================================================
  // 1. ROOM ALLOCATION (30 pts)
  // =========================================================================
  const allocAssigned = input.bookings.filter(
    (b) => b.assignedRoom !== undefined && (b.status === 'checked_in' || b.status === 'checked_out')
  );
  const allocWaiting = input.bookings.filter((b) => b.status === 'arrived' && !b.assignedRoom);
  const allocLeft = input.bookings.filter((b) => b.status === 'left');

  let allocMissed = allocLeft.length;
  let allocValidationFailures = runtimeIncidents.filter(
    (i) =>
      i.category === 'room_allocation' &&
      (i.type === 'occupied_room_attempt' || i.type === 'unsuitable_room')
  ).length;
  const allocUnconfirmed = runtimeIncidents.filter(
    (i) => i.category === 'room_allocation' && i.type === 'unconfirmed_assign'
  ).length;
  const allocApiErrors = runtimeIncidents.filter(
    (i) => i.category === 'room_allocation' && i.type === 'api_mutation_error'
  ).length;

  for (const b of allocLeft) {
    liveAlerts.push({
      id: `live:left:${b.bookingId}`,
      timestamp: nowIso,
      hotelTime: b.lastUpdatedAt ?? ht,
      category: 'room_allocation',
      type: 'guest_left_unserved',
      severity: 'critical',
      reference: `${b.guestName} (${b.bookingId})`,
      apiAction: 'POST /assign',
      apiOutcome: 'Guest left before receiving a valid room',
      message: `Guest ${b.guestName} (${b.bookingId}) left unserved after waiting past the 30-minute SLA.`,
      rootCause: 'No suitable vacant, clean, unrestricted room was assigned before the wait deadline expired.',
      recommendedFix:
        'Check room turnover priority for needed room types/Floor 1 accessibility and confirm GET /rooms is refreshed before assignment.',
      source: 'live_audit',
    });
  }

  for (const b of allocWaiting) {
    const rem = diffHotelMinutes(ht, b.waitDeadline);
    if (rem !== null && rem <= 10) {
      const overdue = rem < 0;
      if (overdue) allocMissed += 1;
      liveAlerts.push({
        id: `live:wait:${b.bookingId}`,
        timestamp: nowIso,
        hotelTime: ht,
        category: 'room_allocation',
        type: 'guest_wait_risk',
        severity: overdue || rem <= 5 ? 'critical' : 'warning',
        reference: `${b.guestName} (${b.bookingId})`,
        apiAction: 'POST /assign (pending)',
        apiOutcome: overdue
          ? `Overdue by ${Math.abs(rem)} hotel min (deadline ${b.waitDeadline})`
          : `${rem} hotel min left (deadline ${b.waitDeadline})`,
        message: overdue
          ? `Waiting guest ${b.guestName} (${b.bookingId}) exceeded 30m deadline (${b.waitDeadline}).`
          : `Waiting guest ${b.guestName} (${b.bookingId}) has ${rem}m left before deadline (${b.waitDeadline}).`,
        rootCause:
          'Guest has not yet been assigned a matching clean vacant room (inventory shortage, dirty room, or pending validation).',
        recommendedFix:
          'Prioritize cleaning the matching vacant dirty room or verify whether a valid room upgrade is available.',
        source: 'live_audit',
      });
    }
  }

  // Detect any currently checked-in booking placed in an unsuitable room (hard guest/comment constraints only)
  for (const b of allocAssigned) {
    if (!b.assignedRoom) continue;
    const room = roomMap.get(b.assignedRoom);
    if (!room) continue;
    const effectiveReqs = getEffectiveRequirements(b);
    const auditRoom: RoomState = {
      ...room,
      clean: true,
      cleaning: false,
      repairing: false,
      outOfOrder: false,
      noticeRestricted: false,
      needsRepair: false,
    };
    const check = evaluateRoomSuitability(
      { ...b, requirements: effectiveReqs },
      auditRoom,
      { ignoreOccupied: true, allowDirtyForPlanning: true }
    );
    if (!check.suitable) {
      allocValidationFailures += 1;
      const isCommentConstraint =
        check.reasons.some((r) => /step-free|mandatory floor|booking requirement/i.test(r)) ||
        (effectiveReqs.mandatoryMinRoomType !== null &&
          check.reasons.some((r) => /smaller than required/i.test(r)));
      liveAlerts.push({
        id: `live:suit:${b.bookingId}:${room.room}`,
        timestamp: nowIso,
        hotelTime: b.lastUpdatedAt ?? ht,
        category: isCommentConstraint ? 'guest_comments' : 'room_allocation',
        type: isCommentConstraint ? 'ignored_comment' : 'unsuitable_room',
        severity: 'critical',
        reference: `${b.guestName} (${b.bookingId}) → Room ${room.room}`,
        apiAction: 'POST /assign',
        apiOutcome: `Assigned room ${room.room} violates constraint`,
        message: isCommentConstraint
          ? `Ignored comment/accessibility constraint for ${b.guestName} (${b.bookingId}) in room ${room.room}: ${check.reasons.join('; ')}`
          : `Unsuitable room ${room.room} assigned to ${b.guestName} (${b.bookingId}): ${check.reasons.join('; ')}`,
        rootCause: isCommentConstraint
          ? 'Booking comment or step_free requirement was not enforced before room selection.'
          : 'Room category/floor did not satisfy guest booking requirements.',
        recommendedFix: isCommentConstraint
          ? 'Verify comment parsing rules and relocate guest only when a compliant vacant clean room is free.'
          : 'Block downgrades and revalidate evaluateRoomSuitability() against live GET /rooms before calling POST /assign.',
        source: 'live_audit',
      });
    }
  }

  // =========================================================================
  // 2. GUEST COMMENTS (15 pts)
  // =========================================================================
  const constrainedBookings = input.bookings.filter(
    (b) => b.status !== 'cancelled' && (b.comment.trim().length > 0 || bookingHasActionableConstraint(b))
  );
  let commentSuccess = 0;
  let commentFailed = 0;
  let commentPending = 0;
  let commentValidationFailures = 0;

  for (const b of constrainedBookings) {
    const hasHardConstraint = bookingHasActionableConstraint(b);
    if (b.status === 'checked_in' || b.status === 'checked_out') {
      if (b.assignedRoom) {
        const room = roomMap.get(b.assignedRoom);
        if (room) {
          const auditRoom: RoomState = {
            ...room,
            clean: true,
            cleaning: false,
            repairing: false,
            outOfOrder: false,
            noticeRestricted: false,
            needsRepair: false,
          };
          const check = evaluateRoomSuitability(
            { ...b, requirements: getEffectiveRequirements(b) },
            auditRoom,
            { ignoreOccupied: true, allowDirtyForPlanning: true }
          );
          if (check.suitable) {
            commentSuccess += 1;
          } else {
            commentFailed += 1;
            commentValidationFailures += 1;
            // liveAlerts entry already added above for ignored_comment if constraint failed
          }
        }
      }
    } else if (b.status === 'arrived') {
      commentPending += 1;
      if (hasHardConstraint && b.comment.trim().length > 0 && b.requirements.source === 'none') {
        commentValidationFailures += 1;
        liveAlerts.push({
          id: `live:comment-unparsed:${b.bookingId}`,
          timestamp: nowIso,
          hotelTime: ht,
          category: 'guest_comments',
          type: 'ignored_comment',
          severity: 'warning',
          reference: `${b.guestName} (${b.bookingId})`,
          apiAction: 'Comment parser',
          apiOutcome: 'Comment not yet parsed while guest is waiting',
          message: `Arrived guest ${b.guestName} (${b.bookingId}) has an unparsed comment: "${b.comment.slice(0, 80)}"`,
          rootCause: 'Guest arrived before comment constraint analysis completed.',
          recommendedFix:
            'Ensure ensureBookingCommentAnalyzed() executes before computeOptimalAssignments() on every arrival.',
          source: 'live_audit',
        });
      }
    } else if (b.status === 'confirmed') {
      commentPending += 1;
    } else if (b.status === 'left') {
      commentFailed += 1;
    }
  }

  // =========================================================================
  // 3. CLEANING (10 pts)
  // =========================================================================
  const hkActive = input.housekeepingQueue.filter((j) => j.status !== 'done');
  let cleanMissed = 0;
  for (const job of hkActive) {
    const rem = diffHotelMinutes(ht, job.deadline);
    if (rem !== null && rem < 0) {
      cleanMissed += 1;
      liveAlerts.push({
        id: `live:clean-overdue:${job.room}`,
        timestamp: nowIso,
        hotelTime: ht,
        category: 'cleaning',
        type: 'cleaning_overdue',
        severity: 'critical',
        reference: `Room ${job.room}`,
        apiAction: job.status === 'in_progress' ? 'POST /clean (in progress)' : 'POST /clean (queued)',
        apiOutcome: `Overdue by ${Math.abs(rem)} hotel min (deadline ${job.deadline})`,
        message: `Cleaning in room ${job.room} is ${Math.abs(rem)}m past the 4-hour deadline (${job.deadline}).`,
        rootCause:
          'Cleaner capacity cap (max 2) or transient 409 cleaner-busy responses delayed turnaround past the 4-hour SLA.',
        recommendedFix:
          'Prioritize approaching 4h deadlines and waiting-guest demand rooms, and retry transient 409 cleaner-busy errors promptly after the stated time.',
        source: 'live_audit',
      });
    } else if (rem !== null && rem <= 30) {
      liveAlerts.push({
        id: `live:clean-delayed:${job.room}`,
        timestamp: nowIso,
        hotelTime: ht,
        category: 'cleaning',
        type: 'cleaning_delayed',
        severity: 'warning',
        reference: `Room ${job.room}`,
        apiAction: job.status === 'in_progress' ? 'POST /clean (in progress)' : 'POST /clean (queued)',
        apiOutcome: `${rem} hotel min remaining (deadline ${job.deadline})`,
        message: `Room ${job.room} cleaning deadline (${job.deadline}) is approaching (${rem}m left).`,
        rootCause: 'Room has remained dirty close to the 4-hour turnaround limit.',
        recommendedFix: 'Keep room elevated in the housekeeping queue ahead of less urgent checkouts.',
        source: 'live_audit',
      });
    }
  }
  const cleanLateDone = Math.max(0, input.counters.cleaningsCompleted - input.counters.cleaningsWithin4h);
  const cleanFailed = runtimeIncidents.filter(
    (i) => i.category === 'cleaning' && i.type === 'api_mutation_error'
  ).length;

  // =========================================================================
  // 4. MESSAGES AND REPAIRS (20 pts)
  // =========================================================================
  let msgSuccess = 0;
  let msgFailed = 0;
  let msgPending = 0;
  let msgMissed = 0;
  let msgValidationFailures = 0;

  for (const m of input.messages) {
    const det = classifyMessageDeterministic(m.text);
    if (!m.replied) {
      msgPending += 1;
      const rem = diffHotelMinutes(ht, m.slaDeadline);
      if (rem !== null && rem < 0) {
        msgMissed += 1;
        liveAlerts.push({
          id: `live:msg-overdue:${m.messageId}`,
          timestamp: nowIso,
          hotelTime: ht,
          category: 'messages_and_repairs',
          type: 'message_sla_missed',
          severity: 'critical',
          reference: `Message ${m.messageId}${m.room ? ` (Room ${m.room})` : ''}`,
          apiAction: 'POST /reply (pending)',
          apiOutcome: `SLA missed by ${Math.abs(rem)} hotel min (deadline ${m.slaDeadline})`,
          message: `Guest message ${m.messageId} missed its response SLA (${m.slaDeadline}).`,
          rootCause: 'Reply was delayed or failed upstream before deadline.',
          recommendedFix: 'Keep safety messages at Priority A (30m SLA) and normal messages at Priority C (2h SLA).',
          source: 'live_audit',
        });
      }
      continue;
    }

    // Replied message SLA check
    const slaRem = diffHotelMinutes(m.repliedAt ?? ht, m.slaDeadline);
    const onTime = slaRem === null || slaRem >= 0;
    if (!onTime) {
      msgMissed += 1;
      liveAlerts.push({
        id: `live:msg-late:${m.messageId}`,
        timestamp: nowIso,
        hotelTime: m.repliedAt ?? ht,
        category: 'messages_and_repairs',
        type: 'message_sla_missed',
        severity: 'warning',
        reference: `Message ${m.messageId}`,
        apiAction: 'POST /reply',
        apiOutcome: `Replied late at ${m.repliedAt} (deadline ${m.slaDeadline})`,
        message: `Message ${m.messageId} was replied late at ${m.repliedAt} (SLA ${m.slaDeadline}).`,
        rootCause: 'Engine cycle spent time on lower-priority work before sending reply.',
        recommendedFix: 'Prioritize message processing ahead of housekeeping and background comment prefetch.',
        source: 'live_audit',
      });
    }

    // Topic precision cross-check
    const missingTopics = det.topics.filter((t) => !m.topics.includes(t));
    const spuriousQuestion =
      m.topics.includes('question') &&
      !det.topics.includes('question') &&
      m.topics.some((t) => t !== 'question');
    const expectedEscalate = m.topics.includes('safety') || m.topics.includes('refund') || det.escalate;
    const escalateMismatch = m.escalate !== expectedEscalate;

    if (missingTopics.length > 0 || spuriousQuestion) {
      msgValidationFailures += 1;
      const details: string[] = [];
      if (missingTopics.length > 0) details.push(`missing [${missingTopics.join(', ')}]`);
      if (spuriousQuestion) details.push(`extra [question] tag on specific request`);
      liveAlerts.push({
        id: `live:msg-topic:${m.messageId}`,
        timestamp: nowIso,
        hotelTime: m.repliedAt ?? m.receivedAt ?? ht,
        category: 'messages_and_repairs',
        type: 'message_topic_mismatch',
        severity: missingTopics.includes('safety') || missingTopics.includes('refund') ? 'critical' : 'warning',
        reference: `Message ${m.messageId}`,
        apiAction: 'POST /reply',
        apiOutcome: `Sent topics [${m.topics.join(', ')}]`,
        message: `Possible topic mismatch on ${m.messageId}: ${details.join('; ')}.`,
        rootCause: `Message classification diverged from deterministic rule check (expected [${det.topics.join(', ')}]).`,
        recommendedFix:
          'Review multilingual keywords and avoid blanket question-mark tagging for polite service requests.',
        source: 'live_audit',
      });
    }

    if (escalateMismatch) {
      msgValidationFailures += 1;
      liveAlerts.push({
        id: `live:msg-esc:${m.messageId}`,
        timestamp: nowIso,
        hotelTime: m.repliedAt ?? m.receivedAt ?? ht,
        category: 'messages_and_repairs',
        type: 'message_escalation_mismatch',
        severity: expectedEscalate ? 'critical' : 'warning',
        reference: `Message ${m.messageId}`,
        apiAction: 'POST /reply',
        apiOutcome: `escalate=${m.escalate} (expected ${expectedEscalate})`,
        message: `Escalation mismatch on ${m.messageId}: sent escalate=${m.escalate}, expected ${expectedEscalate}.`,
        rootCause: 'Escalation flag did not match the strict safety/refund rule.',
        recommendedFix: 'Enforce escalate = topics.includes("safety") || topics.includes("refund").',
        source: 'live_audit',
      });
    }

    // Repair-logging cross-check
    const hasMaintenanceJob = m.room
      ? input.maintenanceQueue.some((j) => j.room === m.room || j.sourceMessageId === m.messageId)
      : false;
    if ((m.requiresRepair || det.requiresRepair) && m.room && !hasMaintenanceJob) {
      msgValidationFailures += 1;
      liveAlerts.push({
        id: `live:repair-unlogged:${m.messageId}`,
        timestamp: nowIso,
        hotelTime: m.receivedAt ?? ht,
        category: 'messages_and_repairs',
        type: 'repair_unlogged',
        severity: 'critical',
        reference: `Message ${m.messageId} / Room ${m.room}`,
        apiAction: 'POST /repair (missing)',
        apiOutcome: 'No maintenance job created for reported fault',
        message: `Repair requested in ${m.messageId} for room ${m.room}, but no maintenance job is logged.`,
        rootCause: 'Repair keyword or room reference was missed when the message event arrived.',
        recommendedFix: 'Backfill msg.room from the guest booking and add multilingual fault keywords.',
        source: 'live_audit',
      });
    }

    if (onTime && missingTopics.length === 0 && !spuriousQuestion && !escalateMismatch) {
      msgSuccess += 1;
    } else {
      msgFailed += 1;
    }
  }

  // Maintenance queue audit
  let repairPending = 0;
  let repairMissed = 0;
  let repairSuccess = input.counters.repairsWithin2h;
  for (const job of input.maintenanceQueue) {
    if (job.status === 'done') {
      continue;
    }
    if (job.status === 'queued') {
      repairPending += 1;
      const rem = diffHotelMinutes(ht, job.deadline);
      if (rem !== null && rem < 0) {
        repairMissed += 1;
        liveAlerts.push({
          id: `live:rep-overdue:${job.id}`,
          timestamp: nowIso,
          hotelTime: ht,
          category: 'messages_and_repairs',
          type: 'repair_overdue',
          severity: 'critical',
          reference: `Room ${job.room} (${job.id})`,
          apiAction: 'POST /repair (queued)',
          apiOutcome: `Overdue by ${Math.abs(rem)} hotel min (deadline ${job.deadline})`,
          message: `Repair for room ${job.room} (${job.issue}) is ${Math.abs(rem)}m past the 2-hour deadline (${job.deadline}).`,
          rootCause: 'Single-technician capacity queue or failed dispatch prevented starting repair within 2h.',
          recommendedFix: 'Prioritize urgent/safety repairs first and verify room mapping on incoming messages.',
          source: 'live_audit',
        });
      } else if (rem !== null && rem <= 20) {
        liveAlerts.push({
          id: `live:rep-delayed:${job.id}`,
          timestamp: nowIso,
          hotelTime: ht,
          category: 'messages_and_repairs',
          type: 'repair_delayed',
          severity: 'warning',
          reference: `Room ${job.room} (${job.id})`,
          apiAction: 'POST /repair (queued)',
          apiOutcome: `${rem} hotel min left (deadline ${job.deadline})`,
          message: `Repair for room ${job.room} (${job.issue}) is approaching its 2h deadline (${rem}m left).`,
          rootCause: 'Technician is currently occupied on another job or retry cooldown is active.',
          recommendedFix: 'Monitor technician completion event and dispatch immediately when free.',
          source: 'live_audit',
        });
      }
    }
  }
  if (repairSuccess === 0 && input.counters.repairsCompleted > 0) {
    repairSuccess = input.counters.repairsCompleted;
  }
  const msgRepairApiErrors = runtimeIncidents.filter(
    (i) => i.category === 'messages_and_repairs' && i.type === 'api_mutation_error'
  ).length;

  // =========================================================================
  // 5. UNEXPECTED NOTICE (25 pts)
  // =========================================================================
  let noticeSuccess = 0;
  let noticeFailed = 0;
  let noticePending = 0;
  let noticeMissed = 0;
  let noticeValidationFailures = 0;

  for (const n of input.notices) {
    for (const action of n.proposedActions) {
      if (action.status === 'executed') {
        noticeSuccess += 1;
      } else if (action.status === 'failed') {
        noticeFailed += 1;
      } else if (action.status === 'pending') {
        noticePending += 1;
        const rem = diffHotelMinutes(ht, n.deadline);
        if (action.verdict === 'paused_risky') {
          liveAlerts.push({
            id: `live:notice-paused:${n.noticeId}:${action.id}`,
            timestamp: nowIso,
            hotelTime: ht,
            category: 'unexpected_notice',
            type: 'notice_action_paused',
            severity: rem !== null && rem <= 15 ? 'critical' : 'warning',
            reference: `Notice ${n.noticeId}${action.payload.room ? ` / Room ${action.payload.room}` : ''}`,
            apiAction: action.type,
            apiOutcome: 'Paused for operator approval',
            message: `Risky notice action paused (${n.noticeId}): ${action.description}.`,
            rootCause: action.reason || 'High-risk action (such as relocating an occupied guest) requires confirmation.',
            recommendedFix: 'Review and approve/dismiss in Critical Notices before the notice deadline.',
            source: 'live_audit',
          });
        } else if (rem !== null && rem < 0) {
          noticeMissed += 1;
          liveAlerts.push({
            id: `live:notice-overdue:${n.noticeId}:${action.id}`,
            timestamp: nowIso,
            hotelTime: ht,
            category: 'unexpected_notice',
            type: 'notice_deadline_risk',
            severity: 'critical',
            reference: `Notice ${n.noticeId}`,
            apiAction: action.type,
            apiOutcome: `Pending past deadline ${n.deadline}`,
            message: `Notice action pending past deadline (${n.deadline}): ${action.description}.`,
            rootCause: 'Action was not executed before the operational deadline stated in the notice.',
            recommendedFix: 'Execute or verify remaining actions in the Critical Notices panel.',
            source: 'live_audit',
          });
        }
      }
      if (action.verdict === 'rejected_invalid') {
        noticeValidationFailures += 1;
      }
    }
  }

  // =========================================================================
  // BUILD CATEGORY SUMMARIES (NO FABRICATED DEDUCTIONS!)
  // =========================================================================
  function buildCategory(params: {
    key: AssessmentCategoryKey;
    successfulOperations: number;
    failedOperations: number;
    pendingTasks: number;
    missedDeadlines: number;
    validationFailures: number;
  }): CategoryPerformance {
    const meta = CATEGORY_WEIGHTS[params.key];
    const alerts = categoryIncidents(params.key);
    const hasCritical = alerts.some((a) => a.severity === 'critical');
    const hasWarning = alerts.some((a) => a.severity === 'warning');
    const evaluated =
      params.successfulOperations +
      params.failedOperations +
      params.missedDeadlines;

    const observedPassRatePct =
      evaluated > 0
        ? Math.max(0, Math.min(100, round1((params.successfulOperations / evaluated) * 100)))
        : null;

    const estimatedPoints =
      observedPassRatePct !== null
        ? round1((observedPassRatePct / 100) * meta.maxPoints)
        : null;

    const potentialLossReasons = [...new Set(alerts.map((a) => a.message))].slice(0, 8);
    const { status, lossStatus } = computeCategoryStatus({
      evaluated,
      failed: params.failedOperations,
      missed: params.missedDeadlines,
      validationFailures: params.validationFailures,
      hasWarningAlerts: hasWarning,
      hasCriticalAlerts: hasCritical,
    });

    return {
      key: params.key,
      label: meta.label,
      maxPoints: meta.maxPoints,
      successfulOperations: params.successfulOperations,
      failedOperations: params.failedOperations,
      pendingTasks: params.pendingTasks,
      missedDeadlines: params.missedDeadlines,
      validationFailures: params.validationFailures,
      evaluatedOperations: evaluated,
      observedPassRatePct,
      estimatedPoints,
      potentialLossStatus: lossStatus,
      potentialLossReasons,
      status,
    };
  }

  const categories: CategoryPerformance[] = [
    buildCategory({
      key: 'room_allocation',
      successfulOperations: Math.max(input.counters.arrivalsWithin30m, allocAssigned.length),
      failedOperations: allocLeft.length + allocUnconfirmed + allocApiErrors,
      pendingTasks: allocWaiting.length,
      missedDeadlines: allocMissed,
      validationFailures: allocValidationFailures,
    }),
    buildCategory({
      key: 'guest_comments',
      successfulOperations: commentSuccess,
      failedOperations: commentFailed,
      pendingTasks: commentPending,
      missedDeadlines: 0,
      validationFailures: commentValidationFailures,
    }),
    buildCategory({
      key: 'cleaning',
      successfulOperations: input.counters.cleaningsWithin4h,
      failedOperations: cleanFailed + cleanLateDone,
      pendingTasks: hkActive.length,
      missedDeadlines: cleanMissed + cleanLateDone,
      validationFailures: 0,
    }),
    buildCategory({
      key: 'messages_and_repairs',
      successfulOperations: msgSuccess + repairSuccess,
      failedOperations: msgFailed + msgRepairApiErrors,
      pendingTasks: msgPending + repairPending,
      missedDeadlines: msgMissed + repairMissed,
      validationFailures: msgValidationFailures,
    }),
    buildCategory({
      key: 'unexpected_notice',
      successfulOperations: noticeSuccess,
      failedOperations: noticeFailed,
      pendingTasks: noticePending,
      missedDeadlines: noticeMissed,
      validationFailures: noticeValidationFailures,
    }),
  ];

  // Combine runtime + live audit incidents, deduplicate by id, sort critical first then newest
  const seenIds = new Set<string>();
  const allIncidents: MonitorIncident[] = [];
  for (const inc of [...liveAlerts, ...runtimeIncidents]) {
    if (seenIds.has(inc.id)) continue;
    seenIds.add(inc.id);
    allIncidents.push(inc);
  }
  const sevRank = { critical: 0, warning: 1, info: 2 };
  allIncidents.sort((a, b) => {
    if (sevRank[a.severity] !== sevRank[b.severity]) {
      return sevRank[a.severity] - sevRank[b.severity];
    }
    return b.timestamp.localeCompare(a.timestamp);
  });

  const evaluatedCategories = categories.filter((c) => c.estimatedPoints !== null);
  const estimatedTotalPoints =
    evaluatedCategories.length > 0
      ? round1(evaluatedCategories.reduce((acc, c) => acc + (c.estimatedPoints ?? 0), 0))
      : null;

  const diagnosticItems: DiagnosticReportItem[] = allIncidents.map((inc) => ({
    id: inc.id,
    timestamp: inc.timestamp,
    hotelTime: inc.hotelTime ?? ht ?? '—',
    category: inc.category,
    categoryLabel: CATEGORY_WEIGHTS[inc.category].label,
    severity: inc.severity,
    reference: inc.reference,
    apiAction: inc.apiAction ?? '—',
    outcome: inc.apiOutcome,
    rootCause: inc.rootCause,
    recommendedFix: inc.recommendedFix,
  }));

  return {
    generatedAt: nowIso,
    hotelTime: ht,
    totalOfficialMaxPoints: 100,
    estimatedScoreNote: ESTIMATED_SCORE_NOTE,
    estimatedTotalPoints,
    evaluatedCategoriesCount: evaluatedCategories.length,
    categories,
    activeAlerts: allIncidents.slice(0, 60),
    incidentCount: allIncidents.length,
    criticalCount: allIncidents.filter((i) => i.severity === 'critical').length,
    warningCount: allIncidents.filter((i) => i.severity === 'warning').length,
    diagnosticItems: diagnosticItems.slice(0, 120),
  };
}
