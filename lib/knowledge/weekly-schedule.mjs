const berlinTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const berlinDate = new Intl.DateTimeFormat('en-CA', {timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit'});

/** Sunday 04:10–05:50 Berlin, every 10 minutes: after the 03:00 backup and the
 * 03:30 calibration, and outside the 02:00–03:00 hour skipped or doubled by DST.
 * The first tick does the work; later ticks resume a partial or failed run and
 * are a single read once the week is verified. */
export function isBerlinKnowledgeWeeklyTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getUTCSeconds() !== 0 || date.getUTCMilliseconds() !== 0) return false;
  const parts = Object.fromEntries(berlinTime.formatToParts(date).map(({type, value: part}) => [type, part]));
  return parts.weekday === 'Sun' && (parts.hour === '04' || parts.hour === '05')
    && Number(parts.minute) % 10 === 0 && parts.minute !== '00';
}

/** The Berlin calendar date of the run's Sunday, used as its idempotency key. */
export function berlinKnowledgeWeek(value) {
  const date = value instanceof Date ? value : new Date(value);
  const parts = Object.fromEntries(berlinDate.formatToParts(date).map(({type, value: part}) => [type, part]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
