import { berlinBackupDay } from './backup-schedule.mjs';

export type NightlyStatus = {
  lastRecordedDay: string | null;
  lastIncompleteDay: string | null;
  unresolved: boolean;
};

function isDayOrNull(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

export function isNightlyStatus(value: unknown): value is NightlyStatus {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3) return false;
  const { lastRecordedDay, lastIncompleteDay, unresolved } = value as Partial<NightlyStatus>;
  if (!isDayOrNull(lastRecordedDay) || !isDayOrNull(lastIncompleteDay)) return false;
  return unresolved === (lastIncompleteDay !== null && (lastRecordedDay === null || lastIncompleteDay >= lastRecordedDay));
}

// Compare calendar days. Subtracting three elapsed hours fails across the Berlin clock change.
export function lastDueBackupDay(now: Date) {
  const day = berlinBackupDay(now);
  const hour = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Berlin', hour: '2-digit', hourCycle: 'h23',
  }).format(now);
  if (Number(hour) >= 3) return day;
  const previous = new Date(day);
  previous.setUTCDate(previous.getUTCDate() - 1);
  return previous.toISOString().slice(0, 10);
}
