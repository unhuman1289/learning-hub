"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { denyRoomAccess, onRoomDenied } from "../room-access";
import { feedbackForItems, gradingPending } from "../../../lib/feedback-history";
import type { StudyDay } from "../../../lib/study-sql";
import type { DraftAnswers } from "../../../lib/lesson-v2/actions";
import type { readLessonV2 } from "../../../lib/lesson-v2/store";
import type { Drafts } from "../lesson-page";
import { startFeedbackPolling } from "./feedback-poll";
import { rumAfterPaint } from "../rum";
import type { SubmissionView } from "../lesson-v2/feedback";
import {
  editorKeys, lessonDraftKey, lessonReconnectScopeKey, newEditorKey, readEditorChoice, readOfflineRecord, readTabRejection,
  rememberEditorChoice, rememberTabRejection, type RecordIdentity, writeOfflineRecord,
} from "../lesson-v2/offline-draft";
import { parseLocalDraft, parseLocalSubmission, pendingRequestHash, sameAnswers, type PendingSubmission } from "./local-work";
import { isReaderPrefetched } from "./prefetch";
import { lessonCompletionEvent, publishCompletion } from "./completion-events";

export function waitingForFeedback(submission?: SubmissionView) {
  return !!submission && submission.attempts.some(attempt =>
    (attempt.assessment_state ? attempt.assessment_state === "handoff" || attempt.assessment_state === "grading"
      : !attempt.result && gradingPending(submission.job_status)) ||
    attempt.dispute?.status === "rechecking",
  );
}

export type Lesson = Awaited<ReturnType<typeof readLessonV2>>;
type LessonState = { draftRevision: number; draft: DraftAnswers; completedAt: string | null };
type Submitted = SubmissionView & { replayed: boolean };
type Reconcile = LessonState & {
  submission: Submitted | null; gradingPending: boolean; keyConflict: boolean; requestHash: string | null;
};
type Conflict = { reason: string; remote: LessonState; canResolve: boolean };
const assessmentConflictCode = (code?: string) => code === "grading_pending" ? "assessment_pending" : code;
const conflictMessage: Record<string, string> = {
  revision_conflict: "Bản nháp đã lưu vừa thay đổi. Bài trên máy này vẫn còn.",
  submission_conflict: "Đã có lượt nộp khác. Bài trên máy này vẫn còn.",
  lesson_completed: "Bài đã hoàn thành. Mở lại bài để tiếp tục lượt nộp đang giữ.",
  assessment_pending: "Lượt trước đang chờ chấm. Bài trên máy này vẫn còn.",
  state_conflict: "Trạng thái bài vừa thay đổi. Bài trên máy này vẫn còn.",
  legacy: "Chưa thể xác nhận lượt nộp. Bài trên máy này vẫn còn.",
};
type ReaderPayload = { lesson: Lesson; submissions: SubmissionView[]; study: StudyDay; pageEdgeHint?: boolean };
class RequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter = 0,
    readonly code?: string,
  ) {
    super(message);
  }
}
async function requestJson<T>(url: string, init: RequestInit, ownerId: string, requireProfile: boolean): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { cache: "no-store", ...init });
  } catch {
    throw new RequestError("Mất kết nối.", 0);
  }
  const profile = response.headers.get("X-LH-Profile");
  if ([401, 403, 404].includes(response.status) || response.headers.has("X-LH-Offline") ||
    (response.ok && (requireProfile || profile !== null) && profile !== ownerId)) {
    throw new RequestError("Hồ sơ hoặc quyền xem đã thay đổi.", 403);
  }
  const value = (await response.json().catch(() => null)) as (T & { error?: string; code?: string }) | null;
  if (!response.ok || !value) {
    const retry = response.headers.get("Retry-After");
    const seconds = retry === null ? 60 : /^\d+$/.test(retry) ? Number(retry) : (Date.parse(retry) - Date.now()) / 1000;
    throw new RequestError(value?.error || "Chưa xác nhận thao tác.", response.status,
      Number.isFinite(seconds) ? Math.max(0, seconds) : 60, value?.code);
  }
  return value;
}
function clearReconnectScope() {
  try {
    sessionStorage.removeItem(lessonReconnectScopeKey);
    sessionStorage.removeItem("lh:resume-lesson");
  } catch { /* Retry remains available from the reader. */ }
}

function readEditorWork(key: string) {
  const draftRecord = readOfflineRecord(key);
  const local = parseLocalDraft(draftRecord?.draft);
  const submissionKey = key + ":submission";
  const submissionRecord = readOfflineRecord(submissionKey);
  const input = parseLocalSubmission(submissionRecord?.draft);
  const marker = input && readTabRejection(submissionKey);
  const queued = marker === "saved:" + input?.clientSubmissionId ? undefined : input;
  const rejected = !!queued && (submissionRecord?.rejected || marker === queued.clientSubmissionId);
  return {
    key, local, queued, rejected,
    draftIdentity: local && draftRecord ? { key, raw: draftRecord.raw } : null,
    submissionIdentity: queued && submissionRecord ? { ...submissionRecord, key: submissionKey } : null,
  };
}

function readIdentifiedDraft(identity: RecordIdentity | null) {
  const record = identity && readOfflineRecord(identity.key);
  if (record && record.raw === identity.raw) return parseLocalDraft(record.draft);
}

