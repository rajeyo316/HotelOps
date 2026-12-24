import {
  NoticeConditionType,
  NoticeObligation,
  NoticeState,
  ProposedNoticeAction,
  RoomState,
} from '../src/shared/types.ts';
import { SLA_MINUTES, WORKER_CAPACITY } from '../src/shared/rules.ts';
import { addHotelMinutes, diffHotelMinutes } from '../src/shared/time.ts';

/**
 * Pure, deterministic obligation builder, deadline feasibility analyzer,
 * and authoritative room-state verifier for unexpected operational notices.
 *
 * Never hardcodes any specific practice notice ID or room list — derives
 * conditions purely from the notice text, affected rooms, and proposed actions.
 */

export function extractNoticeConditions(text: string): {
  conditions: NoticeConditionType[];
  relocationRequired: boolean;
  isReopen: boolean;
  ambiguityAlert?: string;
} {
  const lower = (text ?? '').toLowerCase();

  const isReopen = /\b(reopen|available again|back in service|cleared|no longer restricted|resume normal)\b/.test(
    lower
  );

  const explicitVacancy =
    /\b(empty|vacant|vacate|vacated|no guests|unoccupied|clear out|must be moved|needs? to be moved|relocat\w*|evacuat\w*|closed|out of service|shut down|shutdown|unavailable|do not assign|avoid assigning|blocked|keep empty|stay empty|quarantine|unsafe|water shut|power out|fumigat\w*|renov\w*|paint\w*)\b/.test(
      lower
    );

  const wantsReady =
    /\b(ready|prepared|prep\b|vip|inspection|inspector|safety check|audit|turnover|turn over|spotless|fresh|deep clean|sanitize|clean|housekeeping|reset)\b/.test(
      lower
    );

  const wantsRepair =
    /\b(repair|fix|fixed|broken|maintenance|technician|fault|defect|leak\w*|out of order|plumbing|electrical|wiring|boiler|hvac|heating|aircon|air conditioning|door lock|broken lock|window stuck|shower|toilet|sink|lamp|bulb)\b/.test(
      lower
    ) ||
    /\b(maintenance|boiler|plumbing|electrical|hvac|elevator|lift|equipment)\s+inspect/.test(lower);

  const wantsReserve =
    explicitVacancy ||
    /\b(ready|reserve\w*|hold\b|set aside|keep (?:free|clear|open|empty)|block\b|inspection|inspector|must be empty|cannot be used|no new guests|no arrivals)\b/.test(
      lower
    );

  const conditions = new Set<NoticeConditionType>();
  if (!isReopen) {
    if (explicitVacancy || /\b(ready for|be ready|must be ready|prepare)\b/.test(lower)) {
      conditions.add('vacant');
    }
    if (wantsReserve) {
      conditions.add('restricted');
    }
    if (wantsReady) {
      conditions.add('clean');
    }
    if (wantsRepair) {
      conditions.add('repaired');
    }
  }

  // Flag genuine ambiguity when notice requests action but states neither rooms nor reopen nor clear target
  const mentionsAction = explicitVacancy || wantsReady || wantsRepair;
  const ambiguityAlert =
    !isReopen && !mentionsAction
      ? 'Notice wording does not clearly specify room-readiness, vacancy, cleaning, or repair obligations. Operator review required.'
      : undefined;

  return {
    conditions: [...conditions],
    relocationRequired: explicitVacancy,
    isReopen,
    ambiguityAlert,
  };
}

/**
 * Converts a notice's affected rooms, text semantics, and any Gemini-proposed actions
 * into structured per-room NoticeObligation records with dependencies and latest feasible start times.
 */
