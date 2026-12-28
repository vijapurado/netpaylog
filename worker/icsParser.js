/**
 * Zero-dependency RFC 5545 iCalendar (.ics) parser and shift matcher
 * for Google Calendar (VA) and HCA / Qgenda subscription feeds.
 *
 * Works natively in Cloudflare Workers/Pages Functions AND Node.js unit tests.
 */

const EASTERN_TZ = 'America/New_York';

/**
 * Unfolds RFC 5545 line continuations (CRLF/LF followed by space or tab).
 */
export function unfoldIcs(rawText) {
  return String(rawText || '')
    .replace(/\r\n[ \t]/g, '')
    .replace(/\n[ \t]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

function unescapeIcsValue(val) {
  return String(val || '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

/**
 * Formats a Date object as YYYY-MM-DD in America/New_York (or provided IANA timezone).
 */
export function formatDateInTz(date, timeZone = EASTERN_TZ) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    return `${y}-${m}-${d}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/**
 * Returns timezone offset in minutes (UTC - local) at a given UTC Date for an IANA timezone.
 */
function getTzOffsetMinutes(utcDate, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(utcDate);
    const get = (t) => Number(parts.find((p) => p.type === t)?.value || 0);
    const hour = get('hour') === 24 ? 0 : get('hour');
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), hour, get('minute'), get('second'));
    return (utcDate.getTime() - asUtc) / 60000;
  } catch {
    return 0;
  }
}

/**
 * Parses an iCal DTSTART/DTEND property value with params.
 * Returns { date: Date | null, isoDate: string, isAllDay: boolean }.
 */
export function parseIcsDateProp(rawValue, params = {}, fallbackTz = EASTERN_TZ) {
  const val = String(rawValue || '').trim();
  const isDateOnly = params.VALUE === 'DATE' || /^\d{8}$/.test(val);

  if (isDateOnly) {
    const m = val.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (!m) return { date: null, isoDate: '', isAllDay: true };
    const [, y, mo, d] = m;
    const utcMidnight = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), 12, 0, 0));
    return {
      date: utcMidnight,
      isoDate: `${y}-${mo}-${d}`,
      isAllDay: true,
    };
  }

  const dtMatch = val.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!dtMatch) return { date: null, isoDate: '', isAllDay: false };
  const [, y, mo, d, hh, mm, ss, z] = dtMatch;

  if (z === 'Z') {
    const dt = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(hh), Number(mm), Number(ss)));
    return {
      date: dt,
      isoDate: formatDateInTz(dt, fallbackTz),
      isAllDay: false,
    };
  }

  // Floating or TZID-qualified wall time
  const tz = params.TZID || fallbackTz;
  const wallUtcGuess = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(hh), Number(mm), Number(ss)));
  const offsetMin = getTzOffsetMinutes(wallUtcGuess, tz);
  const actualUtc = new Date(wallUtcGuess.getTime() + offsetMin * 60000);
  // Refine once for DST transition boundaries
  const offsetMin2 = getTzOffsetMinutes(actualUtc, tz);
  const finalUtc =
    offsetMin2 !== offsetMin
      ? new Date(wallUtcGuess.getTime() + offsetMin2 * 60000)
      : actualUtc;

  return {
    date: finalUtc,
    isoDate: `${y}-${mo}-${d}`,
    isAllDay: false,
  };
}

/**
 * Parses an iCal property line into { name, params, value }.
 */
function parseLine(line) {
  const colonIdx = line.indexOf(':');
  if (colonIdx === -1) return null;
  const head = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);
  const parts = head.split(';');
  const name = parts[0].trim().toUpperCase();
  const params = {};
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq !== -1) {
      const k = parts[i].slice(0, eq).trim().toUpperCase();
      const v = parts[i].slice(eq + 1).trim().replace(/^"|"$/g, '');
      params[k] = v;
    }
  }
  return { name, params, value };
}

/**
 * Parses an iCal DURATION value like PT12H or PT10H30M into hours.
 */
function parseDurationHours(raw) {
  const m = String(raw || '').match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/i);
  if (!m) return null;
  const days = Number(m[1] || 0);
  const hrs = Number(m[2] || 0);
  const mins = Number(m[3] || 0);
  const total = days * 24 + hrs + mins / 60;
  return total > 0 ? total : null;
}

/**
 * Extracts VEVENT objects from raw .ics text.
 */
export function parseIcsEvents(rawText, defaultTz = EASTERN_TZ) {
  const text = unfoldIcs(rawText);
  const lines = text.split('\n');
  const events = [];
  let cur = null;

  for (const line of lines) {
    if (!line) continue;
    const upper = line.trim().toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      cur = {};
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (cur && cur.dtstart?.isoDate) {
        const status = (cur.status || '').toUpperCase();
        if (status !== 'CANCELLED') {
          let durationHours = null;
          if (!cur.dtstart.isAllDay && cur.dtstart.date && cur.dtend?.date) {
            const diffHrs = (cur.dtend.date.getTime() - cur.dtstart.date.getTime()) / 3600000;
            if (diffHrs > 0 && diffHrs <= 36) {
              durationHours = Math.round(diffHrs * 4) / 4; // round to nearest 15 min
            }
          } else if (cur.durationHours) {
            durationHours = cur.durationHours;
          }

          events.push({
            uid: cur.uid || `${cur.dtstart.isoDate}-${cur.summary || 'event'}`,
            summary: cur.summary || '(Untitled Event)',
            location: cur.location || '',
            description: cur.description || '',
            shiftDate: cur.dtstart.isoDate,
            year: Number(cur.dtstart.isoDate.slice(0, 4)),
            isAllDay: cur.dtstart.isAllDay,
            durationHours,
          });
        }
      }
      cur = null;
      continue;
    }
    if (!cur) continue;

    const parsed = parseLine(line);
    if (!parsed) continue;

    switch (parsed.name) {
      case 'UID':
        cur.uid = parsed.value.trim();
        break;
      case 'SUMMARY':
        cur.summary = unescapeIcsValue(parsed.value);
        break;
      case 'LOCATION':
        cur.location = unescapeIcsValue(parsed.value);
        break;
      case 'DESCRIPTION':
        cur.description = unescapeIcsValue(parsed.value);
        break;
      case 'STATUS':
        cur.status = parsed.value.trim();
        break;
      case 'DTSTART':
        cur.dtstart = parseIcsDateProp(parsed.value, parsed.params, defaultTz);
        break;
      case 'DTEND':
        cur.dtend = parseIcsDateProp(parsed.value, parsed.params, defaultTz);
        break;
      case 'DURATION':
        cur.durationHours = parseDurationHours(parsed.value);
        break;
      default:
        break;
    }
  }

  return events;
}

/**
 * Matches a calendar event against user rules, optional built-in hints, and feed default.
 * Returns { action: 'map' | 'ignore' | 'unmatched', facilityId?: string, matchedBy?: string }.
 */
export function matchEventToFacility(event, { rules = [], feedDefaultFacilityId = '', useBuiltinHints = true } = {}) {
  const summary = String(event.summary || '').trim();
  const hay = `${summary} ${event.location || ''}`.toLowerCase();
  const summaryLower = summary.toLowerCase();

  // Sort user rules longest-pattern-first so specific Qgenda codes override broad words
  const sortedRules = [...rules]
    .filter((r) => r && String(r.pattern || '').trim())
    .sort((a, b) => String(b.pattern).trim().length - String(a.pattern).trim().length);

  for (const r of sortedRules) {
    const pat = String(r.pattern).trim().toLowerCase();
    const target = r.matchField === 'summary_only' ? summaryLower : hay;
    const hit =
      r.matchType === 'exact'
        ? summaryLower === pat
        : target.includes(pat);
    if (hit) {
      if (r.facilityId === 'ignore') {
        return { action: 'ignore', matchedBy: r.pattern };
      }
      return { action: 'map', facilityId: r.facilityId, matchedBy: r.pattern };
    }
  }

  // Feed-level default facility (ideal for a dedicated VA calendar!)
  if (feedDefaultFacilityId && feedDefaultFacilityId !== 'auto') {
    if (feedDefaultFacilityId === 'ignore') return { action: 'ignore', matchedBy: 'feed_default' };
    return { action: 'map', facilityId: feedDefaultFacilityId, matchedBy: 'feed_default' };
  }

  // Gentle built-in keyword hints for obvious names
  if (useBuiltinHints) {
    if (hay.includes('oviedo')) return { action: 'map', facilityId: 'oviedo', matchedBy: 'builtin:oviedo' };
    if (hay.includes('osceola')) return { action: 'map', facilityId: 'osceola', matchedBy: 'builtin:osceola' };
    if (/\bva\b/.test(hay) || hay.includes('veteran')) {
      return { action: 'map', facilityId: 'va', matchedBy: 'builtin:va' };
    }
  }

  return { action: 'unmatched' };
}