export function useLessonSession({ id, ownerId, learner, drafts, onLoaded, onClosed, onCompleted }: {
  id: string;
  ownerId: string;
  learner: string | null;
  drafts: Drafts;
  onLoaded?: (id: string, subject: string, study: StudyDay) => void;
  onClosed?: (id: string) => void;
  onCompleted?: () => Promise<void>;
}) {
  useEffect(() => () => onClosed?.(id), [id, onClosed]);
  const [hadPrefetch] = useState(() => isReaderPrefetched(ownerId, learner, id));
  const [verification, setVerification] = useState<"loading" | "failed" | null>("loading");
  const [lesson, setLesson] = useState<Lesson | null>(null);
  const [answers, setAnswers] = useState<DraftAnswers>({}),
    [error, setError] = useState(""),
    [state, setState] = useState(""),
    [busy, setBusy] = useState(false),
    [history,setHistory]=useState<SubmissionView[]>([]),
    [feedbackError,setFeedbackError]=useState(""),
    [pending, setPending] = useState(false),
    [mayRetrySubmission, setMayRetrySubmission] = useState(false),
    [savedAnswers, setSavedAnswers] = useState<DraftAnswers>({});
  const [revealing, setRevealing] = useState(false);
  const revealInFlight = useRef(new Set<string>());
  const revision = useRef(0),
    latest = useRef<DraftAnswers>({}),
    saved = useRef("{}"),
    saveInFlight = useRef<Promise<boolean> | null>(null),
    ready = useRef(false),
    generation = useRef(0);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const sessionRequest = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  const accessCheck = useRef<Promise<Lesson> | null>(null);
  const [readerRetry, setReaderRetry] = useState(0);
  const [workChoices, setWorkChoices] = useState<ReturnType<typeof readEditorWork>[]>([]);
  const writeKey = useRef<string | null>(null);
  const editorChoice = useRef<{ lesson: string; key: string } | null>(null);
  const draftIdentity = useRef<RecordIdentity | null>(null);
  const submissionIdentity = useRef<RecordIdentity | null>(null);
  const rejectedIdentity = useRef<RecordIdentity | null>(null);
  const submissionBlock = useRef<string | undefined>(undefined);
  const rejectedInput = useRef<{ input: PendingSubmission; status?: number } | null>(null);
  const pendingSubmission = useRef<PendingSubmission | null>(null);
  const verifiedKey = useRef<string | null>(null);
  const submissionInFlight = useRef(false);
  const retryAt = useRef(0);
  const reconnectRequested = useRef(false);
  const resumeAfterVerification = useRef(false);
  const completionInFlight = useRef(false);
  const completionEpoch = useRef(0);
  const completionUncertain = useRef(false);
  const [completionNotice, setCompletionNotice] = useState("");
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    const update = () => setOffline(!navigator.onLine);
    update();
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => { window.removeEventListener("online", update); window.removeEventListener("offline", update); };
  }, []);
  const cacheKey = lessonDraftKey(ownerId, id),
    readonly = learner !== null,
    url = `/api/lessons/${id}`,
    suffix = learner ? "?learner=" + encodeURIComponent(learner) : "";
  const [pageEdgeHint, setPageEdgeHint] = useState(false);
  const cache = useRef(drafts);
  useEffect(() => {
    cache.current = drafts;
  }, [drafts]);
  const retryReader = useCallback(() => setReaderRetry(value => value + 1), []);
  const json = useCallback(async <T,>(path: string, init?: RequestInit, requireProfile = false): Promise<T> => {
    const request = sessionRequest.current;
    if (!request || request.signal.aborted) throw Error("Phiên đọc đã đóng.");
    try {
      // Reconnect and autosave can run without a button in the DOM.
      while (init?.method && accessCheck.current) await accessCheck.current;
      if (request.signal.aborted) throw Error("Phiên đọc đã đóng.");
      return await requestJson<T>(path, { signal: request.signal, ...init }, ownerId, requireProfile);
    } catch (cause) {
      if (cause instanceof RequestError && cause.status === 403 && !request.signal.aborted && !init?.signal?.aborted) {
        denyRoomAccess(ownerId);
      }
      throw cause;
    }
  }, [ownerId]);
  const readCompletion = useCallback(async (signal?: AbortSignal) => {
    const { lesson: remote } = await json<{ lesson: Lesson }>(url + suffix, {
      headers: { "X-LH-Profile": ownerId }, ...(signal && { signal }),
    });
    if (remote.id !== id) throw Error("Chưa xác nhận được bài đang mở.");
    return remote;
  }, [id, json, ownerId, suffix, url]);
  function chooseWork(key = newEditorKey(cacheKey)) {
    if (verification || readonly || !workChoices.length) return;
    editorChoice.current = { lesson: cacheKey, key };
    rememberEditorChoice(cacheKey, key);
    retryReader();
  }
  useEffect(() => {
    const version = ++generation.current;
    const controller = new AbortController();
    sessionRequest.current = controller;
    let confirmed = false;
    let checkingRequest: AbortController | undefined;
    ready.current = false;
    verifiedKey.current = null;
    setConflict(null);
    setWorkChoices([]);
    const preferred = readonly ? undefined : editorChoice.current?.lesson === cacheKey
      ? editorChoice.current.key : readEditorChoice(cacheKey);
    const available = readonly || preferred ? [] : editorKeys(cacheKey).map(readEditorWork).filter(work => work.local || work.queued);
    const selected = preferred ? readEditorWork(preferred) :
      available.length === 1 && available[0].key === cacheKey ? available[0] : undefined;
    const choices = selected || cache.current.values[cacheKey] ? [] : available;
    const pendingRecord = selected?.submissionIdentity;
    // When storage is full this mounted, owner-keyed editor is the only copy.
    const queued = selected?.queued ?? (!readonly && !submissionIdentity.current ? pendingSubmission.current : null);
    const local = readonly ? undefined : parseLocalDraft(cache.current.values[cacheKey]) ?? selected?.local;
    draftIdentity.current = selected?.draftIdentity ?? null;
    submissionIdentity.current = selected?.rejected ? null : pendingRecord ?? null;
    rejectedIdentity.current = selected?.rejected ? pendingRecord ?? null : null;
    rejectedInput.current = selected?.rejected && queued ? { input: queued } : null;
    pendingSubmission.current = selected?.rejected ? null : queued ?? null;
    submissionBlock.current = assessmentConflictCode(pendingRecord?.blocked);
    retryAt.current = pendingRecord?.retryAt ?? 0;
    setPending(!!pendingSubmission.current);
    setMayRetrySubmission(false);
    setRevealing(false);
    const recovery = local?.answers ?? queued?.answers;
    if (readonly) clearReconnectScope();
    const invalidate = (message: string) => {
      if (generation.current !== version) return;
      generation.current++;
      controller.abort();
      checkingRequest?.abort();
      accessCheck.current = null;
      setChecking(false);
      ready.current = false;
      verifiedKey.current = null;
      onClosed?.(id);
      saveInFlight.current = null;
      submissionInFlight.current = false;
      completionInFlight.current = false;
      reconnectRequested.current = false;
      setBusy(false);
      setConfirmFinish(false);
      setConflict(null);
      setWorkChoices([]);
      setAnswers({});
      setHistory([]);
      setLesson(null);
      setError(message);
      setVerification(message ? "failed" : "loading");
    };
    const revoke = () => {
      clearReconnectScope();
      resumeAfterVerification.current = false;
      invalidate("Hồ sơ hoặc quyền xem đã thay đổi.");
    };
    const stopListening = onRoomDenied(ownerId, revoke);
    const profileChange = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== ownerId) flushSync(revoke);
    };
    const profileStorage = (event: StorageEvent) => {
      if (event.key === "lh-offline-profile" && event.newValue !== ownerId) flushSync(revoke);
    };
    const suspend = () => flushSync(() => invalidate(""));
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      suspend();
      retryReader();
    };
    const revalidate = () => {
      if (document.hidden || controller.signal.aborted) return;
      if (!confirmed) {
        suspend();
        retryReader();
        return;
      }
      checkingRequest?.abort();
      checkingRequest = new AbortController();
      const read = readCompletion(checkingRequest.signal);
      accessCheck.current = read;
      flushSync(() => setChecking(true));
      void read.then(() => {
        if (accessCheck.current !== read) return;
        accessCheck.current = null;
        setChecking(false);
      }, () => {
        if (accessCheck.current === read) flushSync(() => invalidate("Chưa xác nhận được bài đang mở."));
      });
    };
    window.addEventListener("lh:profile-change", profileChange);
    window.addEventListener("storage", profileStorage);
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", restore);
    window.addEventListener("focus", revalidate);
    document.addEventListener("visibilitychange", revalidate);
    const query = new URLSearchParams(suffix.slice(1));
    query.set("view", "reader");
    setVerification("loading");
    setError("");
    json<ReaderPayload>(url + "?" + query, { headers: { "X-LH-Profile": ownerId } }, true)
      .then(({ lesson: result, submissions, study, pageEdgeHint }) => {
        if (generation.current !== version) return;
        if (result.id !== id) {
          denyRoomAccess(ownerId);
          return;
        }
        confirmed = true;
        setPageEdgeHint(!readonly && !!pageEdgeHint);
        const remote = result.draft;
        const matching = recovery && sameAnswers(recovery, remote);
        revision.current = matching ? result.draftRevision : local?.revision ?? queued?.draftRevision ?? result.draftRevision;
        ready.current = !choices.length && revision.current === result.draftRevision;
        if (matching && !pendingSubmission.current && draftIdentity.current) {
          writeOfflineRecord(draftIdentity.current.key, undefined, draftIdentity.current);
          draftIdentity.current = null;
          cache.current.set(cacheKey, undefined);
        }
        if (!ready.current && !choices.length && !pendingSubmission.current) {
          setConflict({ reason: "revision_conflict", remote: result, canResolve: !result.completedAt });
          setError(conflictMessage.revision_conflict);
        }
        latest.current = recovery ?? remote;
        saved.current = JSON.stringify(remote);
        setSavedAnswers(remote);
        setAnswers(latest.current);
        setHistory(submissions);
        setLesson(result);
        verifiedKey.current = choices.length ? null : cacheKey;
        setWorkChoices(choices);
        if (!readonly) {
          try {
            if (sessionStorage.getItem("lh:resume-lesson") === "1" &&
                sessionStorage.getItem(lessonReconnectScopeKey) === cacheKey) resumeAfterVerification.current = true;
            sessionStorage.removeItem("lh:resume-lesson");
            sessionStorage.setItem(lessonReconnectScopeKey, cacheKey);
          } catch { /* The learner can retry from the reader. */ }
        }
        onLoaded?.(result.id, result.subjectId, study);
        const localPersisted = draftIdentity.current || submissionIdentity.current || rejectedIdentity.current;
        setState(recovery && !matching ? (localPersisted ? "Bài còn trên máy này" : "Chưa lưu, đừng đóng trang") : "");
        setVerification(null);
      })
      .catch((e) => {
        if (generation.current !== version) return;
        setError(e.message);
        setVerification("failed");
      });
    return () => {
      generation.current = version + 1;
      controller.abort();
      checkingRequest?.abort();
      accessCheck.current = null;
      stopListening();
      ready.current = false;
      window.removeEventListener("lh:profile-change", profileChange);
      window.removeEventListener("storage", profileStorage);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("focus", revalidate);
      document.removeEventListener("visibilitychange", revalidate);
    };
  }, [url, suffix, cacheKey, readonly, onLoaded, onClosed, ownerId, id, readerRetry, retryReader, json, readCompletion]);
  useEffect(() => {
    if (verification !== "failed") return;
    const reconnect = () => {
      resumeAfterVerification.current = true;
      retryReader();
    };
    window.addEventListener("online", reconnect);
    return () => window.removeEventListener("online", reconnect);
  }, [verification, retryReader]);
  const refreshFeedback=useCallback(async()=>{
    if (verifiedKey.current !== cacheKey) return;
    const version=generation.current;
    try{
      const value=await json<{submissions:SubmissionView[];lesson:Pick<Lesson,"items"|"stages"|"tutorLocked">}>(url+"/feedback"+suffix);
      if(generation.current!==version)return;
      setHistory(value.submissions);setFeedbackError("");
      // Add server-authored check questions without touching draft revision, answers or current page.
      setLesson(current=>current?{...current,items:value.lesson.items,stages:value.lesson.stages,tutorLocked:value.lesson.tutorLocked}:current);
    }catch(e){if(generation.current===version)setFeedbackError((e as Error).message);}
  },[url,suffix,cacheKey,json]);
  const feedbackStarted = useRef<{ submissionId: string; at: number } | null>(null);
  useEffect(() => {
    const timing = feedbackStarted.current;
    const entry = timing && history.find(item => item.id === timing.submissionId);
    if (!timing || !entry || !entry.attempts.length || !entry.attempts.every(attempt => !!attempt.result)) return;
    feedbackStarted.current = null;
    return rumAfterPaint("submit_feedback", timing.at);
  }, [history]);
  const gradeStarted = useRef<{ submissionId: string; at: number } | null>(null);
  useEffect(() => {
    const timing = gradeStarted.current;
    if (!timing || !history.some(entry => entry.id === timing.submissionId)) return;
    gradeStarted.current = null;
    return rumAfterPaint("grade", timing.at);
  }, [history]);

  const waitingForGrade = lesson?.items.some(item => waitingForFeedback(feedbackForItems(history, [item.id])[0])) ?? false;
  const activeFeedback = lesson?.items.flatMap(item => {
    const submission = feedbackForItems(history, [item.id])[0];
    return waitingForFeedback(submission) ? submission.attempts.filter(attempt => attempt.item_id === item.id) : [];
  }) ?? [];
  const watch = activeFeedback.map(attempt => [
    attempt.id, attempt.assessment_state ?? (attempt.result ? "ready" : "grading"), attempt.dispute?.status === "rechecking",
  ].join(":")).join(",");
  const handoffOnly = activeFeedback.length > 0 && activeFeedback.every(attempt =>
    attempt.assessment_state === "handoff" && attempt.dispute?.status !== "rechecking");
  const waitingCreated = history.find(entry => waitingForFeedback(entry))?.created_at;
  useEffect(() => {
    if (verification || !waitingForGrade || busy || !watch) return;
    const parsed = waitingCreated ? Date.parse(waitingCreated) : NaN;
    const entries = watch.split(",").map(entry => entry.split(":"));
    const queries: URLSearchParams[] = [];
    for (let offset = 0; offset < entries.length; offset += 25) {
      const batch = entries.slice(offset, offset + 25);
      const query = new URLSearchParams(suffix.slice(1));
      query.set("watch", batch.map(([id]) => id).join(","));
      query.set("states", batch.map(([, state]) => state).join(","));
      query.set("rechecks", batch.filter(([, , recheck]) => recheck === "true").map(([id]) => id).join(","));
      queries.push(query);
    }
    return startFeedbackPolling({
      startedAt: Number.isFinite(parsed) ? parsed : Date.now(),
      minimumDelay: handoffOnly ? 30_000 : undefined,
      visible: () => document.visibilityState === "visible",
      subscribe: change => { document.addEventListener("visibilitychange", change); return () => document.removeEventListener("visibilitychange", change); },
      read: async () => {
        const values = await Promise.all(queries.map(query => json<{ changed: boolean }>(url + "/feedback?" + query)));
        if (values.some(value => value.changed)) await refreshFeedback();
      },
    });
  }, [verification, waitingForGrade, busy, watch, handoffOnly, waitingCreated, suffix, url, refreshFeedback, json]);
  const editorWriteKey = useCallback(() => {
    // A duplicated tab can inherit sessionStorage. Each live editor still writes to its own key.
    if (!writeKey.current?.startsWith(cacheKey + ":editor:")) writeKey.current = newEditorKey(cacheKey);
    return writeKey.current;
  }, [cacheKey]);
  const rememberWork = useCallback((key: string) => {
    editorChoice.current = { lesson: cacheKey, key };
    rememberEditorChoice(cacheKey, key);
  }, [cacheKey]);
  const retireRejected = useCallback(() => {
    const identity = rejectedIdentity.current;
    const rejection = rejectedInput.current;
    if (identity && rejection) {
      if (!writeOfflineRecord(identity.key, undefined, identity)) {
        rememberTabRejection(identity.key, rejection.input.clientSubmissionId, true);
      }
    }
    rejectedIdentity.current = null;
    rejectedInput.current = null;
  }, []);
  const storeDraft = useCallback((value: string) => {
    cache.current.set(cacheKey, value);
    const key = editorWriteKey();
    const previous = draftIdentity.current;
    const record = writeOfflineRecord(key, value, { raw: previous?.key === key ? previous.raw : undefined });
    if (record?.raw) {
      draftIdentity.current = { key, raw: record.raw };
      rememberWork(key);
      // The legacy slot can move to the editor. A fork leaves its source editor's work intact.
      if (previous?.key === cacheKey) writeOfflineRecord(previous.key, undefined, previous);
    }
    setState(record ? "Bài còn trên máy này" : "Chưa lưu, đừng đóng trang");
    return !!record;
  }, [cacheKey, editorWriteKey, rememberWork]);
  const clearDraft = useCallback((identity: RecordIdentity | null) => {
    if (identity) writeOfflineRecord(identity.key, undefined, identity);
    if (draftIdentity.current === identity) draftIdentity.current = null;
    cache.current.set(cacheKey, undefined);
  }, [cacheKey]);
  const acceptCompletion = useCallback((remote: Lesson, previous: Lesson, requested = false) => {
    const changed = remote.completedAt !== previous.completedAt;
    const remoteDraftChanged = remote.draftRevision !== revision.current || !sameAnswers(remote.draft, JSON.parse(saved.current));
    setLesson(current => current && {
      ...current, updated: remote.updated, completedAt: remote.completedAt, draft: remote.draft, draftRevision: remote.draftRevision,
      // Preserve current hints, feedback and drafts. Replace only the server's media grant.
      items: current.items.map(item => item.audio
        ? { ...item, audio: remote.items.find(next => next.id === item.id)?.audio }
        : item),
    });
    if (remoteDraftChanged) {
      const hasLocalWork = pendingSubmission.current || rejectedInput.current || !sameAnswers(latest.current, JSON.parse(saved.current));
      if (hasLocalWork && !sameAnswers(latest.current, remote.draft)) {
        ready.current = false;
        setConflict({ reason: "revision_conflict", remote, canResolve: !remote.completedAt && !pendingSubmission.current });
        setError(conflictMessage.revision_conflict);
      } else if (!pendingSubmission.current && !rejectedInput.current) {
        revision.current = remote.draftRevision;
        saved.current = JSON.stringify(remote.draft);
        setSavedAnswers(remote.draft);
        latest.current = remote.draft;
        if (!learner) clearDraft(draftIdentity.current);
        setAnswers(remote.draft);
        setConflict(null);
        setState("");
        ready.current = true;
      }
    } else if (changed) {
      if (!remote.completedAt && pendingSubmission.current) setConflict(null);
      else setConflict(current => current && { ...current, canResolve: !remote.completedAt });
      if (!remote.completedAt && !pendingSubmission.current && !conflict) ready.current = true;
    }
    if (remote.completedAt) ready.current = false;
    if (changed) {
      setConfirmFinish(false);
      setJustCompleted(requested && !!remote.completedAt);
      setCompletionNotice(requested ? (remote.completedAt ? "Đã đánh dấu xong bài." : "Đã mở lại bài.")
        : (remote.completedAt ? "Bài đã được đánh dấu xong ở nơi khác." : "Bài đã được mở lại ở nơi khác."));
      publishCompletion(learner ?? ownerId, remote, requested);
      void onCompleted?.().catch(() => {});
    }
    if (changed || remoteDraftChanged) void refreshFeedback();
    return remoteDraftChanged;
  }, [learner, ownerId, clearDraft, conflict, refreshFeedback, onCompleted]);

  const completed = !!lesson?.completedAt;
  const save = useCallback(async (): Promise<boolean> => {
    const version = generation.current;
    if (readonly || completed || verifiedKey.current !== cacheKey || !ready.current || pendingSubmission.current) return false;
    if (saveInFlight.current) {
      await saveInFlight.current;
      if (generation.current !== version || !ready.current || pendingSubmission.current) return false;
    }
    const snapshot = latest.current;
    if (sameAnswers(snapshot, JSON.parse(saved.current))) return true;
    const rejected = rejectedInput.current;
    if ((rejectedIdentity.current || rejected?.status === 422) && rejected?.input.answers &&
      sameAnswers(snapshot, rejected.input.answers)) return false;
    const baseRevision = revision.current;
    const sentIdentity = draftIdentity.current;
    const acknowledge = (remoteRevision: number, draft: DraftAnswers) => {
      revision.current = remoteRevision;
      saved.current = JSON.stringify(draft);
      setSavedAnswers(draft);
      if (rejected && rejectedInput.current === rejected) retireRejected();
      if (latest.current === snapshot) {
        clearDraft(sentIdentity);
        setState("Đã lưu");
      } else {
        const value = JSON.stringify({ revision: remoteRevision, answers: latest.current });
        // This editor's newer answers can now be saved against the acknowledged revision.
        storeDraft(value);
      }
      return true;
    };
    setState("Đang lưu…");
    setError("");
    const promise = json<{ revision: number }>(url + "/draft", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision: baseRevision, answers: snapshot }),
    })
      .then(result => generation.current === version && acknowledge(result.revision, snapshot))
      .catch(async (e: Error) => {
        if (generation.current !== version) return false;
        if (e instanceof RequestError && [0, 409, 503].includes(e.status)) {
          try {
            const remote = await readCompletion();
            if (generation.current !== version) return false;
            const completionChanged = lesson && remote.completedAt !== lesson.completedAt;
            if (sameAnswers(remote.draft, snapshot)) {
              acknowledge(remote.draftRevision, remote.draft);
              if (completionChanged) acceptCompletion(remote, lesson);
              return true;
            }
            const draftChanged = remote.draftRevision !== baseRevision || !sameAnswers(remote.draft, JSON.parse(saved.current));
            if (completionChanged) acceptCompletion(remote, lesson);
            else if (draftChanged || (e.status === 409 && !remote.completedAt && e.code !== "lesson_completed")) {
              ready.current = false;
              setConflict({ reason: "revision_conflict", remote, canResolve: !remote.completedAt });
            }
          } catch {
            if (generation.current !== version) return false;
            if (e.status === 409 && e.code !== "lesson_completed") ready.current = false;
          }
        }
        setError(e.message);
        const persisted = readIdentifiedDraft(draftIdentity.current);
        setState(persisted && sameAnswers(persisted.answers, latest.current) ? "Bài còn trên máy này" : "Chưa lưu, đừng đóng trang");
        return false;
      })
      .finally(() => {
        if (saveInFlight.current === promise) saveInFlight.current = null;
      });
    saveInFlight.current = promise;
    return promise;
  }, [readonly, completed, lesson, url, cacheKey, clearDraft, storeDraft, retireRejected, acceptCompletion, readCompletion, json]);
  useEffect(() => {
    if (!lesson || readonly || busy || pending || conflict || JSON.stringify(answers) === saved.current) return;
    const timer = setTimeout(() => {
      void save();
    }, 800);
    return () => clearTimeout(timer);
  }, [answers, lesson, readonly, busy, pending, conflict, save]);
  useEffect(() => {
    if (!lesson || readonly || verification || busy || pending) return;
    function reconnect() {
      if (JSON.stringify(latest.current) !== saved.current) void save();
    }
    window.addEventListener("online", reconnect);
    return () => window.removeEventListener("online", reconnect);
  }, [lesson, readonly, verification, busy, pending, save]);
  useEffect(() => {
    const leave = (e: BeforeUnloadEvent) => {
      if (pendingSubmission.current || JSON.stringify(latest.current) !== saved.current) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", leave);
    return () => window.removeEventListener("beforeunload", leave);
  }, []);
  function change(itemId: string, value: DraftAnswers[string]) {
    if (readonly || completed || pendingSubmission.current || verification || verifiedKey.current !== cacheKey) return;
    const next = { ...latest.current, [itemId]: value };
    latest.current = next;
    setAnswers(next);
    if (rejectedIdentity.current && ready.current && sameAnswers(next, JSON.parse(saved.current))) {
      retireRejected();
      clearDraft(draftIdentity.current);
      setState("Đã lưu");
      return;
    }
    if (storeDraft(JSON.stringify({ revision: revision.current, answers: next })) && rejectedIdentity.current &&
      !sameAnswers(next, rejectedInput.current?.input.answers ?? {})) {
      retireRejected();
    }
  }
  async function reveal(itemId: string, level: "hint1" | "hint2" | "solution") {
    if (readonly || completed || verification || verifiedKey.current !== cacheKey ||
      pendingSubmission.current || revealInFlight.current.has(itemId)) return false;
    const version = generation.current;
    revealInFlight.current.add(itemId);
    setRevealing(true);
    type Receipt = Lesson["items"][number]["revealed"];
    function receive(revealed: Receipt, submissions?: SubmissionView[]) {
      if (generation.current !== version) return false;
      setLesson(current => current && { ...current, items: current.items.map(item => item.id === itemId
        ? { ...item, revealed: {
          ...item.revealed, ...revealed,
          hints: item.revealed.hints.length > revealed.hints.length ? item.revealed.hints : revealed.hints,
          solutionSeen: item.revealed.solutionSeen || revealed.solutionSeen,
        } } : item) });
      if (submissions) void refreshFeedback();
      return true;
    }
    try {
      const { support, submissions, ...revealed } = await json<Omit<Receipt, "solutionSeen"> & { support: string; submissions?: SubmissionView[] }>(
        url + `/items/${itemId}/reveal`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-LH-Profile": ownerId },
          body: JSON.stringify({ level }),
        });
      return receive({ ...revealed, solutionSeen: support === "solution" }, submissions);
    } catch (e) {
      // The write may already have reached the server. Verify the same question without
      // sending a second write or touching drafts, revisions or the active page.
      if (generation.current !== version || !(e instanceof RequestError) || (e.status !== 0 && e.status < 500)) return false;
      const remote = await readCompletion().catch(() => undefined);
      const receipt = remote?.items.find(item => item.id === itemId)?.revealed;
      if (!receipt || !(level === "solution" ? receipt.solutionSeen && receipt.solution : receipt.hints.length >= (level === "hint1" ? 1 : 2))) return false;
      const displayed = receive(receipt);
      if (displayed && level === "solution") void refreshFeedback();
      return displayed;
    } finally {
      revealInFlight.current.delete(itemId);
      if (generation.current === version) setRevealing(revealInFlight.current.size > 0);
    }
  }
  function updatePendingRecord(input: PendingSubmission, state: { blocked?: string; retryAt?: number; rejected?: boolean }) {
    const identity = submissionIdentity.current;
    if (identity) {
      const updated = writeOfflineRecord(identity.key, JSON.stringify(input), identity, state);
      if (updated?.raw) submissionIdentity.current = { ...identity, raw: updated.raw };
    }
  }

  function releasePending() {
    const identity = submissionIdentity.current;
    if (identity) writeOfflineRecord(identity.key, undefined, identity);
    submissionIdentity.current = null;
    submissionBlock.current = undefined;
    pendingSubmission.current = null;
    retryAt.current = 0;
    setPending(false);
    setMayRetrySubmission(false);
  }

  async function submit(checkOnly = false) {
    if (!lesson || readonly || verification || verifiedKey.current !== cacheKey || submissionInFlight.current || revealInFlight.current.size ||
      (!pendingSubmission.current && (checkOnly || busy || completed))) return;
    if (Date.now() < retryAt.current) {
      setError("Bạn vừa nộp nhiều lần. Hãy đợi trước khi thử lại.");
      return;
    }
    const version = generation.current;
    const started = performance.now();
    const acknowledge = (response: LessonState & { submission: Submitted }, input: PendingSubmission, identity: typeof draftIdentity.current) => {
      const { submission, draft } = response;
      if (!submission.replayed) {
        if (submission.attempts.length && submission.attempts.every(attempt => attempt.result)) {
          gradeStarted.current = { submissionId: submission.id, at: started };
        }
        feedbackStarted.current = { submissionId: submission.id, at: started };
      }
      setHistory(current => [submission, ...current.filter(entry => entry.id !== submission.id)]);
      setLesson(current => current && { ...current, completedAt: response.completedAt });
      saved.current = JSON.stringify(draft);
      setSavedAnswers(draft);
      const submittedAnswers = input.answers;
      const newerLocal = submittedAnswers ? !sameAnswers(latest.current, submittedAnswers) :
        !!draftIdentity.current && !sameAnswers(latest.current, draft);
      if (newerLocal && !sameAnswers(latest.current, draft)) {
        ready.current = false;
        setConflict({ reason: "revision_conflict", remote: response, canResolve: !response.completedAt });
        setState(draftIdentity.current ? "Bài còn trên máy này" : "Chưa lưu, đừng đóng trang");
      } else {
        ready.current = true;
        revision.current = response.draftRevision;
        clearDraft(identity);
        latest.current = draft;
        setAnswers(draft);
        setConflict(null);
        // The submission summary owns the confirmed result. Clear the draft status.
        setState("");
      }
      if (submittedAnswers && !sameAnswers(submittedAnswers, draft)) {
        setError("Lượt nộp đã lưu. Có bản nháp mới hơn.");
      }
      releasePending();
      retireRejected();
      window.dispatchEvent(new CustomEvent("lh:lesson-changed", { detail: { subjectId: lesson.subjectId } }));
      void refreshFeedback();
    };
    const reconcile = async (input: PendingSubmission, identity: typeof draftIdentity.current) => {
      const remote = await json<Reconcile>(url + "/submissions?clientSubmissionId=" + encodeURIComponent(input.clientSubmissionId));
      if (generation.current !== version) return;
      if (remote.submission && !remote.requestHash) throw new Error("Chưa xác minh được nội dung của lượt nộp đã lưu.");
      if (remote.submission && remote.requestHash === await pendingRequestHash(input)) {
        if (generation.current === version) acknowledge({ ...remote, submission: remote.submission }, input, identity);
        return;
      }
      if (generation.current !== version) return;
      setLesson(current => current && current.completedAt !== remote.completedAt ? { ...current, completedAt: remote.completedAt } : current);
      const recorded = submissionBlock.current;
      const changed = remote.draftRevision !== input.draftRevision;
      const reason = remote.completedAt ? "lesson_completed" :
        remote.keyConflict || remote.submission || recorded === "submission_conflict" ? "submission_conflict" :
        changed ? "revision_conflict" :
        remote.gradingPending ? "assessment_pending" :
        recorded === "lesson_completed" || recorded === "assessment_pending" ? undefined : recorded;
      if (reason) {
        ready.current = false;
        // A reload must preserve a conflict even when the revision did not move.
        if (reason !== recorded) updatePendingRecord(input, { blocked: reason, retryAt: retryAt.current });
        submissionBlock.current = reason;
        setConflict({ reason, remote, canResolve: !remote.completedAt && !remote.gradingPending });
        setError(conflictMessage[reason] ?? conflictMessage.legacy);
        void refreshFeedback();
        return;
      }
      if (recorded) {
        submissionBlock.current = undefined;
        updatePendingRecord(input, { retryAt: retryAt.current });
      }
      setConflict(null);
      return remote;
    };

    submissionInFlight.current = true;
    setBusy(true);
    setMayRetrySubmission(false);
    setError("");
    try {
      if (!pendingSubmission.current) {
        if (saveInFlight.current) await saveInFlight.current;
        if (generation.current !== version) return;
        if (!ready.current) {
          const { lesson: remote } = await json<{ lesson: Lesson }>(url);
          if (generation.current !== version) return;
          setLesson(current => current && current.completedAt !== remote.completedAt ? { ...current, completedAt: remote.completedAt } : current);
          setConflict({ reason: "revision_conflict", remote, canResolve: !remote.completedAt });
          setError(conflictMessage.revision_conflict);
          return;
        }
        if (rejectedInput.current?.status === 422 && rejectedInput.current.input.answers &&
          sameAnswers(latest.current, rejectedInput.current.input.answers)) {
          setError("Hãy sửa bài trước khi nộp lại.");
          return;
        }
        const queued: PendingSubmission = {
          clientSubmissionId: crypto.randomUUID(), draftRevision: revision.current, stage: null, itemIds: null, answers: latest.current,
        };
        const key = editorWriteKey();
        const submissionKey = key + ":submission";
        const stored = readOfflineRecord(submissionKey);
        const storedInput = parseLocalSubmission(stored?.draft);
        const replacingRejected = stored && (stored.raw === rejectedIdentity.current?.raw ||
          storedInput && readTabRejection(submissionKey) === "saved:" + storedInput.clientSubmissionId);
        if (stored && !replacingRejected) {
          setError("Có lượt nộp khác đang giữ trên máy này. Mở lại bài để kiểm tra lượt đó.");
          return;
        }
        const record = writeOfflineRecord(submissionKey, JSON.stringify(queued), { raw: stored?.raw });
        submissionIdentity.current = record?.raw ? { key: submissionKey, raw: record.raw } : null;
        if (!submissionIdentity.current && readOfflineRecord(submissionKey)?.raw !== stored?.raw) {
          setError("Có lượt nộp khác đang giữ trên máy này. Mở lại bài để kiểm tra lượt đó.");
          return;
        }
        if (submissionIdentity.current) {
          rememberWork(key);
          retireRejected();
          const previous = draftIdentity.current;
          if (previous?.key === cacheKey && writeOfflineRecord(previous.key, undefined, previous)) draftIdentity.current = null;
        }
        // With storage unavailable the editor retains the immutable request in memory.
        pendingSubmission.current = queued;
        setPending(true);
      }
      const input = pendingSubmission.current;
      const previous = draftIdentity.current;
      const local = readIdentifiedDraft(previous);
      const identity = input.answers && local && sameAnswers(local.answers, input.answers) ? draftIdentity.current : null;
      const remote = await reconcile(input, identity);
      if (!remote || generation.current !== version) return;
      if (checkOnly) { setMayRetrySubmission(true); return; }
      let response: LessonState & { submission: Submitted };
      try {
        response = await json(url + "/submissions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        });
      } catch (e) {
        if (generation.current !== version) return;
        if (e instanceof RequestError && e.status === 409) {
          const code = assessmentConflictCode(e.code);
          submissionBlock.current = code && Object.hasOwn(conflictMessage, code) ? code : "legacy";
          updatePendingRecord(input, { blocked: submissionBlock.current, retryAt: retryAt.current });
          await reconcile(input, identity);
          if (pendingSubmission.current) setError(current => current || e.message);
          return;
        }
        if (e instanceof RequestError && [400, 413, 422].includes(e.status)) {
          // A definitive POST rejection unlocks editing even if local storage is full.
          rejectedInput.current = { input, status: e.status };
          const retained = local && previous && readOfflineRecord(previous.key)?.raw === previous.raw &&
            sameAnswers(local.answers, latest.current) || storeDraft(JSON.stringify({ revision: input.draftRevision, answers: latest.current }));
          if (submissionIdentity.current) {
            if (retained) {
              const identity = submissionIdentity.current;
              if (!writeOfflineRecord(identity.key, undefined, identity)) {
                rememberTabRejection(identity.key, input.clientSubmissionId, true);
              }
            } else {
              rememberTabRejection(submissionIdentity.current.key, input.clientSubmissionId);
              updatePendingRecord(input, { rejected: true });
              rejectedIdentity.current = submissionIdentity.current;
            }
            submissionIdentity.current = null;
          }
          releasePending();
          setError(e.message);
          return;
        }
        throw e;
      }
      if (generation.current === version) acknowledge(response, input, identity);
    } catch (e) {
      if (generation.current !== version) return;
      if (e instanceof RequestError && e.status === 429 && pendingSubmission.current) {
        retryAt.current = Date.now() + e.retryAfter * 1000;
        updatePendingRecord(pendingSubmission.current, { blocked: submissionBlock.current, retryAt: retryAt.current });
      }
      setError((e as Error).message + (pendingSubmission.current ? " Chưa xác nhận được lượt nộp." : ""));
    } finally {
      if (generation.current === version) {
        const resume = reconnectRequested.current && !!pendingSubmission.current;
        reconnectRequested.current = false;
        submissionInFlight.current = false;
        setBusy(false);
        if (resume) void submitRef.current(!!submissionBlock.current);
      }
    }
  }

  function resolveConflict(useLocal: boolean) {
    if (!conflict?.canResolve || busy || readonly || verifiedKey.current !== cacheKey) return;
    const { remote } = conflict;
    if (useLocal) {
      const previous = draftIdentity.current;
      if (!storeDraft(JSON.stringify({ revision: remote.draftRevision, answers: latest.current }))) {
        setError("Chưa lưu được lựa chọn trên máy này. Bài đang giữ vẫn còn.");
        return;
      }
      if (previous && previous.key !== draftIdentity.current?.key) {
        const copied = readIdentifiedDraft(previous);
        if (copied && sameAnswers(copied.answers, latest.current)) {
          writeOfflineRecord(previous.key, undefined, previous);
        }
      }
    } else {
      clearDraft(draftIdentity.current);
      latest.current = remote.draft;
      setAnswers(remote.draft);
      setState("Đã lưu");
    }
    revision.current = remote.draftRevision;
    saved.current = JSON.stringify(remote.draft);
    setSavedAnswers(remote.draft);
    ready.current = true;
    releasePending();
    retireRejected();
    setConflict(null);
    setError("");
  }

  const submitRef = useRef(submit);
  useEffect(() => { submitRef.current = submit; });
  useEffect(() => {
    if (!verification && resumeAfterVerification.current) {
      resumeAfterVerification.current = false;
      if (pendingSubmission.current) void submitRef.current(!!submissionBlock.current);
    }
    const reconnect = () => {
      if (verification || !pendingSubmission.current) return;
      if (submissionInFlight.current) reconnectRequested.current = true;
      else void submitRef.current(!!submissionBlock.current);
    };
    window.addEventListener("online", reconnect);
    return () => window.removeEventListener("online", reconnect);
  }, [verification]);
  useEffect(() => {
    if (!lesson || verification) return;
    let live = true;
    let reading = false;
    const refresh = async (onReturn = false) => {
      if (reading || document.hidden || busy || verifiedKey.current !== cacheKey) return;
      const version = generation.current;
      const epoch = completionEpoch.current;
      const current = () => live && completionEpoch.current === epoch && generation.current === version &&
        !document.hidden && !completionInFlight.current && !submissionInFlight.current;
      reading = true;
      try {
        // A focus check already reads the same lesson. Never reuse that read
        // across an intervening save or a different draft revision.
        let checked = onReturn ? accessCheck.current : null;
        while (current()) {
          if (saveInFlight.current) {
            checked = null;
            await saveInFlight.current;
            continue;
          }
          const draftRevision = revision.current;
          const remote = await (checked ?? readCompletion());
          checked = null;
          if (!current()) return;
          // A save may have started while this read was in flight. Re-read after it settles.
          if (saveInFlight.current || revision.current !== draftRevision) continue;
          const grant = (value: Lesson) => value.items.find(item => item.audio)?.audio;
          if (remote.completedAt === lesson.completedAt && grant(remote)?.expiresAt === grant(lesson)?.expiresAt &&
              grant(remote)?.unavailable === grant(lesson)?.unavailable) return;
          const previouslyUncertain = completionUncertain.current;
          completionUncertain.current = false;
          if (previouslyUncertain) setError("");
          acceptCompletion(remote, lesson, previouslyUncertain);
          return;
        }
      } catch { /* Keep the last confirmed state. The action rechecks before writing. */ }
      finally { reading = false; }
    };
    const sync = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; learnerId: string }>).detail;
      if (detail?.id === id && detail.learnerId === (learner ?? ownerId)) void refresh();
    };
    const visible = () => void refresh(true);
    window.addEventListener(lessonCompletionEvent, sync);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      live = false;
      window.removeEventListener(lessonCompletionEvent, sync);
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [acceptCompletion, busy, cacheKey, id, learner, lesson, ownerId, readCompletion, verification]);

  async function complete(confirmed = false) {
    if (!lesson || busy || readonly || verification || completionInFlight.current ||
      verifiedKey.current !== cacheKey || (pending && !lesson.completedAt)) return;
    const version = generation.current;
    const desired = !lesson.completedAt;
    if (desired && unanswered > 0 && !confirmed && !completionUncertain.current) {
      setConfirmFinish(true);
      return;
    }
    setConfirmFinish(false);
    setBusy(true);
    setError("");
    setCompletionNotice("");
    completionInFlight.current = true;
    completionEpoch.current++;
    let writing = false;
    try {
      if (saveInFlight.current) await saveInFlight.current;
      if (generation.current !== version) return;
      let fresh = await readCompletion();
      if (generation.current !== version) return;
      const previouslyUncertain = completionUncertain.current;
      completionUncertain.current = false;
      const remoteDraftChanged = acceptCompletion(fresh, lesson, previouslyUncertain && !!fresh.completedAt === desired);
      if (previouslyUncertain) {
        if (fresh.completedAt === lesson.completedAt) setCompletionNotice("Đã kiểm tra trạng thái bài. Bạn có thể thử lại.");
        return;
      }
      if (fresh.completedAt !== lesson.completedAt) return !!fresh.completedAt;
      if (desired && remoteDraftChanged) {
        if (ready.current) setCompletionNotice("Bản đã lưu vừa thay đổi. Hãy xem lại trước khi đánh dấu xong.");
        return;
      }
      if (desired && !sameAnswers(latest.current, fresh.draft)) {
        if (!(await save()) || generation.current !== version) return;
        fresh = await readCompletion();
        if (generation.current !== version) return;
        const draftChangedAfterSave = acceptCompletion(fresh, lesson);
        if (fresh.completedAt !== lesson.completedAt || draftChangedAfterSave) return;
      }
      writing = true;
      const result = await json<{ updated: string; completedAt: string | null }>(url + "/completion", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ completed: desired, expectedUpdated: fresh.updated }),
      });
      if (generation.current !== version) return;
      if (typeof result.updated !== "string" || (result.completedAt !== null && typeof result.completedAt !== "string")) {
        throw Error("Chưa xác nhận được trạng thái bài.");
      }
      // Completion starts review and reopening removes that grant. The pre-write
      // reader snapshot must never supply a player for the new state.
      const current = fresh.items.some(item => item.audio)
        ? await readCompletion()
        : { ...fresh, updated: result.updated, completedAt: result.completedAt };
      if (generation.current !== version) return;
      acceptCompletion(current, lesson, !!current.completedAt === desired);
      return !!current.completedAt;
    } catch (e) {
      if (generation.current !== version) return;
      if (writing) {
        completionUncertain.current = true;
        try {
          const remote = await readCompletion();
          if (generation.current !== version) return;
          completionUncertain.current = false;
          acceptCompletion(remote, lesson, !!remote.completedAt === desired);
          if (remote.completedAt !== lesson.completedAt) return !!remote.completedAt;
        } catch {
          if (generation.current !== version) return;
          setError("Chưa xác nhận được trạng thái bài. Bấm lại để kiểm tra.");
          return;
        }
      }
      setError((e as Error).message);
    } finally {
      if (generation.current === version) {
        completionInFlight.current = false;
        setBusy(false);
      }
    }
  }
  const [justCompleted, setJustCompleted] = useState(false);
  const [confirmFinish, setConfirmFinish] = useState(false);
  /** The learner turned a page: hide the hint now and remember it in the profile. */
  const pageEdgeHintSeen = useCallback(() => {
    if (readonly || verifiedKey.current !== cacheKey) return;
    setPageEdgeHint(false);
    void fetch("/api/learners/me/hints", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hint: "pageEdge" }),
    }).then(response => response.body?.cancel(), () => {});
  }, [cacheKey, readonly]);
  const unanswered = lesson?.items.filter(i => !i.revealed.solutionSeen && !history.some(s => s.attempts.some(a => a.item_id === i.id))).length ?? 0;

  return {
    lesson, pageEdgeHint, pageEdgeHintSeen, answers, savedAnswers, history, readonly, busy, pending, mayRetrySubmission, offline, error, feedbackError, state, verification, hadPrefetch, checking,
    waitingForGrade, unanswered, confirmFinish, completionNotice, revealing,
    justCompleted, setJustCompleted, setConfirmFinish, change, reveal, submit, complete, refreshFeedback,
    conflict, resolveConflict, retryReader, workChoices, chooseWork,
  };
}