export function buildNoticeObligations(params: {
  noticeId: string;
  text: string;
  deadline?: string;
  affectedRooms: string[];
  proposedActions: Array<{
    type: ProposedNoticeAction['type'];
    payload: ProposedNoticeAction['payload'];
  }>;
  rooms: RoomState[];
  hotelTime: string | null;
}): {
  obligations: NoticeObligation[];
  relocationRequired: boolean;
  ambiguityAlert?: string;
} {
  const { conditions: baseConditions, relocationRequired, isReopen, ambiguityAlert } =
    extractNoticeConditions(params.text);

  if (isReopen) {
    return { obligations: [], relocationRequired: false };
  }

  const roomMap = new Map(params.rooms.map((r) => [r.room, r]));
  const targetRooms = new Set<string>(params.affectedRooms.filter((r) => roomMap.has(r)));

  // Union any valid rooms referenced directly by proposed actions (e.g. Gemini caught phrasing regex missed)
  const extraConditionsByRoom = new Map<string, Set<NoticeConditionType>>();
  const addExtra = (roomId: string, cond: NoticeConditionType) => {
    if (!roomMap.has(roomId)) return;
    targetRooms.add(roomId);
    let s = extraConditionsByRoom.get(roomId);
    if (!s) {
      s = new Set();
      extraConditionsByRoom.set(roomId, s);
    }
    s.add(cond);
  };

  for (const act of params.proposedActions) {
    const rm = act.payload.room;
    if (!rm) continue;
    if (act.type === 'restrict_room') {
      addExtra(rm, 'restricted');
    } else if (act.type === 'clean') {
      addExtra(rm, 'clean');
    } else if (act.type === 'repair') {
      addExtra(rm, 'repaired');
    } else if (act.type === 'assign' && act.payload.booking_id) {
      // Only treat as relocation if booking currently occupies a different room mentioned in affectedRooms
      const rmState = roomMap.get(rm);
      if (rmState && !rmState.occupied) {
        // target destination, not an obligation room
      }
    }
  }

  if (targetRooms.size === 0) {
    return {
      obligations: [],
      relocationRequired,
      ambiguityAlert:
        ambiguityAlert ??
        'Notice did not identify specific valid room numbers. Confirm target rooms manually.',
    };
  }

  const sortedRooms = [...targetRooms].sort();
  const obligations: NoticeObligation[] = sortedRooms.map((roomId) => {
    const conds = new Set<NoticeConditionType>([
      ...baseConditions,
      ...(extraConditionsByRoom.get(roomId) ?? []),
    ]);

    const roomState = roomMap.get(roomId);
    // If notice requires clean AND room is occupied, vacancy is an implicit dependency
    if (conds.has('clean') && roomState?.occupied) {
      conds.add('vacant');
    }

    const orderedConds: NoticeConditionType[] = (
      ['restricted', 'vacant', 'repaired', 'clean'] as NoticeConditionType[]
    ).filter((c) => conds.has(c));

    const dependencies: string[] = [];
    if (conds.has('vacant') && conds.has('clean')) {
      dependencies.push('vacant -> clean');
    }
    if (conds.has('repaired') && conds.has('clean')) {
      dependencies.push('repaired + clean');
    }
    if (conds.has('restricted')) {
      dependencies.push('reserve immediately against new arrivals');
    }

    return {
      id: `${params.noticeId}-obl-${roomId}`,
      room: roomId,
      requiredConditions: orderedConds,
      dependencies,
      deadline: params.deadline,
      estimatedDurationMinutes: 0,
      latestStartTime: params.deadline,
      feasible: null,
      status: 'pending',
      unmetConditions: orderedConds,
    };
  });

  const evaluated = evaluateObligationsAgainstState({
    obligations,
    rooms: params.rooms,
    hotelTime: params.hotelTime,
    deadline: params.deadline,
  });

  return {
    obligations: evaluated,
    relocationRequired,
    ambiguityAlert,
  };
}

function estimateRemainingMinutes(
  expectedFinish: string | undefined,
  defaultMinutes: number,
  hotelTime: string | null
): number {
  if (!expectedFinish || !hotelTime) return defaultMinutes;
  const rem = diffHotelMinutes(hotelTime, expectedFinish);
  if (rem === null) return defaultMinutes;
  return Math.max(0, Math.min(defaultMinutes, Math.ceil(rem)));
}

/**
 * Evaluates every obligation directly against live RoomState and calculates
 * a capacity-aware duration estimate, latest start time, and status
 * (accounting for 2 cleaners x 30m and 1 repair tech x 45m).
 */
