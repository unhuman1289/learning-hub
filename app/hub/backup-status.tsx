"use client";

import { useEffect, useId, useState } from "react";
import { isNightlyStatus, lastDueBackupDay, type NightlyStatus } from "../../lib/backup-status";
import { PaperDialog } from "./paper-dialog";
import { SketchIcon } from "./sketch-icons";

type Snapshot = { status: NightlyStatus; due: string };
const unavailable = "Chưa kiểm tra được lịch sao lưu. Hãy thử lại sau.";

async function readStatus(signal: AbortSignal): Promise<Snapshot | string> {
  const response = await fetch("/api/admin/backup-status", {
    cache: "no-store", mode: "same-origin", redirect: "error", signal,
  });
  if (!response.ok || response.headers.has("content-disposition") ||
      response.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    await response.body?.cancel();
    if (response.status === 401) return "Hãy chọn hồ sơ và bật chế độ quản lý.";
    if (response.status === 403) return "Bạn cần quyền quản lý để xem tình trạng sao lưu.";
    return unavailable;
  }
  const status: unknown = await response.json();
  if (!isNightlyStatus(status)) return unavailable;
  const serverTime = Date.parse(response.headers.get("date") ?? "");
  return { status, due: lastDueBackupDay(new Date(Number.isFinite(serverTime) ? serverTime : Date.now())) };
}

function showDay(value: string) {
  return <time dateTime={value} className="font-semibold tabular-nums">{value.split("-").reverse().join("/")}</time>;
}

function NightlySummary({ status, due }: Snapshot) {
  const { lastRecordedDay, lastIncompleteDay, unresolved } = status;
  const recorded = lastRecordedDay === due && !unresolved;
  return (
    <>
      <p role="status" className="flex items-start gap-2 font-semibold text-accent-paper">
        <SketchIcon name={recorded ? "check" : "notice"} className="mt-1 shrink-0" size={20} />
        {unresolved ? "Còn lượt sao lưu chưa hoàn tất" : recorded ? "Đã ghi nhận bản sao theo lịch" : "Chưa xác nhận được bản sao theo lịch"}
      </p>
      <dl className="grid text-sm leading-7">
        <div className="flex flex-wrap justify-between gap-x-3"><dt>Ngày cần kiểm tra</dt><dd>{showDay(due)}</dd></div>
        <div className="flex flex-wrap justify-between gap-x-3"><dt>Ghi nhận gần nhất</dt><dd>{lastRecordedDay ? showDay(lastRecordedDay) : "Chưa ghi nhận"}</dd></div>
        <div className="flex flex-wrap justify-between gap-x-3"><dt>Lần gặp sự cố gần nhất</dt><dd>{lastIncompleteDay ? showDay(lastIncompleteDay) : "Chưa ghi nhận"}</dd></div>
      </dl>
    </>
  );
}

export function BackupStatusDialog({ onClose }: { onClose: () => void }) {
  const labelId = useId();
  const [snapshot, setSnapshot] = useState<Snapshot | string | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void readStatus(controller.signal).catch(() => unavailable).then(result => {
      if (!controller.signal.aborted) setSnapshot(result);
    });
    return () => controller.abort();
  }, [version]);

  return (
    <PaperDialog title="Tình trạng sao lưu" labelId={labelId} onClose={onClose}>
      <div className="relative -top-0.5 grid gap-3.5 leading-7 text-ink-paper [@media(max-height:440px)]:gap-1">
        <p className="text-sm leading-7 text-muted-paper">Hằng ngày lúc 03:00 theo giờ Berlin</p>
        {snapshot === null ? <p role="status">Đang kiểm tra…</p>
          : typeof snapshot === "string" ? <p role="alert" className="text-accent-paper">{snapshot}</p>
          : <NightlySummary {...snapshot} />}
        <p className="text-sm leading-7 text-muted-paper">Chỉ xem lịch sao lưu. Cần kiểm tra riêng khả năng phục hồi.</p>
        <button type="button" className="notebook-button min-h-11 justify-self-start" disabled={snapshot === null}
          onClick={() => { setSnapshot(null); setVersion(v => v + 1); }}>
          <SketchIcon name="refresh" size={18} /> Kiểm tra lại
        </button>
      </div>
    </PaperDialog>
  );
}
