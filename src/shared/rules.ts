import {
  ALLOWED_MESSAGE_TOPICS,
  BookingState,
  MessageTopic,
  ParsedBookingRequirements,
  RoomState,
  RoomType,
} from './types.ts';

export const ROOM_SIZE_RANK: Record<RoomType, 1 | 2 | 3> = {
  single: 1,
  double: 2,
  family: 3,
};

export const SLA_MINUTES = {
  ARRIVAL_WAIT: 30,
  CLEANING_DEADLINE: 240, // 4 hotel hours
  CLEANING_DURATION: 30,
  REPAIR_DISPATCH_DEADLINE: 120, // 2 hotel hours
  REPAIR_DURATION: 45,
  MESSAGE_NORMAL: 120, // 2 hotel hours
  MESSAGE_SAFETY: 30,
} as const;

export const WORKER_CAPACITY = {
  CLEANERS: 2,
  REPAIR: 1,
} as const;

/**
 * Derives room floor, position, type, and size rank strictly from the official numbering rule:
 *  - Rooms ending in 1 or 2 are single
 *  - Rooms ending in 3 or 4 are double
 *  - Rooms ending in 5 are family
 */
export function deriveRoomTopology(roomId: string): {
  floor: number;
  numberOnFloor: number;
  type: RoomType;
  sizeRank: 1 | 2 | 3;
} {
  const digits = String(roomId).replace(/\D/g, '');
  const numeric = Number(digits);
  if (!Number.isFinite(numeric) || numeric < 100) {
    return { floor: 1, numberOnFloor: 1, type: 'single', sizeRank: 1 };
  }
  const floor = Math.floor(numeric / 100);
  const numberOnFloor = numeric % 100;
  let type: RoomType = 'single';
  if (numberOnFloor === 3 || numberOnFloor === 4) {
    type = 'double';
  } else if (numberOnFloor === 5) {
    type = 'family';
  }
  return {
    floor,
    numberOnFloor,
    type,
    sizeRank: ROOM_SIZE_RANK[type],
  };
}

export function normalizeRoomType(raw: unknown): RoomType {
  const str = String(raw ?? '').trim().toLowerCase();
  if (str.includes('family') || str.includes('suite') || str === '3') {
    return 'family';
  }
  if (str.includes('double') || str.includes('twin') || str.includes('queen') || str.includes('king') || str === '2') {
    return 'double';
  }
  return 'single';
}

export function inferTypeFromPartySize(partySize: number): RoomType {
  if (partySize >= 3) return 'family';
  if (partySize === 2) return 'double';
  return 'single';
}

export function requiredSizeRank(booking: Pick<BookingState, 'requestedType' | 'partySize' | 'requirements'>): 1 | 2 | 3 {
  let rank = ROOM_SIZE_RANK[booking.requestedType] ?? 1;
  const partyRank = ROOM_SIZE_RANK[inferTypeFromPartySize(booking.partySize || 1)];
  if (partyRank > rank) rank = partyRank;
  if (booking.requirements?.mandatoryMinRoomType) {
    const reqRank = ROOM_SIZE_RANK[booking.requirements.mandatoryMinRoomType];
    if (reqRank > rank) rank = reqRank;
  }
  return rank;
}

export interface SuitabilityResult {
  suitable: boolean;
  reasons: string[];
  preferenceScore: number; // higher is better match
  upgradePenalty: number; // 0 exact, >0 upgrade
  preferenceNotes: string[];
}

/**
 * Checks whether a room satisfies all hard constraints for a booking,
 * and computes a transparent preference score for soft/optional requests.
 */
