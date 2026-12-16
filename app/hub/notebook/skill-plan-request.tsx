"use client";

import { useState } from "react";
import { apiJson } from "../api";
import { buttonClass } from "../ui";
import type { Plan, PlanStatus } from "./use-book";
import { speakingUnavailable } from "../../../lib/speaking/contracts";

export function NotebookPlanRequest({ subjectId, plan, language, slow, blocked, primary, onSaved }: {
  subjectId: string; plan: Plan | null; language: boolean; slow: boolean; blocked: boolean; primary: boolean; onSaved: (status: PlanStatus) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = plan?.status === "queued" || plan?.status === "leased";
  const suspended = plan?.status === "succeeded" && "skills" in plan && !plan.skills.length &&
    plan.blocked.some(lane => lane.skill === "speak" && lane.reason === "call_unavailable");
  async function send() {
    setBusy(true);
    setError("");
    try {
      onSaved(await apiJson<PlanStatus>(`/api/subjects/${subjectId}/${language ? "skill-plan" : "daily-plan"}`, { method: "POST" }));
    } catch (cause) {
      setError((cause as Error).message);
    } finally { setBusy(false); }
  }
  const status = plan?.status === "prepared" ? "Đang chờ đến lượt giao bài." : pending ? (slow ? "Đang soạn lâu hơn thường lệ." : "Đang soạn bài…")
    : plan && "skills" in plan && (plan.journeyId || plan.skills.length)
      ? "Hôm nay đã có bài."
      : plan && "lessonIds" in plan && plan.lessonIds.length ? "Hôm nay đã có bài."
        : suspended ? speakingUnavailable + "." : plan ? "Lượt hôm nay chưa lưu được bài." : "";
  if (blocked && !status && !error) return null;
  return <div>
    {status ? <p role="status">{status}</p> : !blocked &&
      <button type="button" className={buttonClass(primary ? "primary" : "secondary", "lh-cta")} disabled={busy} data-notebook-primary={primary || undefined}
        onClick={() => void send()}>{busy ? "Đang gửi…" : primary ? "Xin bài hôm nay" : "Xin bài"}</button>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
