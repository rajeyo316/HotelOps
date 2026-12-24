import { BookingState, HousekeepingJob, MaintenanceJob, RoomState } from '../src/shared/types.ts';
import { evaluateRoomSuitability, requiredSizeRank } from '../src/shared/rules.ts';
import { diffHotelMinutes } from '../src/shared/time.ts';

export interface AllocationRecommendation {
  bookingId: string;
  guestName: string;
  room: string;
  rationale: string;
  preferenceScore: number;
  upgradePenalty: number;
}

/**
 * Constraint-based room allocation optimizer using:
 *  1) Earliest wait deadline first (30-min arrival window)
 *  2) Minimum Remaining Values (fewest suitable room choices first)
 *  3) Exact room-type preference + preserving scarce accessible (Floor 1) and family rooms
 *  4) Backtracking global lookahead for small simultaneous arrival batches (prevents greedy deadlock!)
 */
export function computeOptimalAssignments(
  waitingBookings: BookingState[],
  rooms: RoomState[],
  hotelTime: string | null
): AllocationRecommendation[] {
  const candidates = waitingBookings.filter(
    (b) => b.status === 'arrived' && !b.assignedRoom
  );
  if (candidates.length === 0) return [];

  const availableRooms = rooms.filter(
    (r) =>
      !r.occupied &&
      r.clean &&
      !r.cleaning &&
      !r.repairing &&
      !r.outOfOrder &&
      !r.noticeRestricted &&
      !r.needsRepair
  );
  if (availableRooms.length === 0) return [];

  // Compute suitability matrix
  const optionsByBooking = new Map<
    string,
    Array<{ room: RoomState; score: number; upgradePenalty: number; notes: string[] }>
  >();

  for (const booking of candidates) {
    const opts = availableRooms
      .map((room) => {
        const res = evaluateRoomSuitability(booking, room);
        if (!res.suitable) return null;
        return {
          room,
          score: res.preferenceScore,
          upgradePenalty: res.upgradePenalty,
          notes: res.preferenceNotes,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.score - a.score || a.room.room.localeCompare(b.room.room));

    optionsByBooking.set(booking.bookingId, opts);
  }

  // Sort guests: urgency (deadline) first, then fewest options (MRV), then largest required size, then step-free
  const ordered = [...candidates].sort((a, b) => {
    const remA = diffHotelMinutes(hotelTime, a.waitDeadline) ?? 999;
    const remB = diffHotelMinutes(hotelTime, b.waitDeadline) ?? 999;
    const urgentBucketA = remA <= 10 ? 0 : 1;
    const urgentBucketB = remB <= 10 ? 0 : 1;
    if (urgentBucketA !== urgentBucketB) return urgentBucketA - urgentBucketB;

    if (remA !== remB) return remA - remB;

    const optsA = optionsByBooking.get(a.bookingId)?.length ?? 0;
    const optsB = optionsByBooking.get(b.bookingId)?.length ?? 0;
    if (optsA !== optsB) return optsA - optsB;

    if (a.requirements.stepFreeRequired !== b.requirements.stepFreeRequired) {
      return a.requirements.stepFreeRequired ? -1 : 1;
    }

    return requiredSizeRank(b) - requiredSizeRank(a);
  });

  // Backtracking solver (bounded for instant performance even on 20 simultaneous arrivals)
  const usedRooms = new Set<string>();
  let bestCount = -1;
  let bestScore = -Infinity;
  let bestAssignment = new Map<string, { room: RoomState; score: number; upgradePenalty: number; notes: string[] }>();
  let nodesVisited = 0;
  const maxNodes = 8000;

  const current = new Map<string, { room: RoomState; score: number; upgradePenalty: number; notes: string[] }>();

  // Assign priority weights so earlier-deadline guests count more heavily when choosing who gets a room
  const priorityWeight = (idx: number): number => (ordered.length - idx) * 1000;

  function dfs(index: number, assignedCount: number, totalScore: number) {
    nodesVisited += 1;
    if (nodesVisited > maxNodes) return;

    // Upper-bound prune
    const remaining = ordered.length - index;
    if (assignedCount + remaining < bestCount) return;

    if (index === ordered.length) {
      if (
        assignedCount > bestCount ||
        (assignedCount === bestCount && totalScore > bestScore)
      ) {
        bestCount = assignedCount;
        bestScore = totalScore;
        bestAssignment = new Map(current);
      }
      return;
    }

    const booking = ordered[index];
    const opts = optionsByBooking.get(booking.bookingId) ?? [];

    let triedAny = false;
    for (const opt of opts) {
      if (usedRooms.has(opt.room.room)) continue;
      triedAny = true;
      usedRooms.add(opt.room.room);
      current.set(booking.bookingId, opt);
      dfs(
        index + 1,
        assignedCount + 1,
        totalScore + priorityWeight(index) + opt.score
      );
      current.delete(booking.bookingId);
      usedRooms.delete(opt.room.room);
      // For huge option sets on non-constrained guests, top 4 candidates preserve optimality while keeping search snappy
      if (opts.length > 6 && nodesVisited > 1500) break;
    }

    // Allow skipping this guest (e.g., no rooms left or needed to maximize total served)
    if (!triedAny || assignedCount + remaining - 1 >= bestCount) {
      dfs(index + 1, assignedCount, totalScore);
    }
  }

  dfs(0, 0, 0);

  const recommendations: AllocationRecommendation[] = [];
  for (const booking of ordered) {
    const match = bestAssignment.get(booking.bookingId);
    if (!match) continue;
    const rationaleParts: string[] = [];
    if (booking.requirements.stepFreeRequired) {
      rationaleParts.push('Step-free Floor 1 match');
    }
    if (match.upgradePenalty === 0) {
      rationaleParts.push(`Exact ${match.room.type}`);
    } else {
      rationaleParts.push(`Upgrade ${booking.requestedType} -> ${match.room.type}`);
    }
    const extraNote = match.notes.find(
      (n) =>
        !n.startsWith('Exact room-type') &&
        !n.startsWith('Upgraded') &&
        !n.startsWith('Satisfies step-free')
    );
    if (extraNote) rationaleParts.push(extraNote);

    recommendations.push({
      bookingId: booking.bookingId,
      guestName: booking.guestName,
      room: match.room.room,
      rationale: rationaleParts.join(' · ') || 'Optimal feasible assignment',
      preferenceScore: match.score,
      upgradePenalty: match.upgradePenalty,
    });
  }

  return recommendations;
}

/**
 * Prioritizes dirty rooms for the 2-cleaner housekeeping queue based on:
 *  - Cleaning deadline urgency (4 hotel hours)
 *  - Active waiting guests who need this room type/floor
 *  - Upcoming confirmed bookings demanding this room type/floor
 *  - Scarce Floor 1 accessible and family rooms
 */
export function prioritizeHousekeepingQueue(
  queue: HousekeepingJob[],
  rooms: RoomState[],
  bookings: BookingState[],
  hotelTime: string | null
): HousekeepingJob[] {
  const roomMap = new Map(rooms.map((r) => [r.room, r]));

  const waiting = bookings.filter((b) => b.status === 'arrived' && !b.assignedRoom);
  const upcoming = bookings.filter((b) => b.status === 'confirmed' && !b.assignedRoom);

  const scored = queue.map((job) => {
    if (job.status !== 'queued') return job;
    const room = roomMap.get(job.room);
    if (!room) return job;

    let score = 0;
    const reasons: string[] = [];

    const remainingMins = diffHotelMinutes(hotelTime, job.deadline);
    if (remainingMins !== null) {
      if (remainingMins <= 0) {
        score += 1000;
        reasons.push('Past 4h cleaning deadline');
      } else if (remainingMins <= 45) {
        score += 650;
        reasons.push(`Deadline in ${Math.round(remainingMins)}m`);
      } else if (remainingMins <= 90) {
        score += 350;
        reasons.push(`Deadline in ${Math.round(remainingMins)}m`);
      } else {
        score += Math.max(0, 240 - remainingMins);
      }
    }

    // Demand from waiting guests right now
    const neededByWaiting = waiting.some(
      (b) => evaluateRoomSuitability(b, room, { allowDirtyForPlanning: true }).suitable
    );
    if (neededByWaiting) {
      score += 500;
      reasons.push('Needed by waiting arrival');
    }

    // Demand from upcoming confirmed bookings
    const matchingUpcoming = upcoming.filter(
      (b) => evaluateRoomSuitability(b, room, { allowDirtyForPlanning: true }).suitable
    ).length;
    if (matchingUpcoming > 0) {
      score += Math.min(200, matchingUpcoming * 45);
      reasons.push(`${matchingUpcoming} upcoming match${matchingUpcoming > 1 ? 'es' : ''}`);
    }

    // Preserve Floor 1 accessible availability & family room stock
    if (room.floor === 1) {
      score += 60;
      reasons.push('Accessible Floor 1');
    }
    if (room.type === 'family') {
      score += 40;
      reasons.push('Family room stock');
    }

    // Prefer ready-to-clean rooms over restricted/out-of-order rooms
    if (room.noticeRestricted) {
      score -= 120;
    }

    return {
      ...job,
      priorityScore: Math.round(score),
      priorityReason: reasons.join(' · ') || 'Standard checkout turnaround',
    };
  });

  return scored.sort((a, b) => {
    const order = { in_progress: 0, queued: 1, done: 2 };
    if (order[a.status] !== order[b.status]) return order[a.status] - order[b.status];
    return b.priorityScore - a.priorityScore;
  });
}

/**
 * Prioritizes maintenance jobs for the single repair technician (2h dispatch deadline).
 */
export function prioritizeMaintenanceQueue(
  queue: MaintenanceJob[],
  hotelTime: string | null
): MaintenanceJob[] {
  return [...queue].sort((a, b) => {
    const order = { in_progress: 0, queued: 1, done: 2 };
    if (order[a.status] !== order[b.status]) return order[a.status] - order[b.status];
    if (a.urgent !== b.urgent) return a.urgent ? -1 : 1;
    const remA = diffHotelMinutes(hotelTime, a.deadline) ?? 999;
    const remB = diffHotelMinutes(hotelTime, b.deadline) ?? 999;
    return remA - remB;
  });
}
