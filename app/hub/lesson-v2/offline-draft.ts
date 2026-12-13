const prefix = "lh:lesson-draft:";
export const lessonReconnectScopeKey = "lh:lesson-reconnect-scope";

export const lessonDraftKey = (owner: string, lesson: string) => "v2:" + owner + ":" + lesson;

type RecordState = { blocked?: string; retryAt?: number; rejected?: boolean };
export type OfflineRecord = RecordState & { raw: string; draft: string };
export type RecordIdentity = { key: string; raw: string };

export function newEditorKey(key: string) {
  return key + ":editor:" + crypto.randomUUID();
}

function isEditorKey(lessonKey: string, key: string) {
  const start = lessonKey + ":editor:";
  return key.startsWith(start) && /^[a-f0-9-]{36}$/.test(key.slice(start.length));
}

export function editorKeys(lessonKey: string) {
  const keys = new Set([lessonKey]);
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const storageKey = localStorage.key(index);
      if (!storageKey?.startsWith(prefix)) continue;
      const key = storageKey.slice(prefix.length).replace(/:submission$/, "");
      if (isEditorKey(lessonKey, key)) keys.add(key);
    }
  } catch { /* The legacy record can still be read directly. */ }
  return [...keys].sort();
}

export function readEditorChoice(lessonKey: string) {
  try {
    const key = sessionStorage.getItem("lh:lesson-editor:" + lessonKey);
    if (key && (key === lessonKey || isEditorKey(lessonKey, key))) return key;
  } catch { /* The reader can offer a choice from local storage. */ }
}

export function rememberEditorChoice(lessonKey: string, key: string) {
  try { sessionStorage.setItem("lh:lesson-editor:" + lessonKey, key); } catch { /* The draft remains discoverable. */ }
}

export function readTabRejection(key: string) {
  try { return sessionStorage.getItem("lh:rejected:" + key); } catch { return null; }
}

export function rememberTabRejection(key: string, id: string, replaced = false) {
  try { sessionStorage.setItem("lh:rejected:" + key, replaced ? "saved:" + id : id); } catch { /* Keep it in memory. */ }
}

// The outer envelope remains readable by the previous reader, including legacy expiry values.
export function readOfflineRecord(key: string): OfflineRecord | undefined {
  try {
    const raw = localStorage.getItem(prefix + key);
    if (!raw) return;
    const { draft, blocked, retryAt, rejected } = JSON.parse(raw);
    if (typeof draft === "string") return { raw, draft, blocked, retryAt, rejected };
  } catch {
    // The reader can still keep an in-memory copy.
  }
}

export function readOfflineDraft(key: string): string | undefined {
  return readOfflineRecord(key)?.draft;
}

export function writeOfflineRecord(
  key: string, draft: string | undefined, expected?: { raw: string | undefined }, state?: RecordState,
): { raw: string | undefined } | null {
  try {
    if (expected && localStorage.getItem(prefix + key) !== (expected.raw ?? null)) return null;
    if (draft === undefined) {
      localStorage.removeItem(prefix + key);
      return { raw: undefined };
    }
    const raw = JSON.stringify({ expiresAt: Number.MAX_SAFE_INTEGER, draft, recordId: crypto.randomUUID(), ...state });
    localStorage.setItem(prefix + key, raw);
    return { raw };
  } catch {
    return null;
  }
}

export function writeOfflineDraft(key: string, draft: string | undefined) {
  return !!writeOfflineRecord(key, draft);
}
