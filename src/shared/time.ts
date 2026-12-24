import { HotelTimeInfo } from './types.ts';

/**
 * Parses API-provided hotel_time strings without ever substituting local wall-clock time.
 * Supports:
 *  - ISO 8601 timestamps (e.g. "2026-05-01T08:30:00Z" or "2026-05-01 08:30")
 *  - Clock strings (e.g. "08:30", "8:30", "08:30:00")
 *  - Day + clock strings (e.g. "Day 1 08:30")
 */
export function parseHotelTime(raw: string | null | undefined): HotelTimeInfo {
  if (!raw || typeof raw !== 'string') {
    return {
      raw: '',
      minutesOfDay: null,
      epochMs: null,
      comparableMinutes: null,
    };
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      raw: '',
      minutesOfDay: null,
      epochMs: null,
      comparableMinutes: null,
    };
  }

  // Try ISO / full date string first
  if (/\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const normalized = trimmed.replace(' ', 'T');
    const ms = Date.parse(normalized);
    if (!Number.isNaN(ms)) {
      const timeMatch = trimmed.match(/(\d{1,2}):(\d{2})/);
      const minutesOfDay = timeMatch
        ? Number(timeMatch[1]) * 60 + Number(timeMatch[2])
        : null;
      return {
        raw: trimmed,
        minutesOfDay,
        epochMs: ms,
        comparableMinutes: Math.floor(ms / 60000),
      };
    }
  }

  const dayMatch = trimmed.match(/day\s*(\d+)/i);

  // Try 12-hour clock strings like "3:20pm" or "9:05 am"
  const ampmMatch = trimmed.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (ampmMatch) {
    let hours = Number(ampmMatch[1]);
    const mins = ampmMatch[2] ? Number(ampmMatch[2]) : 0;
    const period = ampmMatch[3].toLowerCase();
    if (hours >= 1 && hours <= 12 && mins >= 0 && mins <= 59) {
      if (period === 'pm' && hours < 12) hours += 12;
      if (period === 'am' && hours === 12) hours = 0;
      const minutesOfDay = hours * 60 + mins;
      const dayOffset = dayMatch ? (Number(dayMatch[1]) - 1) * 1440 : 0;
      return {
        raw: trimmed,
        minutesOfDay,
        epochMs: null,
        comparableMinutes: dayOffset + minutesOfDay,
      };
    }
  }

  // Try HH:MM(:SS) anywhere in string (handles "08:30", "Day 1 08:30", etc.)
  const hhmmMatch = trimmed.match(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/);
  if (hhmmMatch) {
    const hours = Number(hhmmMatch[1]);
    const mins = Number(hhmmMatch[2]);
    if (hours >= 0 && hours <= 47 && mins >= 0 && mins <= 59) {
      const minutesOfDay = hours * 60 + mins;
      const dayOffset = dayMatch ? (Number(dayMatch[1]) - 1) * 1440 : 0;
      return {
        raw: trimmed,
        minutesOfDay,
        epochMs: null,
        comparableMinutes: dayOffset + minutesOfDay,
      };
    }
  }

  return {
    raw: trimmed,
    minutesOfDay: null,
    epochMs: null,
    comparableMinutes: null,
  };
}

/**
 * Adds hotel minutes to an API-provided hotel_time string, preserving its format style.
 */
export function addHotelMinutes(
  rawHotelTime: string | null | undefined,
  deltaMinutes: number
): string {
  const parsed = parseHotelTime(rawHotelTime);
  if (!parsed.raw) return '';

  // ISO format
  if (parsed.epochMs !== null && /\d{4}-\d{2}-\d{2}/.test(parsed.raw)) {
    const nextDate = new Date(parsed.epochMs + deltaMinutes * 60000);
    if (parsed.raw.endsWith('Z')) {
      return nextDate.toISOString();
    }
    const hh = String(nextDate.getUTCHours()).padStart(2, '0');
    const mm = String(nextDate.getUTCMinutes()).padStart(2, '0');
    if (parsed.raw.includes('T')) {
      const datePart = parsed.raw.slice(0, 10);
      // Use direct arithmetic on HH:MM when no timezone offset is present
      if (!/[+-]\d{2}:?\d{2}$/.test(parsed.raw) && parsed.minutesOfDay !== null) {
        return formatOffsetClock(parsed.raw, parsed.minutesOfDay, deltaMinutes);
      }
      return `${datePart}T${hh}:${mm}:00`;
    }
    if (parsed.minutesOfDay !== null) {
      return formatOffsetClock(parsed.raw, parsed.minutesOfDay, deltaMinutes);
    }
    return nextDate.toISOString();
  }

  // Clock format (e.g. "08:30" or "Day 1 08:30")
  if (parsed.minutesOfDay !== null) {
    return formatOffsetClock(parsed.raw, parsed.minutesOfDay, deltaMinutes);
  }

  return parsed.raw;
}

function formatOffsetClock(
  original: string,
  minutesOfDay: number,
  deltaMinutes: number
): string {
  const total = minutesOfDay + deltaMinutes;
  const wrapped = ((total % 1440) + 1440) % 1440;
  const hh = String(Math.floor(wrapped / 60)).padStart(2, '0');
  const mm = String(wrapped % 60).padStart(2, '0');
  return original.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/, `${hh}:${mm}`);
}

/**
 * Returns (target - current) in hotel minutes. Positive means target is in the future.
 */
export function diffHotelMinutes(
  currentHotelTime: string | null | undefined,
  targetHotelTime: string | null | undefined
): number | null {
  const a = parseHotelTime(currentHotelTime);
  const b = parseHotelTime(targetHotelTime);
  if (a.comparableMinutes === null || b.comparableMinutes === null) {
    return null;
  }
  const mixedIsoAndClock =
    (a.epochMs !== null && b.epochMs === null) ||
    (a.epochMs === null && b.epochMs !== null);
  if (mixedIsoAndClock && a.minutesOfDay !== null && b.minutesOfDay !== null) {
    return b.minutesOfDay - a.minutesOfDay;
  }
  return b.comparableMinutes - a.comparableMinutes;
}

/**
 * Formats a hotel_time value concisely for UI tables (e.g. "08:30" or "14:15").
 */
export function formatHotelClockShort(raw: string | null | undefined): string {
  if (!raw) return '—';
  const match = raw.match(/\b(\d{1,2}:\d{2})\b/);
  return match ? match[1].padStart(5, '0') : raw;
}

/**
 * Formats remaining minutes until a deadline in clean human-readable form.
 */
export function formatRemainingMinutes(mins: number | null): string {
  if (mins === null) return '—';
  if (mins < 0) return `Overdue ${Math.abs(Math.round(mins))}m`;
  if (mins === 0) return 'Due now';
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = Math.round(mins % 60);
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  return `${Math.round(mins)}m`;
}
