const berlinTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const berlinDate = new Intl.DateTimeFormat('en-CA', {timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit'});
// December 13, 16:40–22:50 Berlin (CET), including the entire last minute.
const catchUpStart = Date.parse('2026-12-13T15:40:00Z');
const catchUpEndExclusive = Date.parse('2026-12-13T21:51:00Z');

/** Sunday 04:10–05:50 Berlin, every 10 minutes: after the 03:00 backup and the
 * 03:30 calibration, and outside the 02:00–03:00 hour skipped or doubled by DST.
 * The first tick does the work; later ticks resume a partial or failed run and
 * are a single read once the week is verified. */
export function isBerlinKnowledgeWeeklyTime(value, catchUpDeliveredAt) {
  const date = value instanceof Date ? value : new Date(value);
  const scheduledAt = date.getTime();
  if (!Number.isFinite(scheduledAt)) return false;
  const parts = Object.fromEntries(berlinTime.formatToParts(date).map(({type, value: part}) => [type, part]));
  const minute = Number(parts.minute);
  if (parts.weekday !== 'Sun' || minute % 10 !== 0) return false;
  if ((parts.hour === '04' || parts.hour === '05') && minute !== 0) return true;

  // Both instants must be in the window, in order. Only the scheduled instant
  // is subject to the 10-minute tick rule above. Remove after December 13.
  const deliveredAt = catchUpDeliveredAt?.getTime();
  return scheduledAt >= catchUpStart && scheduledAt <= deliveredAt && deliveredAt < catchUpEndExclusive;
}

/** The Berlin calendar date of the run's Sunday, used as its idempotency key. */
export function berlinKnowledgeWeek(value) {
  const date = value instanceof Date ? value : new Date(value);
  const parts = Object.fromEntries(berlinDate.formatToParts(date).map(({type, value: part}) => [type, part]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
