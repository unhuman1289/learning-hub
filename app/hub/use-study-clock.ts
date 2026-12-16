"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { studyElapsedSeconds, STUDY_IDLE_MS, STUDY_TICK_MS } from "./study-clock-window";
/** A legacy track name or a notebook id (`sub_…`), as accepted by /api/study. */
type TrackId = string;
type StudyBatch = { batchId: string; seconds: number };

type StudyDay = { day: string; targetMinutes: number; seconds: Partial<Record<TrackId, number>> };

/** Report about every 30 seconds, and at the end of an attempt segment. */
const FLUSH_MS = 30_000;
/** The server accepts at most two minutes per report. */
const MAX_REPORT = 120;

/**
 * Counts only a live attempt while visible, online and recently active. Keeps prior confirmed
 * history and retries verified local segments with the same idempotency key.
 */
export function useStudyClock(
  learnerId: string, track: TrackId | null, loadStudy = true, deskStudy?: StudyDay, refreshDesk?: () => Promise<void>, lessonStudy?: StudyDay,
) {
  const [server, setServer] = useState<StudyDay | null>(null);
  const [pending, setPending] = useState<Partial<Record<TrackId, number>>>({});
  const [counting, setCounting] = useState(false);
  const [error, setError] = useState("");
  const pendingRef = useRef<Partial<Record<TrackId, number>>>({});
  const flushing = useRef(false);
  const flushAgain = useRef(false);
  const batches = useRef(new Map<TrackId, StudyBatch>());

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/study", { cache: "no-store" });
      const body = await response.json() as StudyDay & { error?: string };
      if (!response.ok) throw Error(body.error);
      setServer(body);
    } catch {
      // The meter shows local seconds until the server answers.
    }
  }, []);

  useEffect(() => {
    if (loadStudy) void Promise.resolve().then(load);
  }, [load, loadStudy]);

  useEffect(() => { if (lessonStudy) void Promise.resolve(lessonStudy).then(setServer); }, [lessonStudy]);

  const addPending = useCallback((id: TrackId, seconds: number) => {
    const next = { ...pendingRef.current, [id]: (pendingRef.current[id] ?? 0) + seconds };
    pendingRef.current = next;
    setPending(next);
  }, []);

  const flush = useCallback(async function report() {
    if (flushing.current) {
      flushAgain.current=true;
      return;
    }
    flushing.current = true;
    let acknowledged=false;
    try {
      for (const [id, total] of Object.entries(pendingRef.current) as [TrackId, number][]) {
        let left = Math.floor(total);
        while (left >= 1) {
          const batch = batches.current.get(id) ?? { batchId: crypto.randomUUID(), seconds: Math.min(left, MAX_REPORT) };
          batches.current.set(id, batch);
          const response = await fetch("/api/study", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ learnerId, track: id, ...batch }),
            keepalive: true,
          });
          const body = await response.json().catch(() => null) as (StudyDay & { error?: string }) | null;
          if (!response.ok || !body) throw Error(body?.error || "Chưa lưu được thời gian học.");
          // Confirmed: move these seconds from "pending" into the server total.
          batches.current.delete(id);
          addPending(id, -batch.seconds);
          setServer(body);
          left -= batch.seconds;
        }
      }
      setError("");
      acknowledged=true;
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      flushing.current = false;
      const again=flushAgain.current;
      flushAgain.current=false;
      // A closing segment can arrive while a heartbeat is in flight.
      if (again && acknowledged) void report();
    }
  }, [addPending, learnerId]);

  useEffect(() => {
    const report = () => void flush();
    const flusher = window.setInterval(report, FLUSH_MS);
    window.addEventListener("online", report);
    return () => {
      window.clearInterval(flusher);
      window.removeEventListener("online", report);
    };
  }, [flush]);

  useEffect(() => {
    if (!track) {
      void Promise.resolve().then(() => setCounting(false));
      return;
    }
    const availableNow=()=>document.visibilityState==="visible" && navigator.onLine;
    let previous=performance.now();
    let lastActivity=previous;
    let pageAway=false;
    let available=availableNow();
    const update=(now:number)=>{
      const seconds=studyElapsedSeconds(previous,now,lastActivity,available);
      previous=now;
      if (seconds > 0) addPending(track,seconds);
    };
    const tick=()=>{
      const now=performance.now();
      update(now);
      setCounting(available && now-lastActivity < STUDY_IDLE_MS);
    };
    const boundary=()=>{
      const now=performance.now();
      // Settle just the visible, connected side of a boundary, never the gap on its other side.
      update(now);
      available=!pageAway && availableNow();
      setCounting(available && now-lastActivity < STUDY_IDLE_MS);
      void flush();
    };
    const hide=()=>{pageAway=true;boundary();};
    const show=()=>{pageAway=false;boundary();};
    const touch=()=>{
      if (!available) return;
      const now=performance.now();
      if (now-lastActivity >= STUDY_IDLE_MS) update(now);
      lastActivity=now;
    };
    const events=["pointermove","pointerdown","keydown","wheel","scroll","touchstart"] as const;
    for (const name of events) window.addEventListener(name,touch,{passive:true});
    const ticker=window.setInterval(tick,STUDY_TICK_MS);
    document.addEventListener("visibilitychange",boundary);
    window.addEventListener("online",boundary);
    window.addEventListener("offline",boundary);
    window.addEventListener("pagehide",hide);
    window.addEventListener("pageshow",show);
    void Promise.resolve().then(()=>setCounting(available));
    return ()=>{
      update(performance.now());
      void flush();
      window.clearInterval(ticker);
      document.removeEventListener("visibilitychange",boundary);
      window.removeEventListener("online",boundary);
      window.removeEventListener("offline",boundary);
      window.removeEventListener("pagehide",hide);
      window.removeEventListener("pageshow",show);
      for (const name of events) window.removeEventListener(name,touch);
    };
  },[track,addPending,flush]);

  const setTarget = useCallback(async (targetMinutes: number) => {
    const response = await fetch("/api/study", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetMinutes }),
    });
    const body = await response.json().catch(() => null) as (StudyDay & { error?: string }) | null;
    if (!response.ok || !body) throw Error(body?.error || "Chưa lưu được mục tiêu.");
    setServer(body);
    await refreshDesk?.();
  }, [refreshDesk]);

  const sameDay=!!deskStudy && deskStudy.day===server?.day;
  const confirmed = !deskStudy || (server && deskStudy.day < server.day) ? server : deskStudy;
  const ids = new Set([...Object.keys(confirmed?.seconds ?? {}), ...Object.keys(sameDay ? server?.seconds ?? {} : {}), ...Object.keys(pending)]) as Set<TrackId>;
  const secondsByTrack = [...ids]
    .map((id) => ({ track: id, seconds: Math.max(confirmed?.seconds[id] ?? 0, sameDay ? server?.seconds[id] ?? 0 : 0) + Math.max(0, pending[id] ?? 0) }))
    .filter((item) => item.seconds >= 1)
    .sort((a, b) => b.seconds - a.seconds);
  const seconds = secondsByTrack.reduce((total, item) => total + item.seconds, 0);
  return {
    loaded: !!confirmed,
    seconds,
    minutes: Math.floor(seconds / 60),
    byTrack: secondsByTrack.map((item) => ({ track: item.track, minutes: Math.floor(item.seconds / 60) })),
    targetMinutes: confirmed?.targetMinutes ?? 60,
    counting: counting && !!track,
    error,
    setTarget,
  };
}

export type StudyClock = ReturnType<typeof useStudyClock>;