export function evaluateRoomSuitability(
  booking: BookingState,
  room: RoomState,
  options?: { allowDirtyForPlanning?: boolean; ignoreOccupied?: boolean }
): SuitabilityResult {
  const reasons: string[] = [];
  const preferenceNotes: string[] = [];
  let preferenceScore = 0;

  if (!options?.ignoreOccupied && room.occupied) {
    reasons.push('Room is currently occupied');
  }
  if (!options?.allowDirtyForPlanning && !room.clean) {
    reasons.push('Room is not clean');
  }
  if (room.cleaning) {
    reasons.push('Room is currently being cleaned');
  }
  if (room.repairing) {
    reasons.push('Room is undergoing repair');
  }
  if (room.outOfOrder) {
    reasons.push('Room is marked out of order');
  }
  if (room.noticeRestricted) {
    reasons.push(room.noticeRestrictionReason || 'Room restricted by operational notice');
  }

  // Size hierarchy: larger allowed, smaller strictly forbidden
  const minRank = requiredSizeRank(booking);
  if (room.sizeRank < minRank) {
    reasons.push(`Room type (${room.type}) is smaller than required`);
  }

  // Mandatory step-free access -> strictly Floor 1
  if (booking.requirements.stepFreeRequired && room.floor !== 1) {
    reasons.push('Guest requires step-free access (Floor 1 only)');
  }

  // Enforceable exact required floor constraint
  const reqFloor =
    booking.requirements.requiredFloor ?? booking.requirements.mandatoryFloor ?? null;
  if (reqFloor !== null && room.floor !== reqFloor) {
    reasons.push(`Mandatory floor ${reqFloor} required`);
  }

  // Enforceable minimum floor constraint (e.g. "floor 3 or higher")
  if (booking.requirements.minFloor !== null && room.floor < booking.requirements.minFloor) {
    reasons.push(`Mandatory minimum floor ${booking.requirements.minFloor} required (room is floor ${room.floor})`);
  }

  // Enforceable maximum floor constraint (e.g. "nothing above second floor")
  if (booking.requirements.maxFloor !== null && room.floor > booking.requirements.maxFloor) {
    reasons.push(`Mandatory maximum floor ${booking.requirements.maxFloor} required (room is floor ${room.floor})`);
  }

  // Enforceable explicit allowed floors set
  if (
    booking.requirements.allowedFloors !== null &&
    booking.requirements.allowedFloors.length > 0 &&
    !booking.requirements.allowedFloors.includes(room.floor)
  ) {
    reasons.push(`Room floor ${room.floor} is outside allowed floors [${booking.requirements.allowedFloors.join(', ')}]`);
  }

  // Enforceable excluded floors (hard constraint)
  const hardExcluded = booking.requirements.excludedFloors ?? [];
  if (hardExcluded.includes(room.floor)) {
    reasons.push(`Floor ${room.floor} excluded by guest requirement`);
  }

  // Explicit avoided rooms (e.g. from notice or comment)
  if (booking.requirements.avoidRooms.includes(room.room)) {
    reasons.push(`Room ${room.room} excluded by booking requirement`);
  }

  // Legacy avoidFloors check (treat as hard exclusion if not already caught)
  if (!hardExcluded.includes(room.floor) && booking.requirements.avoidFloors.includes(room.floor)) {
    reasons.push(`Floor ${room.floor} avoided/excluded by booking requirement`);
  }

  // Broken room penalty (if not already outOfOrder)
  if (room.needsRepair) {
    reasons.push('Room has an unresolved repair issue');
  }

  // Exact match vs upgrade
  const upgradeDelta = room.sizeRank - minRank;
  const upgradePenalty = Math.max(0, upgradeDelta);
  if (upgradeDelta === 0) {
    preferenceScore += 25;
    preferenceNotes.push('Exact room-type match');
  } else if (upgradeDelta === 1) {
    preferenceScore -= 18;
    preferenceNotes.push(`Upgraded from ${booking.requestedType} to ${room.type}`);
  } else if (upgradeDelta >= 2) {
    preferenceScore -= 38;
    preferenceNotes.push(`Double upgrade from ${booking.requestedType} to ${room.type}`);
  }

  // Preserve Floor 1 accessible rooms for guests who need them
  if (!booking.requirements.stepFreeRequired && room.floor === 1) {
    preferenceScore -= 22;
    preferenceNotes.push('Floor 1 preserved for step-free guests when possible');
  } else if (booking.requirements.stepFreeRequired && room.floor === 1) {
    preferenceScore += 40;
    preferenceNotes.push('Satisfies step-free Floor 1 requirement');
  }

  // Optional floor preferences
  if (booking.requirements.preferredFloors.includes(room.floor)) {
    preferenceScore += 18;
    preferenceNotes.push(`Matches preferred floor ${room.floor}`);
  }
  if (booking.requirements.preferHighFloor) {
    preferenceScore += room.floor * 5;
    preferenceNotes.push(`Floor ${room.floor} scored for high-floor preference`);
  }
  if (booking.requirements.preferLowFloor) {
    preferenceScore += (5 - room.floor) * 5;
    preferenceNotes.push(`Floor ${room.floor} scored for low-floor preference`);
  }

  // Exact requested room (if mentioned)
  if (booking.requirements.preferExactRoom === room.room) {
    preferenceScore += 35;
    preferenceNotes.push(`Matches requested room ${room.room}`);
  }

  // Quiet / away from elevator / near elevator using ONLY actual API attributes or floor heuristic
  if (booking.requirements.preferQuiet) {
    if (room.apiMeta.isQuiet === true) {
      preferenceScore += 20;
      preferenceNotes.push('Confirmed quiet attribute from hotel data');
    } else if (room.apiMeta.isQuiet === false) {
      preferenceScore -= 20;
      preferenceNotes.push('Marked non-quiet in hotel data');
    } else {
      // Only mild floor tie-breaker (higher floors generally quieter than lobby/floor 1)
      preferenceScore += room.floor >= 3 ? 6 : 0;
    }
  }

  if (booking.requirements.preferNearElevator && room.apiMeta.nearElevator === true) {
    preferenceScore += 15;
    preferenceNotes.push('Near elevator (API attribute)');
  }
  if (booking.requirements.preferAwayFromElevator && room.apiMeta.awayFromElevator === true) {
    preferenceScore += 15;
    preferenceNotes.push('Away from elevator (API attribute)');
  }

  return {
    suitable: reasons.length === 0,
    reasons,
    preferenceScore,
    upgradePenalty,
    preferenceNotes,
  };
}

/**
 * Deterministic fallback & validator for booking comments.
 * Never invents room attributes not supported by actual API data.
 */
