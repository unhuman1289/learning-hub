"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { LearnerSummary } from "../../lib/learners/list";
import type { DeskProgress } from "../../lib/desk-progress";
import type { StudyDay } from "../../lib/study-sql";
import type { SubjectView } from "../../lib/subjects/service";
import { denyRoomAccess, onRoomDenied, roomAccessDenied } from "./room-access";
import type { Route } from "./use-route";

export type ShelfSubject = SubjectView;
export type NewSubject = {
  title?: string; template?: "skill" | "reading"; goal?: string; level?: string; curriculum?: string; legacyTrack?: string; sourceScope?: ShelfSubject['sourceScope'];
};

type RoomData = {
  subjects: ShelfSubject[];
  learners: LearnerSummary[];
  tutor?: { enabled: boolean } | null;
  desk?: DeskProgress;
  study: StudyDay;
};
const scopeChanged = "Hồ sơ hoặc quyền xem đã thay đổi.";

async function readJson<T>(response: Response, fallback: string): Promise<T> {
  const body = await response.json().catch(() => null) as (T & { error?: string }) | null;
  if (!response.ok || !body) throw Error(body?.error || fallback);
  return body;
}

export function useShelf(learner: string | null, route: Route, ready: boolean, profileId: string) {
  // A new navigation needs its own confirmation, even when returning to the same learner.
  const scope = useMemo(() => ({ profileId, learner, route, ready }), [profileId, learner, route, ready]);
  const active = useRef<typeof scope | null>(null);
  const generation = useRef(0);
  const [creating, setCreating] = useState<typeof scope | null>(null);
  const closeCreate = useCallback(() => setCreating(null), []);
  const inFlight = useRef<AbortController>(undefined);
  const [result, setResult] = useState<{ scope: typeof scope; data?: RoomData; error?: string }>();
  const data = ready && result?.scope === scope ? result.data : undefined;
  const error = ready && result?.scope === scope ? result.error ?? "" : "";
  const query = learner ? `?learner=${encodeURIComponent(learner)}` : "";

  const invalidate = useCallback((message?: string) => {
    inFlight.current?.abort();
    inFlight.current = undefined;
    setResult(message ? { scope, error: message } : undefined);
  }, [scope]);

  useLayoutEffect(() => {
    active.current = scope;
    // A routine refresh supersedes a GET, not a pending create or its form.
    const revoke = () => {
      generation.current++;
      setCreating(null);
      invalidate(scopeChanged);
    };
    const profileChange = (event: Event) => {
      const id = (event as CustomEvent<unknown>).detail;
      if (typeof id !== "string" || id === profileId) return;
      active.current = null;
      flushSync(revoke);
    };
    const storageChange = (event: StorageEvent) => {
      if (event.key === "lh-offline-profile" && event.newValue !== profileId) {
        active.current = null;
        flushSync(revoke);
      }
    };
    const disconnected = () => flushSync(() => invalidate("Cần kết nối để mở bàn học hoặc tủ sách."));
    // Clear before the browser can freeze this document for back/forward navigation.
    const suspend = () => flushSync(() => invalidate());
    const stopListening = onRoomDenied(profileId, revoke);
    window.addEventListener("lh:profile-change", profileChange);
    window.addEventListener("storage", storageChange);
    window.addEventListener("offline", disconnected);
    window.addEventListener("pagehide", suspend);
    return () => {
      active.current = null;
      inFlight.current?.abort();
      window.removeEventListener("lh:profile-change", profileChange);
      window.removeEventListener("storage", storageChange);
      window.removeEventListener("offline", disconnected);
      window.removeEventListener("pagehide", suspend);
      stopListening();
    };
  }, [invalidate, profileId, scope]);

  const load = useCallback(async () => {
    if (!ready || active.current !== scope) return;
    invalidate();
    const request = new AbortController();
    inFlight.current = request;
    const { signal } = request;
    const stillCurrent = () => !signal.aborted && active.current === scope;
    const params = new URLSearchParams(query);
    params.set("view", "room");
    const fallback = route.view === "desk" ? "Chưa tải được bàn học." : "Chưa tải được tủ sách.";
    try {
      const response = await fetch(`/api/today?${params}`, { cache: "no-store", signal, headers: { "X-LH-Profile": profileId } });
      if (!stillCurrent()) return;
      if (roomAccessDenied(response, profileId)) {
        denyRoomAccess(profileId);
        return;
      }
      // An older worker can still control a tab while the static-only worker installs.
      if (response.headers.has("X-LH-Offline")) throw Error(fallback);
      const data = await readJson<RoomData>(response, fallback);
      if (!stillCurrent()) return;
      if (!Array.isArray(data.subjects) || !Array.isArray(data.learners) || !data.study ||
          !data.learners.some(item => item.id === (learner ?? profileId))) throw Error(fallback);
      setResult({ scope, data });
    } catch {
      if (stillCurrent()) invalidate(fallback);
    } finally {
      if (inFlight.current === request) inFlight.current = undefined;
    }
  }, [invalidate, learner, profileId, query, ready, route.view, scope]);

  useEffect(() => {
    if (!ready) return;
    const initial = window.setTimeout(() => void load(), 0);
    const revalidate = () => {
      if (!document.hidden) flushSync(() => void load());
    };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) revalidate(); };
    window.addEventListener("online", revalidate);
    window.addEventListener("focus", revalidate);
    window.addEventListener("pageshow", restore);
    window.addEventListener("lh:lesson-changed", revalidate);
    document.addEventListener("visibilitychange", revalidate);
    return () => {
      window.clearTimeout(initial);
      window.removeEventListener("online", revalidate);
      window.removeEventListener("focus", revalidate);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("lh:lesson-changed", revalidate);
      document.removeEventListener("visibilitychange", revalidate);
    };
  }, [load, ready]);

  const poll = ready && !!(learner || data?.desk?.week?.waiting || data?.desk?.review?.waiting);
  useEffect(() => {
    if (!poll) return;
    const timer = window.setInterval(() => { if (!document.hidden && !inFlight.current) void load(); }, 15_000);
    return () => window.clearInterval(timer);
  }, [load, poll]);

  const save = useCallback(async (path: string, method: "POST" | "PATCH", input: NewSubject | Record<string, unknown>, fallback: string) => {
    const revision = generation.current;
    const stillCurrent = () => active.current === scope && generation.current === revision;
    if (!stillCurrent()) throw Error(scopeChanged);
    const response = await fetch(`/api/subjects${path}${query}`, {
      method,
      headers: { "Content-Type": "application/json", "X-LH-Profile": profileId },
      body: JSON.stringify(input),
    });
    if (!stillCurrent()) throw Error(scopeChanged);
    if (roomAccessDenied(response, profileId)) {
      denyRoomAccess(profileId);
      throw Error(scopeChanged);
    }
    const { subject } = await readJson<{ subject: ShelfSubject }>(response, fallback);
    if (!stillCurrent()) throw Error(scopeChanged);
    if (ready) void load();
    return subject;
  }, [load, profileId, query, ready, scope]);

  const create = useCallback((input: NewSubject) => save("", "POST", input, "Chưa mở được sổ mới."), [save]);
  const update = useCallback((id: string, patch: Record<string, unknown>) =>
    save(`/${id}`, "PATCH", patch, "Chưa lưu được thay đổi."), [save]);

  const learners = data?.learners ?? [];
  const self = learners.find(item => item.relation === "self") ?? null;
  return { learner, learners, self, subjects: data?.subjects ?? null,
    creating: creating === scope, openCreate: () => setCreating(scope), closeCreate,
    today: route.view === "desk" || route.view === "shelf" ? data : undefined, error, load, create, update };
}

export type ShelfApi = ReturnType<typeof useShelf>;
