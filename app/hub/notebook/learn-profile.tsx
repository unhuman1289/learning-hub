"use client";

import { useEffect, useRef, useState } from "react";
import type { LearnProfileResult, LearnProfileState } from "../../../lib/subjects/learn-profile";
import { apiJson } from "../api";
import { pencilLink } from "../paper-bits";

const messages: Record<LearnProfileResult["status"], string> = {
  updated: "Đã lưu cách luyện cho bước chưa giao tiếp theo.",
  current: "Cách luyện đã lưu vẫn phù hợp với kết quả hiện có.",
  disabled: "Rà soát đã tắt.",
  insufficient_evidence: "Cần có bài làm lần đầu không dùng trợ giúp và đã được chấm để đề xuất cách luyện.",
  no_future_step: "Chưa có bước chưa giao để rà soát.",
  weekly_limit: "Sổ đã được cập nhật theo lịch trong tuần này.",
};

export function LearnProfile({ id, revision, viewer, dirty, onRefresh }: {
  id: string; revision: number; viewer: string; dirty: boolean; onRefresh: () => Promise<void>;
}) {
  const [profile, setProfile] = useState<LearnProfileState>();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [readError, setReadError] = useState(false);
  const [reload, setReload] = useState(0);
  const mutation = useRef<AbortController | null>(null);
  const path = `/api/subjects/${id}/learn-profile`;

  useEffect(() => {
    const read = new AbortController();
    void apiJson<LearnProfileState>(path, { signal: read.signal, headers: { "X-LH-Profile": viewer } })
      .then(value => {
        if (read.signal.aborted) return;
        setReadError(false);
        if (value.revision > revision) void onRefresh();
        setProfile(current => current && current.revision > value.revision ? current : value);
      })
      .catch(() => { if (!read.signal.aborted) setReadError(true); });
    return () => read.abort();
  }, [path, viewer, revision, onRefresh, reload]);
  useEffect(() => () => mutation.current?.abort(), []);

  async function submit(method: "POST" | "PATCH", preferences?: { optedIn: boolean; weekly: boolean; authorAllowed?: boolean }) {
    if (dirty || mutation.current || profile?.revision !== revision) return;
    const write = new AbortController();
    mutation.current = write;
    setPending(true);
    setNotice("");
    try {
      const result = await apiJson<LearnProfileState | LearnProfileResult>(path, {
        method, json: { revision, epoch: profile.epoch, formKey: profile.formKey, ...preferences },
        signal: write.signal, headers: { "X-LH-Profile": viewer },
      });
      if (write.signal.aborted) return;
      setProfile(current => current && current.revision > result.revision ? current : result);
      setNotice("status" in result ? messages[result.status] : "Đã lưu thiết lập rà soát.");
      if (result.revision !== revision) await onRefresh();
    } catch (error) {
      if (write.signal.aborted) return;
      setNotice((error as Error).message);
      // A stale or interrupted save may already have reached the server.
      setProfile(undefined);
      setReload(value => value + 1);
      void onRefresh();
    } finally {
      mutation.current = null;
      if (!write.signal.aborted) setPending(false);
    }
  }

  const current = profile?.revision === revision ? profile : undefined;
  if (!current) return <div className="grid gap-1">
    <p role="status" className="text-sm text-muted">{notice || (readError ? "Chưa tải được Hồ sơ học." : "Đang tải Hồ sơ học…")}</p>
    {readError && <button type="button" className={pencilLink} onClick={() => setReload(value => value + 1)}>Tải lại Hồ sơ học</button>}
  </div>;

  const { assessment, stepTitle, guidance, optedIn, weekly, weeklyAvailable, authorAvailable, authorAllowed } = current;
  return <div className="grid min-w-0 gap-3 text-sm leading-6">
    {current.choosing && <p>Chỉ chọn được một sổ trong đợt thử này. Đánh dấu bên dưới để chọn sổ đang mở và cho phép rà soát. Bạn có thể tắt rà soát sau đó, nhưng không thể đổi sổ trong đợt này.</p>}
    {!optedIn && !authorAvailable && !weeklyAvailable ? <p>
      Bật rà soát để xem kết quả tự làm trong sổ này. Chọn “Cập nhật giáo án ngay” để lưu gợi ý cho bước tiếp theo.
      Bài đã giao và điểm số vẫn giữ nguyên.
    </p> : <>
    <div>
      <h4 className="font-semibold">Kết quả tự làm</h4>
      <p className="text-muted">{assessment.scoredAttempts
        ? `${assessment.scoredAttempts} lượt tự làm lần đầu đã chấm · Trung bình ${assessment.meanPercent}%`
        : "Chưa đủ kết quả tự làm để đề xuất cách luyện."}</p>
    </div>
    <div>
      <h4 className="font-semibold">Bước chưa giao tiếp theo</h4>
      <p className="break-words">{stepTitle ?? "Chưa có bước để rà soát."}</p>
      {guidance && <p className="mt-1">{guidance.practice}</p>}
    </div>
    </>}
    <fieldset className="grid gap-1" disabled={dirty || pending}>
      <legend className="font-semibold">Rà soát cách luyện</legend>
      <label className="flex min-h-11 items-center gap-2">
        <input type="checkbox" checked={optedIn} onChange={event => void submit("PATCH", {
          optedIn: event.target.checked, weekly: false,
        })} />
        Cho phép rà soát cách luyện
      </label>
      {authorAvailable && <label className="flex min-h-11 items-center gap-2">
        <input type="checkbox" checked={authorAllowed} disabled={!optedIn}
          onChange={event => void submit("PATCH", { optedIn, weekly, authorAllowed: event.target.checked })} />
        Cho phép gửi đề xuất cách luyện, tên sổ, mục tiêu và nội dung bước học cho OpenAI khi soạn bài Học mới tiếp theo
      </label>}
      {weeklyAvailable && <label className="flex min-h-11 items-center gap-2">
        <input type="checkbox" checked={weekly} disabled={!optedIn}
          onChange={event => void submit("PATCH", { optedIn, weekly: event.target.checked })} />
        Rà soát mỗi Chủ nhật
      </label>}
      <button type="button" className={pencilLink + " min-h-11 justify-self-start text-left disabled:opacity-50"}
        disabled={!optedIn} onClick={() => void submit("POST")}>Cập nhật giáo án ngay</button>
    </fieldset>
    <p role="status" className="text-muted">{pending ? "Đang xác nhận…" : dirty ? "Lưu thay đổi của sổ trước khi rà soát." : notice}</p>
  </div>;
}
