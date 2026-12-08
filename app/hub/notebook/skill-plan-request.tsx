"use client";

import { useState } from "react";
import { apiJson } from "../api";
import { languageSkillLabels } from "../language-labels";
import { buttonClass } from "../ui";
import type { Plan, PlanStatus } from "./use-book";
import { speakingUnavailable } from "../../../lib/speaking/contracts";

export function NotebookPlanRequest({ subjectId, plan, language, slow, blocked, onSaved }: {
  subjectId: string; plan: Plan | null; language: boolean; slow: boolean; blocked: boolean; onSaved: (status: PlanStatus) => void;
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
  const status = pending ? (slow ? "Đang soạn lâu hơn thường lệ." : "Đang soạn bài…")
    : plan && "skills" in plan && plan.skills.length
      ? "Đã giao: " + plan.skills.map(skill => languageSkillLabels[skill]).join(", ") + "."
      : plan && "lessonIds" in plan && plan.lessonIds.length ? "Hôm nay đã có bài."
        : suspended ? speakingUnavailable + "." : plan ? "Lượt hôm nay chưa lưu được bài." : blocked ? "Chưa đến lượt giao bài chính mới." : "";
  return <div>
    {status ? <p role="status">{status}</p> :
      <button type="button" className={buttonClass("secondary", "lh-cta")} disabled={busy}
        onClick={() => void send()}>{busy ? "Đang gửi…" : "Xin bài"}</button>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