export function evaluateObligationsAgainstState(params: {
  obligations: NoticeObligation[];
  rooms: RoomState[];
  hotelTime: string | null;
  deadline?: string;
}): NoticeObligation[] {
  const roomMap = new Map(params.rooms.map((r) => [r.room, r]));
  const deadline = params.deadline;
  const remainingUntilDeadline =
    deadline && params.hotelTime ? diffHotelMinutes(params.hotelTime, deadline) : null;

  // Compute aggregate serial/parallel bottleneck across all obligations in this notice
  let repairQueuedCount = 0;
  let cleanQueuedCount = 0;
  const repairInProgressRemaining = Math.max(0, ...params.rooms
    .filter((room) => room.repairing)
    .map((room) => estimateRemainingMinutes(room.repairExpectedFinish, SLA_MINUTES.REPAIR_DURATION, params.hotelTime)));
  const cleanerSlots = params.rooms
    .filter((room) => room.cleaning)
    .map((room) => estimateRemainingMinutes(room.cleaningExpectedFinish, SLA_MINUTES.CLEANING_DURATION, params.hotelTime));
  while (cleanerSlots.length < WORKER_CAPACITY.CLEANERS) cleanerSlots.push(0);

  for (const obl of params.obligations) {
    const room = roomMap.get(obl.room);
    if (!room) continue;
    if (obl.requiredConditions.includes('repaired')) {
      if (!room.repairing && (room.needsRepair || room.outOfOrder || obl.unmetConditions.includes('repaired'))) {
        // Only count as needing repair if not already satisfied
        const alreadyDone = !room.repairing && !room.needsRepair && !room.outOfOrder && obl.status === 'satisfied';
        if (!alreadyDone) repairQueuedCount += 1;
      }
    }
    if (obl.requiredConditions.includes('clean') && !room.cleaning && (!room.clean || room.occupied)) {
      cleanQueuedCount += 1;
    }
  }

  // Serial time for 1 repair tech (45m each)
  const includesActiveRepair = params.obligations.some((obligation) =>
    obligation.requiredConditions.includes('repaired') && roomMap.get(obligation.room)?.repairing
  );
  const batchRepairMinutes = repairQueuedCount || includesActiveRepair
    ? repairInProgressRemaining + repairQueuedCount * SLA_MINUTES.REPAIR_DURATION
    : 0;
  // Parallel wave time for 2 cleaners (30m each)
  let batchCleanMinutes = 0;
  for (let job = 0; job < cleanQueuedCount; job++) {
    cleanerSlots.sort((a, b) => a - b);
    cleanerSlots[0] += SLA_MINUTES.CLEANING_DURATION;
    batchCleanMinutes = Math.max(batchCleanMinutes, cleanerSlots[0]);
  }

  // If both repair & clean are queued on the same rooms, conservative serial bound is repair + 1 clean wave;
  // otherwise parallel max(batchRepairMinutes, batchCleanMinutes).
  const hasBothRepairAndClean = params.obligations.some(
    (o) =>
      o.requiredConditions.includes('repaired') &&
      o.requiredConditions.includes('clean') &&
      o.unmetConditions.includes('clean')
  );
  const batchDuration = hasBothRepairAndClean
    ? Math.max(batchCleanMinutes, batchRepairMinutes + Math.min(batchCleanMinutes, SLA_MINUTES.CLEANING_DURATION))
    : Math.max(batchRepairMinutes, batchCleanMinutes);

  return params.obligations.map((obl) => {
    const room = roomMap.get(obl.room);
    if (!room) {
      return {
        ...obl,
        unmetConditions: obl.requiredConditions,
        feasible: false,
        feasibilityNote: `Room ${obl.room} not found in live inventory`,
        status: 'infeasible',
        lastVerifiedAt: params.hotelTime ?? obl.lastVerifiedAt,
      };
    }

    const unmet: NoticeConditionType[] = [];
    let inProgress = false;
    let roomDuration = 0;

    for (const cond of obl.requiredConditions) {
      if (cond === 'restricted') {
        if (!room.noticeRestricted) {
          unmet.push('restricted');
        }
      } else if (cond === 'vacant') {
        if (room.occupied) {
          unmet.push('vacant');
        }
      } else if (cond === 'clean') {
        if (room.cleaning) {
          unmet.push('clean');
          inProgress = true;
          roomDuration += estimateRemainingMinutes(
            room.cleaningExpectedFinish,
            SLA_MINUTES.CLEANING_DURATION,
            params.hotelTime
          );
        } else if (!room.clean) {
          unmet.push('clean');
          roomDuration += SLA_MINUTES.CLEANING_DURATION;
        }
      } else if (cond === 'repaired') {
        if (room.repairing) {
          unmet.push('repaired');
          inProgress = true;
          roomDuration += estimateRemainingMinutes(
            room.repairExpectedFinish,
            SLA_MINUTES.REPAIR_DURATION,
            params.hotelTime
          );
        } else if (room.needsRepair || room.outOfOrder) {
          unmet.push('repaired');
          roomDuration += SLA_MINUTES.REPAIR_DURATION;
        }
      }
    }

    const effectiveDuration = Math.max(roomDuration, unmet.length > 0 ? batchDuration : 0);
    const effectiveDeadline = obl.deadline ?? deadline;
    const latestStartTime =
      effectiveDeadline && effectiveDuration > 0
        ? addHotelMinutes(effectiveDeadline, -effectiveDuration)
        : effectiveDeadline;

    const rem =
      effectiveDeadline && params.hotelTime
        ? diffHotelMinutes(params.hotelTime, effectiveDeadline)
        : remainingUntilDeadline;

    let feasible: boolean | null = null;
    let feasibilityNote: string | undefined;
    let status: NoticeObligation['status'] = 'pending';

    if (unmet.length === 0) {
      feasible = true;
      status = 'satisfied';
      feasibilityNote = 'All required room conditions verified against live state.';
    } else if (rem !== null && rem < 0) {
      feasible = false;
      status = 'overdue';
      feasibilityNote = `Deadline ${effectiveDeadline} passed with unmet condition(s): ${unmet.join(', ')}.`;
    } else if (rem !== null && roomDuration > rem) {
      feasible = false;
      status = 'infeasible';
      feasibilityNote = `Requires ~${roomDuration}m, only ${Math.round(rem)}m left until ${effectiveDeadline}.`;
    } else if (rem !== null && effectiveDuration > rem && batchDuration > rem) {
      feasible = false;
      status = 'infeasible';
      feasibilityNote = `Combined notice work requires ~${batchDuration}m with current staff capacity (only ${Math.round(rem)}m left).`;
    } else if (inProgress) {
      feasible = true;
      status = 'in_progress';
      feasibilityNote =
        latestStartTime && rem !== null
          ? `Work in progress (${Math.round(rem)}m remaining until ${effectiveDeadline}).`
          : 'Work in progress.';
    } else {
      feasible = rem === null ? null : true;
      status = 'pending';
      feasibilityNote =
        latestStartTime && effectiveDuration > 0
          ? `Latest feasible start ${latestStartTime} (~${effectiveDuration}m needed).`
          : `Pending: ${unmet.join(', ')}.`;
    }

    return {
      ...obl,
      deadline: effectiveDeadline,
      estimatedDurationMinutes: effectiveDuration,
      latestStartTime,
      feasible,
      feasibilityNote,
      status,
      unmetConditions: unmet,
      lastVerifiedAt: params.hotelTime ?? obl.lastVerifiedAt,
    };
  });
}

/**
 * Returns the set of room IDs currently reserved by any active/unexpired notice
 * so ordinary guest arrivals can NEVER steal a room required for a notice.
 */
export function getNoticeReservedRoomIds(notices: Iterable<NoticeState>): Set<string> {
  const reserved = new Set<string>();
  for (const notice of notices) {
    if (notice.status === 'resolved') continue;
    const obligations = notice.obligations ?? [];
    for (const obl of obligations) {
      if (
        obl.requiredConditions.includes('restricted') ||
        obl.requiredConditions.includes('vacant') ||
        obl.requiredConditions.includes('clean')
      ) {
        reserved.add(obl.room);
      }
    }
    // Backwards compatibility: if a notice was constructed without obligations, still protect rooms with pending restrict_room
    if (obligations.length === 0) {
      for (const act of notice.proposedActions) {
        if (act.type === 'restrict_room' && act.status !== 'dismissed' && act.payload.room) {
          reserved.add(act.payload.room);
        }
      }
    }
  }
  return reserved;
}
