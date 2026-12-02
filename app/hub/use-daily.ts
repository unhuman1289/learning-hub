"use client";

import { useCallback, useEffect, useState } from "react";
import type { DailyView } from "../../lib/daily-types";
import { useLiveRefresh } from "./use-live-refresh";

/** The admin's backup status from /api/daily; `enabled` false skips loading. */
export function useDaily(enabled = true) {
  const [data, setData] = useState<DailyView | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      const response = await fetch("/api/daily", { cache: "no-store" });
      const result = await response.json() as DailyView & { error?: string };
      if (!response.ok) throw Error(result.error || "Chưa tải được bài học.");
      setData(result);
    } catch (cause) {
      setError((cause as Error).message);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void Promise.resolve().then(() => { setData(null); return load(); });
  }, [load, enabled]);

  useLiveRefresh(load, enabled, null);

  const setBackup = useCallback((createdAt: string) => {
    setData((current) => current ? { ...current, backup: { lastCreatedAt: createdAt, due: false } } : current);
  }, []);

  return { data, error, setBackup };
}

export type DailyApi = ReturnType<typeof useDaily>;
