"use client";

import { detectNotebookOnly, type SourceScope } from "../../../lib/subjects/source-scope";
import { SourceScopeField } from "../source-scope-field";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { finishRum, rumNow } from "../rum";
import { words } from "../words";
import { apiJson } from "../api";
import { clockTime, pencilLink } from "../paper-bits";
import { buttonClass, RouteLink } from "../ui";
import { requestsSpeaking, submitExtra } from "./submit-extra";
import type { Route } from "../use-route";

type Mode = "learn" | "practice" | "personal";
type RequestRow = { subjectId: string | null; kind: string; byLearner: boolean; id: string; mode: Mode | null; text: string; status: string; jobStatus: string | null; resultLessonId: string | null; responseNote: string | null; createdAt: string };
type Action = Exclude<Mode, "practice">;
const labels = { learn: words.request.new, personal: words.request.own };
const actions: Action[] = ["learn", "personal"];
const actionFor = (mode: Mode | null) => mode === "practice" ? "learn" : mode;
const DAY = 24 * 60 * 60 * 1000;
/** One line per kind of request: whatever is still being written, else the newest result or failure of the last day. */
function current(rows: RequestRow[], now: number, currentLessonId?: string) {
  return actions.flatMap(mode => {
    const mine = rows.filter(row => actionFor(row.mode) === mode && (!currentLessonId || row.resultLessonId !== currentLessonId));
    const row = mine.find(waiting) ?? mine.find(item => now - Date.parse(item.createdAt) < DAY);
    return row ? [row] : [];
  });
}
const waiting = (row: RequestRow) => !row.resultLessonId && ["queued", "in_job"].includes(row.status) &&
  !["failed", "expired", "cancelled"].includes(row.jobStatus ?? "");

export function AdaptiveRequests({ speakingAvailable, blank, primary, initial, subjectId, ownerId, go, onSaved, currentLessonId, sourceScope, personalOnly = false }: {
  speakingAvailable?: boolean; blank?: ReactNode; primary?: boolean; initial: RequestRow[]; subjectId: string; ownerId: string; go: (route: Route) => void; onSaved: () => void; currentLessonId?: string; sourceScope?: SourceScope; personalOnly?: boolean;
}) {
  const [rows, setRows] = useState<RequestRow[]>(() => current(initial, Date.now(), currentLessonId));
  const [note, setNote] = useState("");
  const [choice, setChoice] = useState<SourceScope>();
  const scope = choice ?? (detectNotebookOnly(note) ? "notebook" : sourceScope ?? "supplemental");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inflight = useRef(false);
  const timings = useRef(new Map<string, number>());
  const seen = useRef(new Set(initial.filter(row => row.resultLessonId).map(row => row.id)));
  const query = new URLSearchParams({ subjectId });
  const listUrl = "/api/requests?" + query.toString();
  const pending = rows.some(waiting);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const { requests } = await apiJson<{ requests: RequestRow[] }>(listUrl);
        if (!active) return;
        if (requests.some(row => row.resultLessonId && !seen.current.has(row.id))) onSaved();
        requests.forEach(row => {
          const started = timings.current.get(row.id);
          if (row.resultLessonId && started !== undefined) { finishRum("lesson_ready", started); timings.current.delete(row.id); }
          if (row.resultLessonId) seen.current.add(row.id);
        });
        setRows(current(requests, Date.now(), currentLessonId));
      } catch (cause) {
        if (active) setError((cause as Error).message);
      }
    };
    const visible = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", visible);
    const timer = pending ? window.setInterval(visible, 5000) : undefined;
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [listUrl, pending, onSaved, currentLessonId]);

  const mode = note.trim() ? "personal" : "learn";
  const blocked = (!!blank && mode === "learn") || (personalOnly && mode === "learn") || rows.some(row =>
    actionFor(row.mode) === mode && waiting(row) && row.status !== "queued");

  async function send() {
    if (inflight.current || blocked) return;
    if (speakingAvailable && scope !== "notebook" && requestsSpeaking(note)) {
      go({view:"practice-speaking", id:subjectId});
      return;
    }
    inflight.current = true;
    setBusy(true);
    setError("");
    const started = rumNow();
    try {
      const request = await submitExtra<RequestRow>(ownerId, { mode, subjectId, note: note.trim(),
        ...(mode === "personal" && (choice || detectNotebookOnly(note)) ? {sourceScope:scope} : {}) });
      if (request.resultLessonId) finishRum("lesson_ready", started);
      else timings.current.set(request.id, started);
      setRows(shown => [request, ...shown.filter(row => actionFor(row.mode) !== mode)]);
      setNote("");
      setChoice(undefined);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
      inflight.current = false;
    }
  }

  return <div>
    <form className="space-y-3" onSubmit={event => { event.preventDefault(); void send(); }}>
      <label className="block">{words.request.ownPrompt}
        <textarea className="block w-full resize-y font-hand text-xl leading-7" rows={2}
          disabled={busy} required={personalOnly} maxLength={1000} value={note}
          onChange={event => { setNote(event.target.value); setError(""); }}
          placeholder={personalOnly ? "Ví dụ: ôn cách hẹn lịch" : "Để trống để Learn chọn bài tiếp theo"} />
      </label>
      {mode === "personal" && <SourceScopeField value={scope} onChange={setChoice} disabled={busy} />}
      {blank && mode === "learn" ? blank : <button type="submit" data-notebook-primary={primary || undefined}
        className={buttonClass(primary ? "primary" : "secondary","lh-cta")} disabled={busy || blocked}>
        {busy ? "Đang kiểm tra…" : error ? "Kiểm tra và thử lại" : "Xin bài mới"}
      </button>}
      {error && <p role="alert" className="text-brick">{error}</p>}
    </form>
    {rows.map(row => <div key={row.id} className="min-w-0 font-hand">
      <p role="status" className="text-sm leading-snug text-muted">
        {labels[actionFor(row.mode) ?? "learn"]} · {row.resultLessonId ? row.responseNote || words.status.ready :
          waiting(row) ? clockTime(row.createdAt) + " · " + words.status.writing : row.responseNote || words.status.notWritten}
      </p>
      {row.resultLessonId && <RouteLink route={{view:"lesson",id:row.resultLessonId}} go={go} className={pencilLink}>
        {words.action.open}
      </RouteLink>}
    </div>)}
  </div>;
}
