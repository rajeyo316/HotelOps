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

  // Mandatory explicit floor constraint
  if (
    booking.requirements.mandatoryFloor !== null &&
    room.floor !== booking.requirements.mandatoryFloor
  ) {
    reasons.push(`Mandatory floor ${booking.requirements.mandatoryFloor} required`);
  }

  // Explicit avoided rooms (e.g. from notice or comment)
  if (booking.requirements.avoidRooms.includes(room.room)) {
    reasons.push(`Room ${room.room} excluded by booking requirement`);
  }

  // Avoided floors (strong preference, treat as soft unless explicitly mandatory)
  if (booking.requirements.avoidFloors.includes(room.floor)) {
    preferenceScore -= 30;
    preferenceNotes.push(`Avoided floor ${room.floor}`);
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
  const avoidRooms: string[] = [];

  // Accessibility / step-free detection
  const stepFreeRequired =
    /\b(step[\s-]?free|wheelchair|mobility|limited mobility|no stairs|no steps|cannot climb stairs|can't climb stairs|can't do stairs|cannot do stairs|cannot manage stairs|can't manage stairs|struggle with stairs|hard to climb stairs|difficulty with stairs|unable to use stairs|bad knee|knee surgery|bad back|broken leg|uses? a cane|cane|elderly|ramp|ground floor only|first floor only|1st floor only|floor 1 only|accessible room|disabled access|walker|crutches|stroller access required)\b/.test(
      lower
    );
  if (stepFreeRequired) {
    notes.push('Mandatory step-free access: Floor 1 only');
  }

  // Explicit floor detection (e.g. "floor 3", "3rd floor", "ground floor")
  let mandatoryFloor: number | null = null;
  if (/\bground floor\b/.test(lower) || /\b1st floor\b/.test(lower) || /\bfirst floor\b/.test(lower) || /\bfloor 1\b/.test(lower)) {
    const avoidFloor1 = /\b(?:avoid|not|no)\s+(?:the\s+)?(?:ground\s+floor|1st\s+floor|first\s+floor|floor\s*1)\b/.test(lower);
    if (avoidFloor1 && !stepFreeRequired) {
      avoidFloors.push(1);
    } else if (/\b(must|only|required|need)\b/.test(lower) || stepFreeRequired) {
      mandatoryFloor = 1;
    } else {
      preferredFloors.push(1);
    }
    notes.push('Floor 1 requested');
  }
  const floorPatterns = [
    {
      num: 2,
      rx: /\b(floor\s*2|2nd\s*floor|second\s*floor)\b/,
      avoidRx: /\b(?:avoid|not|no|skip|except)\s+(?:the\s+)?(?:floor\s*2|2nd\s*floor|second\s*floor)\b/,
      mustRx: /\b(?:must|only|strictly)\b[^.,;]{0,20}\b(?:floor\s*2|2nd\s*floor|second\s*floor)\b|\b(?:floor\s*2|2nd\s*floor|second\s*floor)\s+only\b/,
    },
    {
      num: 3,
      rx: /\b(floor\s*3|3rd\s*floor|third\s*floor)\b/,
      avoidRx: /\b(?:avoid|not|no|skip|except)\s+(?:the\s+)?(?:floor\s*3|3rd\s*floor|third\s*floor)\b/,
      mustRx: /\b(?:must|only|strictly)\b[^.,;]{0,20}\b(?:floor\s*3|3rd\s*floor|third\s*floor)\b|\b(?:floor\s*3|3rd\s*floor|third\s*floor)\s+only\b/,
    },
    {
      num: 4,
      rx: /\b(floor\s*4|4th\s*floor|fourth\s*floor|top\s*floor)\b/,
      avoidRx: /\b(?:avoid|not|no|skip|except)\s+(?:the\s+)?(?:floor\s*4|4th\s*floor|fourth\s*floor|top\s*floor)\b/,
      mustRx: /\b(?:must|only|strictly)\b[^.,;]{0,20}\b(?:floor\s*4|4th\s*floor|fourth\s*floor|top\s*floor)\b|\b(?:floor\s*4|4th\s*floor|fourth\s*floor|top\s*floor)\s+only\b/,
    },
  ];
  for (const fp of floorPatterns) {
    if (fp.rx.test(lower)) {
      if (fp.avoidRx.test(lower)) {
        avoidFloors.push(fp.num);
      } else if (fp.mustRx.test(lower)) {
        mandatoryFloor = fp.num;
      } else {
        preferredFloors.push(fp.num);
      }
      notes.push(`Floor ${fp.num} mentioned`);
    }
  }

  // High / low floor preferences
  const preferHighFloor = /\b(high floor|higher floor|upper floor|top floor|quiet upper)\b/.test(lower);
  const preferLowFloor =
    !preferHighFloor && /\b(low floor|lower floor|bottom floor|ground level)\b/.test(lower);

  if (preferHighFloor) notes.push('Prefers higher floor');
  if (preferLowFloor) notes.push('Prefers lower floor');

  // Quiet preference
  const preferQuiet = /\b(quiet|light sleeper|silent|no noise|peaceful|away from noise|soundproof|early bed)\b/.test(lower);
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

  return {
    rawComment: text,
    source: 'deterministic',
    stepFreeRequired,
    mandatoryFloor,
    preferredFloors: [...new Set(preferredFloors)],
    avoidFloors: [...new Set(avoidFloors)],
    mandatoryMinRoomType,
    preferQuiet,
    preferHighFloor,
    preferLowFloor,
    preferNearElevator,
    preferAwayFromElevator,
    preferExactRoom,
    avoidRooms: [...new Set(avoidRooms)],
    adjacentGroupKey,
    notes,
    unsupportedRequests,
    confidence: 0.78,
  };
}

