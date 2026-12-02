import type { lessons } from "../legacy-content.ts";
import { legacyLessonTracks } from "../legacy-lesson-tracks.ts";
import { learningTracks, type LearningTrack } from "../../lib/daily-policy.ts";

export type TrackId = LearningTrack;
export type StaticLesson = (typeof lessons)[number];

export const trackIds = learningTracks;

export const coverTitle: Record<TrackId, string> = {
  AI: "AI & Eng.",
  MTB: "MTB",
  Cardio: "Cardio",
  Deutsch: "Deutsch",
  "Bột": "Bột",
};

/** ASCII name per notebook, used for view-transition-name (the cover flies from shelf to desk). */
export const coverTransition: Record<TrackId, string> = {
  AI: "cover-ai",
  MTB: "cover-mtb",
  Cardio: "cover-cardio",
  Deutsch: "cover-deutsch",
  "Bột": "cover-bot",
};

const tracks: { id: TrackId; title: string; sub: string }[] = [
  { id: "AI", title: "AI & Engineering", sub: "Từ hệ thống chạy được đến nghiên cứu đáng tin" },
  { id: "MTB", title: "Medical Systems Biology", sub: "Oncology · sequencing · pharmacogenomics" },
  { id: "Cardio", title: "Cardio & nghiên cứu", sub: "Van hai lá · cấu trúc tim · ICU" },
  { id: "Deutsch", title: "Deutsch", sub: "A2 → B2 cho công việc → C2 dài hạn" },
  { id: "Bột", title: "Bột & gia đình", sub: "Ăn, ngủ, vận động và lớn lên tự tin" },
];

export function trackInfo(id: TrackId) {
  return tracks.find((track) => track.id === id)!;
}

export function isTrack(value: string | null): value is TrackId {
  return !!value && (learningTracks as readonly string[]).includes(value);
}

export function findStaticTrack(id: string): TrackId | null {
  return Object.hasOwn(legacyLessonTracks, id) ? legacyLessonTracks[id] : null;
}

const berlinDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" });
export const berlinKey = (value: Date | string) => berlinDate.format(new Date(value));

/** "2026-10-09" → "09.10" for margin dates. */
export function shortDate(day: string) {
  const [, month, date] = day.slice(0, 10).split("-");
  return month && date ? `${date}.${month}` : day;
}

export function timeOf(value: string) {
  return new Date(value).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });
}

/** "09.10, 22:25" in Berlin time. */
export function dateTimeOf(value: string) {
  return `${shortDate(berlinKey(value))}, ${timeOf(value)}`;
}
