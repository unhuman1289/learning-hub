"use client";
import { useRef, useState } from "react";
import { requestsSpeaking, submitExtra } from "./notebook/submit-extra";
import { finishRum } from "./rum";
import { apiJson } from "./api";
import { paperAction } from "./paper-bits";
import { fieldClass, labelClass } from "./paper-dialog";
import { useLiveRefresh } from "./use-live-refresh";
import type { RequestView } from "./requests-panel";

type Work = RequestView & { mode: string | null; deferred?: boolean; jobStatus?: string | null };
const waiting = (r?: Work | null) => !!r && ["queued", "in_job"].includes(r.status) && !["failed","expired","cancelled"].includes(r.jobStatus ?? "");

export function NewLessonRequest({ ownerId, initial, subjectId, onOpen, onSpeaking }: { onSpeaking?: () => void; ownerId: string; initial: Work[]; subjectId: string; onOpen: (id: string) => void }) {
  const sending = useRef(false);
  const started = useRef<number | null>(null);
  const [request, setRequest] = useState<Work | null>(() => initial.find(r => r.subjectId === subjectId && r.kind === "extra_practice" && waiting(r)) ?? null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLiveRefresh(async () => {
    if (!request) return;
    const { request: saved } = await apiJson<{request: Work}>("/api/requests?id=" + encodeURIComponent(request.id));
    if (saved.id !== request.id || saved.subjectId !== subjectId) return;
    setRequest(saved);
    if (saved.status === "done" && saved.resultLessonId) {
      if (started.current !== null) finishRum("lesson_ready", started.current);
      started.current = null;
      onOpen(saved.resultLessonId);
    }
  }, waiting(request), 5000);
  async function send() {
    if (sending.current) return;
    if (onSpeaking && requestsSpeaking(note)) return onSpeaking();
    sending.current = true;
    started.current = performance.now();
    setBusy(true); setError("");
    try {
      const saved = await submitExtra<Work>(ownerId, {
        subjectId, kind: "extra_practice", urgency: "now", text: note.trim() || "Bài tiếp theo",
      });
      setNote("");
      setRequest(saved);
      if (saved.resultLessonId && started.current !== null) { finishRum("lesson_ready", started.current); started.current = null; }
    } catch (e) { setError((e as Error).message); }
    finally { sending.current = false; setBusy(false); }
  }
  return (
    <form className="space-y-3" onSubmit={e => { e.preventDefault(); void send(); }}>
      {!waiting(request) && !request?.resultLessonId && <>
        <label className={labelClass}>Ghi chú cho bài mới (tuỳ chọn)
          <input className={fieldClass} value={note} disabled={busy} onChange={e => setNote(e.target.value)} maxLength={2000} placeholder="Ví dụ: muốn ôn cách hẹn lịch" />
        </label>
        <button type="submit" disabled={busy} className={paperAction}>Xin bài mới</button>
      </>}
      {waiting(request) && <p role="status" className="text-muted">
        {request?.deferred ? "Bài sẽ được soạn vào sáng mai." : request?.status === "queued" ? "Đã nhận yêu cầu, đang chờ xếp lượt." : "Đang soạn bài… thường mất khoảng 1–2 phút khi máy đang bật."}
      </p>}
      {request?.resultLessonId && <button type="button" onClick={() => onOpen(request.resultLessonId!)} className={paperAction}>Mở bài mới</button>}
      {request && !waiting(request) && !request.resultLessonId && <p role="status">{request.responseNote || "Chưa soạn được bài. Bạn có thể xin lại."}</p>}
      {error && <p role="alert" className="text-accent">{error}</p>}
    </form>
  );
}