export function parseBookingCommentDeterministic(
  rawComment: string | null | undefined,
  requestedType?: RoomType
): ParsedBookingRequirements {
  const text = (rawComment ?? '').trim();
  const lower = text.toLowerCase();

  if (!text) {
    return {
      rawComment: '',
      source: 'none',
      stepFreeRequired: false,
      mandatoryFloor: null,
      minFloor: null,
      maxFloor: null,
      requiredFloor: null,
      allowedFloors: null,
      excludedFloors: [],
      preferredFloors: [],
      avoidFloors: [],
      mandatoryMinRoomType: null,
      preferQuiet: false,
      preferHighFloor: false,
      preferLowFloor: false,
      preferNearElevator: false,
      preferAwayFromElevator: false,
      preferExactRoom: null,
      avoidRooms: [],
      adjacentGroupKey: null,
      notes: [],
      unsupportedRequests: [],
      confidence: 1,
    };
  }

  const notes: string[] = [];
  const unsupportedRequests: string[] = [];
  const preferredFloors: number[] = [];
  const avoidFloors: number[] = [];
  const excludedFloors: number[] = [];
  const avoidRooms: string[] = [];

  // Accessibility / step-free detection (English + multilingual)
  const stepFreeRequired =
    /\b(step[\s-]?free|wheelchair|mobility|limited mobility|no stairs|no steps|cannot climb stairs|can't climb stairs|can't do stairs|cannot do stairs|cannot manage stairs|can't manage stairs|struggle with stairs|hard to climb stairs|difficulty with stairs|unable to use stairs|bad knee|knee surgery|bad back|broken leg|uses? a cane|cane|elderly|ramp|ground floor only|first floor only|1st floor only|floor 1 only|accessible room|disabled access|walker|crutches|stroller access required|sin escaleras|silla de ruedas|accesible|sans escalier|fauteuil roulant|barrierefrei|rollstuhl|senza scale|sedia a rotelle)\b/.test(
      lower
    );
  if (stepFreeRequired) {
    notes.push('Mandatory step-free access: Floor 1 only');
  }

  let mandatoryFloor: number | null = null;
  let minFloor: number | null = null;
  let maxFloor: number | null = null;
  let allowedFloors: number[] | null = null;

  const parseFloorWord = (token: string | undefined): number | null => {
    if (!token) return null;
    const t = token.trim().toLowerCase();
    if (/^(1|1st|first|ground|primera|primer|1er|1re|premi[eè]r|erster|erste|erdgeschoss|primo|piano terra)$/.test(t)) return 1;
    if (/^(2|2nd|second|segunda|segundo|2e|2[eè]me|deuxi[eè]me|zweiter|zweite|secondo)$/.test(t)) return 2;
    if (/^(3|3rd|third|tercera|tercer|tercero|3e|3[eè]me|troisi[eè]me|dritter|dritte|terzo)$/.test(t)) return 3;
    if (/^(4|4th|fourth|top|cuarta|cuarto|4e|4[eè]me|quatri[eè]me|vierter|vierte|quarto|ultimo)$/.test(t)) return 4;
    return null;
  };

  const applyMin = (f: number) => {
    if (f >= 1 && f <= 4) {
      minFloor = minFloor === null ? f : Math.max(minFloor, f);
    }
  };
  const applyMax = (f: number) => {
    if (f >= 1 && f <= 4) {
      maxFloor = maxFloor === null ? f : Math.min(maxFloor, f);
    }
  };
  const applyExclude = (f: number) => {
    if (f >= 1 && f <= 4) {
      excludedFloors.push(f);
      avoidFloors.push(f);
    }
  };

  const fToken = '(?:1|2|3|4|1st|2nd|3rd|4th|first|second|third|fourth|ground|top|primera|primer|segunda|segundo|tercera|tercer|tercero|cuarta|cuarto|1er|2e|3e|4e|2[eè]me|3[eè]me|4[eè]me|erster|erste|zweiter|zweite|dritter|dritte|vierter|vierte|primo|secondo|terzo|quarto)';
  const fNoun = '(?:floor|level|storey|story|piso|planta|[eé]tage|stock|etage|piano)';

  // Helper to capture floor number from either "floor 3" or "3rd floor"
  const floorRef = `(?:(?:the\\s+)?${fNoun}\\s*(${fToken})|(?:the\\s+)?(${fToken})(?:\\.|°|º)?\\s*${fNoun})`;

  // 1) Range bounds: "floor 3 or higher", "at least the third floor", "nothing below floor 3", "floor 3+"
  const minPatterns = [
    new RegExp(`${floorRef}\\s*(?:or\\s+higher|or\\s+above|and\\s+above|and\\s+up|or\\s+up|\\+|o\\s+superior|o\\s+m[aá]s\\s+alto|o\\s+m[aá]s|ou\\s+plus|ou\\s+sup[eé]rieur|oder\\s+h[oö]her|o\\s+superiore|minimum|min\\.?\\b)`, 'g'),
    new RegExp(`\\b(?:at\\s+least|minimum|min|no\\s+lower\\s+than|not\\s+lower\\s+than|nothing\\s+below|not\\s+below|al\\s+menos|nada\\s+por\\s+debajo\\s+d(?:e|el)|au\\s+moins|mindestens|nicht\\s+unter|almeno|niente\\s+sotto)\\s+(?:on\\s+|the\\s+|al\\s+|dem\\s+|del\\s+)?${floorRef}`, 'g'),
    new RegExp(`\\b(?:on\\s+)?floor\\s*([1-4])\\+`, 'g'),
  ];
  for (const rx of minPatterns) {
    let m: RegExpExecArray | null;
    while ((m = rx.exec(lower)) !== null) {
      const n = parseFloorWord(m[1] || m[2]);
      if (n !== null) {
        applyMin(n);
        notes.push(`Mandatory minimum floor: ${n}`);
      }
    }
  }

  // Strictly above floor N => minFloor = N + 1 (e.g. "above the 2nd floor" => floor 3+)
  const strictlyAboveRx = new RegExp(
    `\\b(?:higher\\s+than|above|over|por\\s+encima\\s+d(?:e|el)|au-dessus\\s+du|über\\s+dem|sopra\\s+(?:il|al))\\s+${floorRef}`,
    'g'
  );
  {
    let m: RegExpExecArray | null;
    while ((m = strictlyAboveRx.exec(lower)) !== null) {
      const full = m[0];
      // Ignore "nothing above X" / "not above X" — those are maxFloor!
      const idx = m.index;
      const prefix = lower.slice(Math.max(0, idx - 18), idx);
      if (/\b(nothing|not|no|never|nada|rien|nichts|niente)\s+$/.test(prefix)) continue;
      const n = parseFloorWord(m[1] || m[2]);
      if (n !== null && n < 4) {
        applyMin(n + 1);
        notes.push(`Mandatory minimum floor: ${n + 1} (above floor ${n})`);
      }
    }
  }

  // 2) Upper bounds: "nothing above the second floor", "floor 2 or below", "no higher than floor 2"
  const maxPatterns = [
    new RegExp(`${floorRef}\\s*(?:or\\s+below|or\\s+lower|and\\s+below|and\\s+lower|or\\s+under|o\\s+inferior|o\\s+m[aá]s\\s+bajo|ou\\s+moins|ou\\s+inf[eé]rieur|oder\\s+niedriger|oder\\s+tiefer|o\\s+inferiore|maximum|max\\.?\\b)`, 'g'),
    new RegExp(`\\b(?:nothing\\s+above|not\\s+above|no\\s+above|no\\s+higher\\s+than|not\\s+higher\\s+than|at\\s+most|maximum|max|up\\s+to|no\\s+more\\s+than|nada\\s+por\\s+encima\\s+d(?:e|el)|no\\s+m[aá]s\\s+alto\\s+d(?:e|el)|rien\\s+au-dessus\\s+du|pas\\s+plus\\s+haut\\s+que|nichts\\s+über\\s+dem|nicht\\s+h[oö]her\\s+als|höchstens|niente\\s+sopra|non\\s+sopra)\\s+(?:the\\s+|than\\s+|el\\s+|la\\s+|le\\s+|dem\\s+|il\\s+|al\\s+)?${floorRef}`, 'g'),
  ];
  for (const rx of maxPatterns) {
    let m: RegExpExecArray | null;
    while ((m = rx.exec(lower)) !== null) {
      const n = parseFloorWord(m[1] || m[2]);
      if (n !== null) {
        applyMax(n);
        notes.push(`Mandatory maximum floor: ${n}`);
      }
    }
  }

  // Strictly below floor N => maxFloor = N - 1 (e.g. "below the 3rd floor" => floor 2 or lower)
  const strictlyBelowRx = new RegExp(
    `\\b(?:lower\\s+than|below|under|por\\s+debajo\\s+d(?:e|el)|en\\s+dessous\\s+du|unter\\s+dem|sotto\\s+(?:il|al))\\s+${floorRef}`,
    'g'
  );
  {
    let m: RegExpExecArray | null;
    while ((m = strictlyBelowRx.exec(lower)) !== null) {
      const idx = m.index;
      const prefix = lower.slice(Math.max(0, idx - 18), idx);
      if (/\b(nothing|not|no|never|nada|rien|nichts|niente)\s+$/.test(prefix)) continue;
      const n = parseFloorWord(m[1] || m[2]);
      if (n !== null && n > 1) {
        applyMax(n - 1);
        notes.push(`Mandatory maximum floor: ${n - 1} (below floor ${n})`);
      }
    }
  }

  // 3) Explicit "higher floors only" / "lower floors only" / fear of heights
  if (/\b(higher\s+floors?\s+only|upper\s+floors?\s+only|high\s+floors?\s+only|only\s+(?:on\s+)?(?:a\s+)?high(?:er)?\s+floor|only\s+(?:on\s+)?upper\s+floors?)\b/.test(lower)) {
    applyMin(3);
    notes.push('Mandatory upper floor requested (Floor 3+)');
  }
  if (/\b(lower\s+floors?\s+only|low\s+floors?\s+only|only\s+(?:on\s+)?(?:a\s+)?low(?:er)?\s+floor|only\s+(?:on\s+)?lower\s+floors?)\b/.test(lower)) {
    applyMax(2);
    notes.push('Mandatory lower floor requested (Floor 1-2)');
  }
  if (
    maxFloor === null &&
    mandatoryFloor === null &&
    /\b(scared\s+of\s+heights|afraid\s+of\s+heights|fear\s+of\s+heights|acrophobia|vertigo|miedo\s+a\s+las\s+alturas|peur\s+du\s+vide|h[oö]henangst|paura\s+dell'altezza)\b/.test(lower)
  ) {
    applyMax(2);
    notes.push('Fear of heights: restricted to Floor 1-2');
  }

  // 4) Explicit "ground floor only" / "floor X only" / "avoid floor X"
  const groundMentioned =
    /\bground floor\b/.test(lower) ||
    /\b1st floor\b/.test(lower) ||
    /\bfirst floor\b/.test(lower) ||
    /\bfloor 1\b/.test(lower);
  if (groundMentioned) {
    const avoidFloor1 = /\b(?:avoid|not|no|skip|except|never|don't want|do not want)\s+(?:on\s+)?(?:the\s+)?(?:ground\s+floor|1st\s+floor|first\s+floor|floor\s*1)\b/.test(lower);
    const mustFloor1 =
      /\b(?:must|only|strictly|required|need)\b[^.,;]{0,20}\b(?:ground\s+floor|1st\s+floor|first\s+floor|floor\s*1)\b|\b(?:ground\s+floor|1st\s+floor|first\s+floor|floor\s*1)\s+only\b/.test(lower);
    if (avoidFloor1 && !stepFreeRequired) {
      applyExclude(1);
    } else if ((mustFloor1 || stepFreeRequired) && minFloor === null && maxFloor === null) {
      mandatoryFloor = 1;
    } else if (mustFloor1 && minFloor === null && maxFloor !== null && maxFloor >= 1) {
      mandatoryFloor = 1;
    } else if (minFloor === null && maxFloor === null) {
      preferredFloors.push(1);
    }
    notes.push('Floor 1 referenced');
  }

  const floorPatterns = [
    {
      num: 2,
      rx: /\b(floor\s*2|2nd\s*floor|second\s*floor)\b/,
      avoidRx: /\b(?:avoid|not|no|skip|except|never|anything\s+but|anything\s+except)\s+(?:on\s+)?(?:the\s+)?(?:floor\s*2|2nd\s*floor|second\s*floor)\b/,
      mustRx: /\b(?:must|only|strictly|required)\b[^.,;]{0,20}\b(?:floor\s*2|2nd\s*floor|second\s*floor)\b|\b(?:floor\s*2|2nd\s*floor|second\s*floor)\s+only\b/,
    },
    {
      num: 3,
      rx: /\b(floor\s*3|3rd\s*floor|third\s*floor)\b/,
      avoidRx: /\b(?:avoid|not|no|skip|except|never|anything\s+but|anything\s+except)\s+(?:on\s+)?(?:the\s+)?(?:floor\s*3|3rd\s*floor|third\s*floor)\b/,
      mustRx: /\b(?:must|only|strictly|required)\b[^.,;]{0,20}\b(?:floor\s*3|3rd\s*floor|third\s*floor)\b|\b(?:floor\s*3|3rd\s*floor|third\s*floor)\s+only\b/,
    },
    {
      num: 4,
      rx: /\b(floor\s*4|4th\s*floor|fourth\s*floor|top\s*floor)\b/,
      avoidRx: /\b(?:avoid|not|no|skip|except|never|anything\s+but|anything\s+except)\s+(?:on\s+)?(?:the\s+)?(?:floor\s*4|4th\s*floor|fourth\s*floor|top\s*floor)\b/,
      mustRx: /\b(?:must|only|strictly|required)\b[^.,;]{0,20}\b(?:floor\s*4|4th\s*floor|fourth\s*floor|top\s*floor)\b|\b(?:floor\s*4|4th\s*floor|fourth\s*floor|top\s*floor)\s+only\b/,
    },
  ];
  for (const fp of floorPatterns) {
    if (fp.rx.test(lower)) {
      if (fp.avoidRx.test(lower)) {
        applyExclude(fp.num);
      } else if (fp.mustRx.test(lower)) {
        mandatoryFloor = fp.num;
      } else if (
        // Do not downgrade an already detected bound constraint to preferredFloor
        minFloor !== fp.num &&
        maxFloor !== fp.num &&
        !(minFloor !== null && fp.num < minFloor) &&
        !(maxFloor !== null && fp.num > maxFloor)
      ) {
        preferredFloors.push(fp.num);
      }
      notes.push(`Floor ${fp.num} mentioned`);
    }
  }

  // Handle "no top floor" / "avoid top floor" explicitly even if matched in other clauses
  if (/\b(?:no|not|avoid|skip|never)\s+(?:the\s+)?top\s+floor\b/.test(lower)) {
    applyExclude(4);
  }

  // High / low floor preferences (soft when no bound was stated)
  const preferHighFloor = /\b(high floor|higher floor|upper floor|top floor|quiet upper)\b/.test(lower);
  const preferLowFloor =
    !preferHighFloor && /\b(low floor|lower floor|bottom floor|ground level)\b/.test(lower);

  if (preferHighFloor) notes.push('Prefers higher floor');
  if (preferLowFloor) notes.push('Prefers lower floor');

  // Quiet preference (also preserve soft preference alongside any explicit minFloor!)
  const preferQuiet = /\b(quiet|light sleeper|silent|no noise|peaceful|away from noise|street noise|soundproof|early bed)\b/.test(lower);
  if (preferQuiet) notes.push('Prefers quiet room');

  // Elevator proximity
  const preferNearElevator = /\b(near (the )?elevator|close to (the )?lift|near (the )?lift|close to elevator)\b/.test(lower);
  const preferAwayFromElevator = /\b(away from (the )?elevator|away from (the )?lift|not near (the )?lift|not near elevator)\b/.test(lower);
  if (preferNearElevator) notes.push('Prefers near elevator');
  if (preferAwayFromElevator) notes.push('Prefers away from elevator');

  // Avoid specific rooms
  const avoidRoomMatch = lower.match(/\b(?:avoid|not|except)\s+room\s*(\d{3})\b/g);
  if (avoidRoomMatch) {
    for (const m of avoidRoomMatch) {
      const r = m.match(/(\d{3})/)?.[1];
      if (r) avoidRooms.push(r);
    }
  }

  // Exact room request
  let preferExactRoom: string | null = null;
  const exactRoomMatch = lower.match(/\broom\s*(\d{3})\b/);
  if (exactRoomMatch && !avoidRooms.includes(exactRoomMatch[1])) {
    preferExactRoom = exactRoomMatch[1];
    notes.push(`Requested room ${preferExactRoom}`);
  }

  // Mandatory minimum room type
  let mandatoryMinRoomType: RoomType | null = null;
  const countMatch = lower.match(/\b(?:for|now|are|party of|total of)\s+([3-9])\s*(?:people|guests|adults|persons|of us)\b|\b([3-9])\s*(?:guests|people|adults|of us)\b|\b(?:three|four|five)\s+of\s+us\b/);
  if (
    /\b(crib|cot|baby|infant|toddler|children|kids|family of [3-9]|upgrade to (?:a )?family|need (?:a )?family)\b/.test(lower) ||
    Boolean(countMatch)
  ) {
    mandatoryMinRoomType = 'family';
    notes.push('Requires family-sized room (extra bed/children/3+ guests)');
  } else if (
    /\b(bigger bed|larger bed|bigger room|larger room|more space|extra bed|rollaway|sofa bed|plus one|\+1|two of us|2 of us|both of us|second person|another guest|another person|extra guest|now two|bringing my (?:partner|wife|husband|spouse|sister|brother|friend|mum|mom|dad|colleague)|sharing (?:a |the )?room|upgrade to (?:a )?double|need (?:a )?double)\b/.test(
      lower
    ) ||
    /\b(sister|brother|friend|partner|wife|husband|spouse|colleague|mum|mom|dad|parent|relative)\b.{0,28}\b(joining|coming|staying|sharing|with me)\b/.test(
      lower
    )
  ) {
    if (requestedType === 'double' || requestedType === 'family') {
      mandatoryMinRoomType = 'family';
    } else {
      mandatoryMinRoomType = 'double';
    }
    notes.push(`Requires upgraded room (${mandatoryMinRoomType}+) for extra guest / larger bed`);
  } else if (/\b(two beds|twin|double bed|queen bed|king bed|couple)\b/.test(lower)) {
    mandatoryMinRoomType = 'double';
    notes.push('Mentions double/couple sizing');
  }

  // Adjacent / together requests
  let adjacentGroupKey: string | null = null;
  const groupMatch = lower.match(/\b(adjacent|next to|connecting|same floor as|together with|near)\s+(?:the\s+)?([a-z]+(?:\s+[a-z]+)?)/);
  if (groupMatch || /\b(travelling together|traveling together|two rooms together|same floor)\b/.test(lower)) {
    adjacentGroupKey = 'group';
    notes.push('Proximity / same-floor group preference detected');
  }

  // Unsupported attributes (do not hallucinate!)
  if (/\b(sea view|ocean view|balcony|jacuzzi|bathtub|bath tub|pool view|kitchenette|microwave|pet friendly|smoking)\b/.test(lower)) {
    const match = lower.match(/\b(sea view|ocean view|balcony|jacuzzi|bathtub|bath tub|pool view|kitchenette|microwave|pet friendly|smoking)\b/g);
    if (match) {
      for (const u of new Set(match)) {
        unsupportedRequests.push(u);
      }
    }
  }

  const uniqueExcluded = [...new Set(excludedFloors)].sort((a, b) => a - b);
  const uniqueAvoid = [...new Set([...avoidFloors, ...uniqueExcluded])].sort((a, b) => a - b);
  const normalizedMinFloor = minFloor;
  const normalizedMaxFloor = maxFloor;
  const normalizedRequiredFloor = mandatoryFloor;

  return {
    rawComment: text,
    source: 'deterministic',
    stepFreeRequired,
    mandatoryFloor: normalizedRequiredFloor,
    minFloor: normalizedMinFloor,
    maxFloor: normalizedMaxFloor,
    requiredFloor: normalizedRequiredFloor,
    allowedFloors,
    excludedFloors: uniqueExcluded,
    preferredFloors: [...new Set(preferredFloors)],
    avoidFloors: uniqueAvoid,
    mandatoryMinRoomType,
    preferQuiet,
    preferHighFloor,
    preferLowFloor,
    preferNearElevator,
    preferAwayFromElevator,
    preferExactRoom,
    avoidRooms: [...new Set(avoidRooms)],
    adjacentGroupKey,
    notes: [...new Set(notes)],
    unsupportedRequests,
    confidence: 0.85,
  };
}

/**
 * Conservatively merges two ParsedBookingRequirements so mandatory constraints
 * (step-free, minFloor, maxFloor, requiredFloor, allowedFloors, excludedFloors,
 * room size upgrades, avoided rooms) are NEVER lost across Gemini calls,
 * booking.changed events, or stale hourly booking refreshes.
 */
export function mergeBookingRequirements(
  base: ParsedBookingRequirements,
  incoming: ParsedBookingRequirements
): ParsedBookingRequirements {
  const rank: Record<string, number> = { single: 1, double: 2, family: 3 };
  const baseMinType = base.mandatoryMinRoomType;
  const incMinType = incoming.mandatoryMinRoomType;
  const mandatoryMinRoomType =
    (rank[incMinType ?? ''] ?? 0) >= (rank[baseMinType ?? ''] ?? 0)
      ? incMinType ?? baseMinType
      : baseMinType;

  const minFloor =
    base.minFloor !== null && incoming.minFloor !== null
      ? Math.max(base.minFloor, incoming.minFloor)
      : incoming.minFloor ?? base.minFloor;

  const maxFloor =
    base.maxFloor !== null && incoming.maxFloor !== null
      ? Math.min(base.maxFloor, incoming.maxFloor)
      : incoming.maxFloor ?? base.maxFloor;

  const requiredFloor =
    incoming.requiredFloor ??
    incoming.mandatoryFloor ??
    base.requiredFloor ??
    base.mandatoryFloor ??
    null;

  let allowedFloors: number[] | null = null;
  if (base.allowedFloors && base.allowedFloors.length > 0 && incoming.allowedFloors && incoming.allowedFloors.length > 0) {
    const setInc = new Set(incoming.allowedFloors);
    allowedFloors = base.allowedFloors.filter((f) => setInc.has(f));
  } else {
    allowedFloors = incoming.allowedFloors ?? base.allowedFloors ?? null;
  }

  const excludedFloors = [
    ...new Set([...(base.excludedFloors ?? []), ...(incoming.excludedFloors ?? [])]),
  ].sort((a, b) => a - b);

  const avoidFloors = [
    ...new Set([...(base.avoidFloors ?? []), ...(incoming.avoidFloors ?? []), ...excludedFloors]),
  ].sort((a, b) => a - b);

  return {
    ...incoming,
    rawComment: incoming.rawComment || base.rawComment,
    source: incoming.source === 'gemini' || base.source === 'gemini' ? 'gemini' : incoming.source,
    stepFreeRequired: Boolean(base.stepFreeRequired || incoming.stepFreeRequired),
    mandatoryFloor: requiredFloor,
    requiredFloor,
    minFloor,
    maxFloor,
    allowedFloors,
    excludedFloors,
    avoidFloors,
    preferredFloors: [...new Set([...(base.preferredFloors ?? []), ...(incoming.preferredFloors ?? [])])],
    mandatoryMinRoomType,
    preferQuiet: Boolean(base.preferQuiet || incoming.preferQuiet),
    preferHighFloor: Boolean(base.preferHighFloor || incoming.preferHighFloor),
    preferLowFloor: Boolean(base.preferLowFloor || incoming.preferLowFloor),
    preferNearElevator: Boolean(base.preferNearElevator || incoming.preferNearElevator),
    preferAwayFromElevator: Boolean(base.preferAwayFromElevator || incoming.preferAwayFromElevator),
    preferExactRoom: incoming.preferExactRoom ?? base.preferExactRoom,
    avoidRooms: [...new Set([...(base.avoidRooms ?? []), ...(incoming.avoidRooms ?? [])])],
    adjacentGroupKey: incoming.adjacentGroupKey ?? base.adjacentGroupKey,
    notes: [...new Set([...(incoming.notes ?? []), ...(base.notes ?? [])])].slice(0, 10),
    unsupportedRequests: [
      ...new Set([...(base.unsupportedRequests ?? []), ...(incoming.unsupportedRequests ?? [])]),
    ],
    confidence: Math.max(base.confidence ?? 0, incoming.confidence ?? 0),
  };
}

/**
 * Deterministic message topic classifier and escalation detector.
 * Strictly emits only allowed topic enum values.
 */
export function classifyMessageDeterministic(text: string): {
  topics: MessageTopic[];
  hasExplicitTopics: boolean;
  escalate: boolean;
  escalationReasons: string[];
  requiresRepair: boolean;
  repairIssue?: string;
} {
  const lower = (text ?? '').toLowerCase().replace(/[‘’]/g, "'");
  const topics = new Set<MessageTopic>();
  const escalationReasons: string[] = [];
  let requiresRepair = false;
  let repairIssue: string | undefined;
  const safetyText = lower
    .replace(/\b(?:no one|nobody)\s+(?:was|is|got)\s+(?:hurt|injured)\b/g, '')
    .replace(/\b(?:no|there (?:is|was) no)\s+(?:smoke|fire|injury|bleeding)\b/g, '')
    .replace(/\b(?:isn't|is not|wasn't|was not|not)\s+(?:sparking|smoking|burning)\b/g, '')
    .replace(/\bwhere (?:is|are) (?:the )?fire exits?\b/g, '');
  const refundText = lower.replace(
    /\b(?:don['’]t|do not|didn['’]t|did not)\s+(?:want|need|request|ask for)\s+(?:(?:a|the|any)\s+)?(?:refund|reimbursement|money back)\b/g,
    ''
  );

  // Safety checks (ALWAYS escalate + 30m SLA) — multilingual coverage
  if (
    /\b(smoke|fire|burning|gas smell|gas leak|alarm|sparks|sparking|electrical shock|electric shock|shocked|injury|injured|hurt|bleeding|chest pain|allergic|can't breathe|cannot breathe|unconscious|medical|ambulance|emergency|slip|slipped|stair.*slip|wet floor|fall|fell|broken glass|glass shard|sharp edge|fire exit|lock broken|can't lock|cannot lock|unsafe|intruder|threat|mold|carbon monoxide|flooding|flood|leak near outlet|exposed wire|humo|fuego|incendio|olor a quemado|herido|lesi[oó]n|emergencia|peligro|fum[eé]e|incendie|br[uû]l[eé]|rauch|feuer|notfall|verletzt|fumo|fuoco|emergenza)\b/.test(
      safetyText
    ) || /\b(?:grab bar|grab rail|handrail|railing)\b[^.!?;]{0,35}\b(?:pulls away|comes away|gives way|has come loose)\b/.test(safetyText)
  ) {
    topics.add('safety');
    escalationReasons.push('Potential safety hazard or risk of injury');
  }

  // Refund / money back checks (ALWAYS escalate, NEVER promise) — multilingual coverage
  if (
    /\b(refund|money back|want my money|get my money|give me my money|reimburse|reimbursement|full reimbursement|chargeback|compensation|free night|comp my stay|discount back|partial refund|full refund|overcharged|waive the charge|waive the bill|waive the fee|take it off my bill|credit my card|billing error|reembolso|devolver(?:\s+el)?\s+dinero|devoluci[oó]n|remboursement|erstattung|r[uü]ckerstattung|rimborso)\b/.test(
      refundText
    ) || /\b(?:reverse|remove)\s+(?:the|that|this)\s+(?:charge|payment)\b/.test(refundText)
  ) {
    topics.add('refund');
    escalationReasons.push('Guest requested a refund or financial reimbursement');
  }

  // Equipment names describe the subject; a separate failure cue is required for a repair.
  const faultText = lower
    .replace(/\b(?:isn't|is not|wasn't|was not|not)\s+(?:broken|leaking|dripping|sparking|clogged)\b/g, '')
    .replace(/\b(?:no|without)\s+(?:leak|leaks|dripping|sparks)\b/g, '');
  const equipment = /\b(shower|toilet|sink|faucet|tap|drain|air conditioning|aircon|a\/c|ac|heating|heater|thermostat|tv|television|lamp|bulb|light|socket|outlet|wire|wiring|lock|handle|door|window|rail|fan|kettle|fridge|refrigerator|hairdryer|safe|bed|chair|curtain|wifi router|ducha|aire acondicionado|calefacci[oó]n|inodoro|v[aá]ter|lavabo|grifo|enchufe|l[aá]mpara|bombilla|cerradura|douche|robinet|dusche|doccia)\b/;
  const failure = /\b(broken|not working|doesn't work|does not work|stopped working|won't (?:flush|drain|cool|heat|lock|turn on|stop running|open|close)|stuck|leaking|leak|dripping|clogged|blocked|flicker|flickering|sparks|sparking|burning|loose|running toilet|noisy fan|out of order|no funciona|funciona mal|arreglar(?:la|lo)?|poca agua|fuga|gotera|rota|roto|ne marche pas|ne fonctionne pas|r[eé]parer|fuit|fuite|funktioniert nicht|kaputt|reparieren|non funziona|riparare)\b/;
  const directFault = /\b(no hot water|cold water only|sin agua caliente|light out|exposed wire|exposed wiring)\b/;
  const unstableSupport = /\b(?:grab bar|grab rail|handrail|railing)\b[^.!?;]{0,35}\b(?:pulls away|comes away|gives way|has come loose)\b/;
  if (directFault.test(faultText) || unstableSupport.test(faultText) ||
      faultText.split(/[.!?;]/).some((clause) => equipment.test(clause) && failure.test(clause))) {
    topics.add('room_problem');
    requiresRepair = true;
    repairIssue = extractShortIssue(text);
  } else if (
    /\b(dirty|stain|towel|sheets|linen|pillow|soap|shampoo|smell|odor|odour|bug|insect|ant|cold room|hot room|missing|ba[nñ]o|toalla|sucia|sucio|s[aá]banas|almohada|olor|bicho)\b/.test(
      lower
    )
  ) {
    topics.add('room_problem');
  }

  // Noise — multilingual coverage
  if (
    /\b(noise|noisy|loud|music|party|barking|shouting|banging|construction|drilling|tv next door|thin walls|can't sleep|cannot sleep|ruido|ruidoso|m[uú]sica|gritando|fiesta|no puedo dormir|bruit|l[aä]rm|rumore)\b/.test(
      lower
    )
  ) {
    topics.add('noise');
  }

  // Late arrival — multilingual coverage
  if (
    /\b(late arrival|arrive late|arriving late|arriving after|arrive after|delayed flight|flight delayed|train delayed|bus delayed|delayed.{0,15}arriv|late check[\s-]?in|check[\s-]?in late|after midnight|stuck in traffic|running late|arrive around 2\d:|arrive at 2\d:|arrive past|llegar tarde|llegada tard[ií]a|vuelo retrasado)\b/.test(
      lower
    )
  ) {
    topics.add('late_arrival');
  }

  // Early check-in — multilingual + natural phrasing coverage
  if (
    /\b(early check[\s-]?in|earlier check[\s-]?in|check[\s-]?in earlier|arrive early|arriving early|check in early|hours? before check[\s-]?in|before check[\s-]?in|into the room.*early|into the room.*before|drop off bags|drop luggage|morning arrival|before [1][0-4]:00|before 2pm|before 3pm|room ready early|check[\s-]?in temprano|antes del check[\s-]?in|dejar maletas)\b/.test(
      lower
    )
  ) {
    topics.add('early_checkin');
  }

  // Lost property — multilingual coverage
  if (
    /\b(lost|left behind|forgot|missing item|misplaced|charger|wallet|passport|keys|jacket|umbrella|glasses|watch|ring|laptop|earbuds|headphones|found my|perd[ií]|olvid[eé]|dej[eé]|extravi[eé]|perdido|oubli[eé]|laiss[eé]|vergessen|verloren|dimenticato|lasciato)\b/.test(
      lower
    )
  ) {
    topics.add('lost_property');
  }

  // General question — only match genuine informational inquiries (or fallback when no other topic applies)
  if (
    /\b(wifi|wi-fi|password|breakfast|checkout|check-out|parking|gym|pool|towels|restaurant|address|directions|taxi|shuttle|opening hours|closing hours|business hours|reception hours|breakfast hours|gym hours|pool hours|hours of operation|what are the hours|what time|when does|when is|how do|where is|how much|cost|price|fee|closing time|luggage storage|is there a|do you have|do you offer)\b/.test(
      lower
    )
  ) {
    topics.add('question');
  }

  const hasExplicitTopics = topics.size > 0;
  if (!hasExplicitTopics) {
    topics.add('question');
  }

  const orderedTopics = [...topics].filter((t): t is MessageTopic =>
    ALLOWED_MESSAGE_TOPICS.includes(t)
  );

  return {
    topics: orderedTopics,
    hasExplicitTopics,
    escalate: escalationReasons.length > 0,
    escalationReasons,
    requiresRepair,
    repairIssue,
  };
}

function extractShortIssue(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  return cleaned.length > 90 ? `${cleaned.slice(0, 87)}...` : cleaned;
}

/**
 * Validates and sanitizes topics strictly against the 8 allowed API topic strings.
 */
export function sanitizeTopics(topics: unknown): MessageTopic[] {
  if (!Array.isArray(topics)) return ['question'];
  const valid = new Set<MessageTopic>();
  for (const t of topics) {
    const str = String(t ?? '').trim().toLowerCase() as MessageTopic;
    if (ALLOWED_MESSAGE_TOPICS.includes(str)) {
      valid.add(str);
    }
  }
  return valid.size > 0 ? [...valid] : ['question'];
}

/**
 * Guardrail check: ensures a generated guest reply NEVER promises a refund or claims
 * unconfirmed actions are completed.
 */
export function sanitizeReplyText(
  reply: string,
  options: { isRefundRequest: boolean; isSafety: boolean; repairDispatched: boolean }
): string {
  let clean = (reply ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) {
    return buildDeterministicReply(
      options.isSafety ? ['safety'] : options.isRefundRequest ? ['refund'] : ['question'],
      { repairDispatched: options.repairDispatched }
    );
  }

  // Strip/replace accidental refund promises (English + Spanish)
  const promiseRegex = /\b((?:we|i)\s+(?:will|shall|can)\s+(?:refund|reimburse)(?:\s+you)?|(?:we|i)['’]ll\s+(?:refund|reimburse)(?:\s+you)?|(?:the\s+)?manager\s+(?:has\s+)?(?:already\s+)?approved\s+(?:a\s+|your\s+)?(?:full\s+|partial\s+)?refund|we(?:'ve| have| will)?\s+(?:approved|issued|processed|guaranteed|given|grant(?:ed)?|send(?:ing)?)\s+(?:you\s+)?(?:a\s+|your\s+)?(?:full\s+|partial\s+)?refund|your refund is approved|you will (?:definitely )?receive a refund|i promise (?:a )?refund|hemos aprobado (?:tu |su )?reembolso|reembolso aprobado|le devolveremos (?:el |su )?dinero)\b/i;
  const passiveCredit = /\b(?:(?:your|the) (?:card|account) (?:will|shall) be credited|(?:the|your) (?:charge|payment) (?:will|shall) be (?:reversed|removed|waived))\b/i;
  if (promiseRegex.test(clean) || passiveCredit.test(clean)) {
    // Drop entire affected sentences so the remaining amount or guarantee cannot read as a promise.
    clean = clean.split(/(?<=[.!?])\s+/)
      .filter((sentence) => !promiseRegex.test(sentence) && !passiveCredit.test(sentence))
      .join(' ');
    if (!clean) clean = 'Thank you for bringing this to our attention.';
  }

  if (
    options.isRefundRequest &&
    !/manager|escalat|gerente|encargado/i.test(clean)
  ) {
    clean +=
      ' Because only a manager can approve refunds, I have escalated your request for their review.';
  }

  // Dispatch is not evidence of completion.
  clean = clean.replace(
    /\b(has been repaired|is now fixed|repair is complete|already fixed)\b/gi,
    'has been logged for our maintenance team'
  );

  return clean;
}

/**
 * Generates an empathetic, concise, state-accurate fallback reply when Gemini is unavailable.
 */
export function buildDeterministicReply(
  topics: MessageTopic[],
  context: {
    guestName?: string;
    room?: string;
    repairDispatched?: boolean;
    repairQueued?: boolean;
  }
): string {
  const greeting = context.guestName ? `Hello ${context.guestName},` : 'Hello,';
  const parts: string[] = [];

  if (topics.includes('safety')) {
    parts.push(
      'your safety is our immediate priority. I have escalated this urgently to our on-duty management team so they can assist you right away. If anyone is in immediate danger, please contact emergency services and move to a safe area.'
    );
  }

  if (topics.includes('room_problem')) {
    const roomLabel = context.room ? ` in room ${context.room}` : '';
    if (context.repairDispatched) {
      parts.push(
        `thank you for reporting the issue${roomLabel}. Our maintenance technician has been dispatched to inspect and resolve it as soon as possible.`
      );
    } else if (context.repairQueued) {
      parts.push(
        `thank you for reporting the issue${roomLabel}. We have logged it in our urgent maintenance queue and our technician will attend to it shortly.`
      );
    } else {
      parts.push(
        `I am sorry for the inconvenience${roomLabel}. Our operations team has logged your report and will follow up promptly.`
      );
    }
  }

  if (topics.includes('noise')) {
    parts.push(
      'I apologize for the disturbance. Our front desk team will check the area and work to keep noise levels quiet for you.'
    );
  }

  if (topics.includes('refund')) {
    parts.push(
      'I understand your concern regarding a refund. Only a manager can approve refunds, so I have escalated your request to our management team for review and follow-up.'
    );
  }

  if (topics.includes('late_arrival')) {
    parts.push(
      'thank you for letting us know about your late arrival. We have noted this on your booking so our team is aware.'
    );
  }

  if (topics.includes('early_checkin')) {
    parts.push(
      'we have noted your early check-in request. Room assignment depends on availability and cleaning readiness when you arrive, and we will prioritize getting you settled as quickly as we can.'
    );
  }

  if (topics.includes('lost_property')) {
    parts.push(
      'we have logged your lost property inquiry with our housekeeping and front desk team. Please share any additional details that can help us identify the item, and we will update you once checked.'
    );
  }

  if (parts.length === 0) {
    parts.push(
      'thank you for contacting reception. Our team has received your message and will be glad to assist you with any further details you need.'
    );
  }

  const body = parts.join(' ');
  const capitalized = body.charAt(0).toUpperCase() + body.slice(1);
  return `${greeting} ${capitalized}`;
}
