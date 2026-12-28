import assert from 'node:assert/strict';
import { parseIcsEvents, matchEventToFacility } from '../worker/icsParser.js';

console.log('Running iCal / Qgenda parser & matcher tests...\n');

const sampleIcs = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Test//Qgenda//EN',
  'BEGIN:VEVENT',
  'UID:qgenda-1@test.com',
  'DTSTART;TZID=America/New_York:20260410T070000',
  'DTEND;TZID=America/New_York:20260410T190000',
  'SUMMARY:HCA-OCF-FSER',
  ' Long Code Wrapped',
  'LOCATION:Oviedo\\, FL',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:qgenda-2@test.com',
  'DTSTART:20260715T110000Z',
  'DTEND:20260715T230000Z',
  'SUMMARY:KIS-FS-D12',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:va-3@test.com',
  'DTSTART;VALUE=DATE:20260520',
  'DTEND;VALUE=DATE:20260521',
  'SUMMARY:ED Block B',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:cancelled-4@test.com',
  'DTSTART;VALUE=DATE:20260522',
  'DTEND;VALUE=DATE:20260523',
  'STATUS:CANCELLED',
  'SUMMARY:KIS-FS-D12',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

const events = parseIcsEvents(sampleIcs);
assert.equal(events.length, 3, 'Cancelled event must be excluded');

// 1. Folded line + unescaped comma + 12h Eastern duration
assert.equal(events[0].summary, 'HCA-OCF-FSERLong Code Wrapped');
assert.equal(events[0].location, 'Oviedo, FL');
assert.equal(events[0].shiftDate, '2026-04-10');
assert.equal(events[0].durationHours, 12);

// 2. UTC Z timestamp converted to Eastern date + 12h duration
assert.equal(events[1].shiftDate, '2026-07-15');
assert.equal(events[1].durationHours, 12);

// 3. All-day VA event
assert.equal(events[2].shiftDate, '2026-05-20');
assert.equal(events[2].isAllDay, true);
assert.equal(events[2].durationHours, null);

// 4. Custom Qgenda keyword rules (longest match beats shorter)
const rules = [
  { pattern: 'KIS-FS-D12', facilityId: 'osceola', matchType: 'contains' },
  { pattern: 'KIS-FS-D12-MTG', facilityId: 'ignore', matchType: 'contains' },
  { pattern: 'OCF-FSER', facilityId: 'oviedo', matchType: 'contains' },
];
assert.equal(matchEventToFacility(events[0], { rules }).facilityId, 'oviedo');
assert.equal(matchEventToFacility(events[1], { rules }).facilityId, 'osceola');
assert.equal(
  matchEventToFacility({ summary: 'KIS-FS-D12-MTG', location: '' }, { rules }).action,
  'ignore'
);

// 5. Dedicated VA feed maps cryptic event titles directly via feedDefaultFacilityId
assert.equal(
  matchEventToFacility(events[2], { rules, feedDefaultFacilityId: 'va' }).facilityId,
  'va'
);

// 6. Unrecognized title without default/hints returns unmatched for the UI mapper
assert.equal(
  matchEventToFacility({ summary: 'MYSTERY-CODE-99', location: '' }, { rules }).action,
  'unmatched'
);

console.log('✓ RFC 5545 unfolding, escaping, TZID/UTC/all-day dates verified');
console.log('✓ Cancelled events excluded');
console.log('✓ Qgenda longest-match rules, ignore rules, and VA feed default verified');
console.log('✓ Unmatched titles flagged cleanly for one-click UI mapping\n');
