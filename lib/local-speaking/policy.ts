import type { HubUser } from "../auth/session";
import type { SubjectView } from "../subjects/service";

const profileId = /^[A-Za-z0-9_-]{1,128}$/;
type PracticeUser = Pick<HubUser, "id" | "status">;
type PracticeSubject = Pick<SubjectView, "status" | "sensitivity" | "systemKind" | "learningPurpose" | "targetLanguage" | "legacyTrack">;
export type LocalSpeakingLocale = "de" | "zh";

export function localSpeakingAllowed(config: string | undefined, user: PracticeUser | null): boolean {
  if (!user || user.status !== "active" || typeof config !== "string") return false;
  const ids = config.split(",").map((id) => id.trim());
  return ids.length === 3 && new Set(ids).size === 3 && ids.every((id) => profileId.test(id)) && ids.includes(user.id);
}

export function localSpeakingLocale(
  config: string | undefined, user: PracticeUser | null, learnerId: string, subject: PracticeSubject,
): LocalSpeakingLocale | null {
  if (!localSpeakingAllowed(config, user) || user?.id !== learnerId || subject.status !== "active" ||
      subject.sensitivity !== "normal" || subject.systemKind === "explore") return null;
  if (subject.learningPurpose === null && subject.legacyTrack === "Deutsch") return "de";
  if (subject.learningPurpose !== "language" || !subject.targetLanguage) return null;
  try {
    const language = new Intl.Locale(subject.targetLanguage).language;
    return language === "de" || language === "zh" ? language : null;
  } catch {
    return null;
  }
}
