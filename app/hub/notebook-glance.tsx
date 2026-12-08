import { legacyGermanWithoutIntent } from "../../lib/subjects/language";
import type { ShelfSubject } from "./use-shelf";

export function notebookLanguage(subject: ShelfSubject) {
  if (subject.learningPurpose === "language") return subject.targetLanguage;
  return legacyGermanWithoutIntent({ learning_purpose: subject.learningPurpose, legacy_track: subject.legacyTrack }) ? "de-DE" : null;
}

export function NotebookBadge({ title, subject }: { title: string; subject?: ShelfSubject }) {
  const language = subject && notebookLanguage(subject);
  const initials = title.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toLocaleUpperCase("vi");
  const code = language ? language.split("-")[0].toUpperCase() : initials;
  const tone = subject?.status === "paused" ? "paused" : code === "ZH" ? "green" : language ? "rose" : "gold";
  return <span aria-hidden="true" className="lh-book-badge" data-tone={tone}>{code === "ZH" ? "中文" : code}</span>;
}

const shortDate = new Intl.DateTimeFormat("vi",{day:"2-digit",month:"2-digit",timeZone:"UTC"});

export function weekLabel(day: string) {
  const date = new Date(day + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  const start = shortDate.format(date);
  date.setUTCDate(date.getUTCDate() + 6);
  return `Tuần ${start}–${shortDate.format(date)}`;
}
