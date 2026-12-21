"use client";

import { useState } from "react";
import { apiJson } from "../api";
import { buttonClass } from "../ui";
import type { Plan, PlanStatus } from "./use-book";
import { speakingUnavailable } from "../../../lib/speaking/contracts";

export function NotebookPlanRequest({ subjectId, plan, language, slow, blocked, retryEnabled, primary, onSaved }: {
  subjectId: string; plan: Plan | null; language: boolean; slow: boolean; blocked: boolean; retryEnabled: boolean; primary: boolean; onSaved: (status: PlanStatus) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unconfirmed, setUnconfirmed] = useState<{id:string;learningDay:string} | null>(null);
  const pending = plan?.status === "queued" || plan?.status === "leased";
  const suspended = plan?.status === "succeeded" && "skills" in plan && !plan.skills.length &&
    plan.blocked.some(lane => lane.skill === "speak" && lane.reason === "call_unavailable");
  const retry = retryEnabled && plan && 'retryableTimeout' in plan && plan.retryableTimeout ? plan : null;
  const checkingReceipt = unconfirmed && plan?.id === unconfirmed.id ? unconfirmed : null;
  const endpoint = `/api/subjects/${subjectId}/${language ? "skill-plan" : "daily-plan"}`;

  async function readBack(expected: {id:string;learningDay:string}) {
    try {
      const current = await apiJson<PlanStatus>(endpoint);
      const dayChanged = /^\d{4}-\d{2}-\d{2}$/.test(current.learningDay) && current.learningDay !== expected.learningDay;
      const replacementConfirmed = current.learningDay === expected.learningDay && current.plan &&
        typeof current.plan === "object" && 'replaces' in current.plan && current.plan.replaces === expected.id;
      if (dayChanged || replacementConfirmed) {
        setUnconfirmed(null);
        onSaved(current);
        return;
      }
    } catch {
      // A failed read has no bearing on whether the first request committed.
    }
    setError("Chưa xác nhận được yêu cầu. Hãy kiểm tra lại.");
  }

  async function send() {
    setBusy(true);
    setError("");
    try {
      if (checkingReceipt) {
        await readBack(checkingReceipt);
        return;
      }
      const suffix = retry ? '?' + new URLSearchParams({retryOf:retry.id,learningDay:retry.learningDay}) : '';
      const saved = await apiJson<PlanStatus>(endpoint + suffix, {method:"POST"});
      if (!retry || (saved.plan && typeof saved.plan === "object" && 'replaces' in saved.plan && saved.plan.replaces === retry.id &&
          saved.learningDay === retry.learningDay)) {
        onSaved(saved);
        return;
      }
      setUnconfirmed(retry);
      await readBack(retry);
    } catch (cause) {
      if (retry && (cause as Error & {uncertain?:boolean}).uncertain) {
        setUnconfirmed(retry);
        await readBack(retry);
      } else setError((cause as Error).message);
    } finally { setBusy(false); }
  }
  const status = plan?.status === "prepared" ? "Đang chờ đến lượt giao bài." : pending ? (slow ? "Đang soạn lâu hơn thường lệ." : "Đang soạn bài…")
    : plan && "skills" in plan && (plan.journeyId || plan.skills.length)
      ? "Hôm nay đã có bài."
      : plan && "lessonIds" in plan && plan.lessonIds.length ? "Hôm nay đã có bài."
        : suspended ? speakingUnavailable + "." : plan ? "Lượt hôm nay chưa lưu được bài." : "";
  if (blocked && !status && !error) return null;
  return <div>
    {status && <p role="status">{status}</p>}
    {!blocked && (!status || retry || checkingReceipt) &&
      <button type="button" className={buttonClass(primary ? "primary" : "secondary", "lh-cta")} disabled={busy} data-notebook-primary={primary || undefined}
        onClick={() => void send()}>{busy ? (checkingReceipt ? "Đang kiểm tra…" : "Đang gửi…") : checkingReceipt ? "Kiểm tra lại" : retry ? "Thử lại bài hôm nay" : primary ? "Xin bài hôm nay" : "Xin bài"}</button>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
