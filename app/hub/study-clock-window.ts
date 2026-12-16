/** Sample regularly; do not make a throttled/sleeping browser look like a learner. */
export const STUDY_TICK_MS=5_000;
export const STUDY_IDLE_MS=10*60_000;

export function studyElapsedSeconds(previous:number, now:number, activity:number, available:boolean) {
  const gap=now-previous;
  if (!available || gap <= 0 || gap > STUDY_TICK_MS*2) return 0;
  return Math.max(0, Math.min(now,activity+STUDY_IDLE_MS)-previous)/1000;
}