/**
 * Deterministic message topic classifier and escalation detector.
 * Strictly emits only allowed topic enum values.
 */
export function classifyMessageDeterministic(text: string): {
  topics: MessageTopic[];
  escalate: boolean;
  escalationReasons: string[];
  requiresRepair: boolean;
  repairIssue?: string;
} {
  const lower = (text ?? '').toLowerCase();
  const topics = new Set<MessageTopic>();
  const escalationReasons: string[] = [];
  let requiresRepair = false;
  let repairIssue: string | undefined;

  // Safety checks (ALWAYS escalate + 30m SLA) — multilingual coverage
  if (
    /\b(smoke|fire|burning|gas smell|gas leak|alarm|sparks|sparking|electrical shock|electric shock|shocked|injury|injured|hurt|bleeding|chest pain|allergic|can't breathe|cannot breathe|unconscious|medical|ambulance|emergency|slip|slipped|stair.*slip|wet floor|fall|fell|broken glass|glass shard|sharp edge|fire exit|lock broken|can't lock|cannot lock|unsafe|intruder|threat|mold|carbon monoxide|flooding|flood|leak near outlet|exposed wire|humo|fuego|incendio|olor a quemado|herido|lesi[oó]n|emergencia|peligro|fum[eé]e|incendie|br[uû]l[eé]|rauch|feuer|notfall|verletzt|fumo|fuoco|emergenza)\b/.test(
      lower
    )
  ) {
    topics.add('safety');
    escalationReasons.push('Potential safety hazard or risk of injury');
  }

  // Refund / money back checks (ALWAYS escalate, NEVER promise) — multilingual coverage
  if (
    /\b(refund|money back|want my money|get my money|give me my money|reimburse|reimbursement|full reimbursement|chargeback|compensation|free night|comp my stay|discount back|partial refund|full refund|overcharged|waive the charge|waive the bill|waive the fee|take it off my bill|credit my card|billing error|reembolso|devolver(?:\s+el)?\s+dinero|devoluci[oó]n|remboursement|erstattung|r[uü]ckerstattung|rimborso)\b/.test(
      lower
    )
  ) {
    topics.add('refund');
    escalationReasons.push('Guest requested a refund or financial reimbursement');
  }

  // Broken equipment / room problem — multilingual coverage
  const repairMatch = lower.match(
    /\b(broken|not working|doesn't work|does not work|stopped working|won't flush|won't drain|won't cool|won't heat|won't turn on|won't lock|stuck door|leaking|leak|dripping|clogged|blocked drain|no hot water|cold water only|ac broken|air conditioning|aircon|heating|heater|tv broken|television|lamp|bulb|light out|flicker|flickering|door lock|handle loose|loose rail|loose tap|window stuck|running toilet|noisy fan|broken bed|broken chair|broken curtain|curtain rail|toilet|shower|sink|faucet|tap|wifi router|out of order|kettle|fridge|refrigerator|minibar|hairdryer|safe won't open|ducha|no funciona|funciona mal|arreglar|arreglarla|arreglarlo|poca agua|sin agua caliente|fuga|gotera|rota|roto|aire acondicionado|calefacci[oó]n|inodoro|v[aá]ter|lavabo|grifo|enchufe|l[aá]mpara|bombilla|cerradura|douche|ne marche pas|ne fonctionne pas|r[eé]parer|fuite|dusche|funktioniert nicht|kaputt|reparieren|doccia|non funziona|riparare)\b/
  );
  if (repairMatch) {
    topics.add('room_problem');
    // Only dispatch repair for physical broken equipment issues (not towels/soap)
    if (
      /\b(broken|not working|doesn't work|does not work|stopped working|won't flush|won't drain|won't cool|won't heat|won't turn on|won't lock|stuck door|leaking|leak|dripping|clogged|blocked|no hot water|aircon|air conditioning|ac |heating|heater|tv |lock|handle|loose rail|loose tap|window|toilet|shower|sink|faucet|tap|bulb|lamp|light|flicker|flickering|noisy fan|curtain rail|kettle|fridge|hairdryer|safe|out of order|sparks|electrical|exposed wire|ducha|no funciona|arreglar|arreglarla|arreglarlo|poca agua|sin agua caliente|fuga|gotera|rota|roto|aire acondicionado|calefacci[oó]n|inodoro|v[aá]ter|lavabo|grifo|enchufe|l[aá]mpara|bombilla|cerradura|douche|ne marche pas|ne fonctionne pas|r[eé]parer|fuite|dusche|funktioniert nicht|kaputt|reparieren|doccia|non funziona|riparare)\b/.test(
        lower
      )
    ) {
      requiresRepair = true;
      repairIssue = extractShortIssue(text);
    }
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

  if (topics.size === 0) {
    topics.add('question');
  }

  const orderedTopics = [...topics].filter((t): t is MessageTopic =>
    ALLOWED_MESSAGE_TOPICS.includes(t)
  );

  return {
    topics: orderedTopics,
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
  const promiseRegex = /\b(we(?:'ve| have| will)?\s+(?:approved|issued|processed|guaranteed|given|grant(?:ed)?|send(?:ing)?)\s+(?:you\s+)?(?:a\s+|your\s+)?(?:full\s+|partial\s+)?refund|your refund is approved|you will definitely receive a refund|i promise (?:a )?refund|hemos aprobado (?:tu |su )?reembolso|reembolso aprobado|le devolveremos (?:el |su )?dinero)\b/gi;
  if (promiseRegex.test(clean)) {
    clean = clean.replace(
      promiseRegex,
      'I have escalated your refund request to our manager for review (only a manager can approve refunds)'
    );
  }

  if (
    options.isRefundRequest &&
    !/manager|escalat|gerente|encargado/i.test(clean)
  ) {
    clean +=
      ' Because only a manager can approve refunds, I have escalated your request for their review.';
  }

  if (
    !options.repairDispatched &&
    /\b(has been repaired|is now fixed|repair is complete|already fixed)\b/i.test(clean)
  ) {
    clean = clean.replace(
      /\b(has been repaired|is now fixed|repair is complete|already fixed)\b/gi,
      'has been logged for our maintenance team'
    );
  }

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
