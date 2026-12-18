"use client";

import { useEffect, useRef, useState } from "react";
import {
  DECLARATION_BOUNDARY, DECLARATION_PATH, DECLARATION_RETENTION, DECLARATION_STATEMENT,
  DECLARATION_SUBJECT_HEADER, DECLARATION_WITHDRAWAL, declarationSubject,
  type DeclarationAction, type DeclarationStatus,
} from "../../lib/speaking/self-declaration-protocol";

function failure(value: unknown, fallback: string) {
  return typeof value === "object" && value !== null && "error" in value && typeof value.error === "string"
    ? value.error : fallback;
}
function isStatus(value: unknown): value is DeclarationStatus {
  if (!value || typeof value !== "object") return false;
  if ("reselect" in value && value.reselect === true) return Object.keys(value).length === 1;
  const status = value as Partial<Extract<DeclarationStatus, { reselect: false }>>;
  return status.reselect === false && typeof status.recorded === "boolean" && typeof status.blocked === "boolean"
    && (status.declare === null || typeof status.declare === "string")
    && (status.withdraw === null || typeof status.withdraw === "string");
}

export function SpeakingDeclarationSettings({ ownProfile, ownName }: { ownProfile: string; ownName: string }) {
  const [status, setStatus] = useState<DeclarationStatus | null>(null);
  const current = status?.reselect === false ? status : null;
  const [confirmed, setConfirmed] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    const abort = new AbortController();
    async function read() {
      try {
        const response = await fetch(DECLARATION_PATH, {
          cache: "no-store", signal: abort.signal,
          headers: { [DECLARATION_SUBJECT_HEADER]: await declarationSubject(ownProfile) },
        });
        const value = await response.json();
        if (!response.ok || !isStatus(value)) throw new Error(failure(value, "Chưa tải được lời xác nhận."));
        if (!abort.signal.aborted) setStatus(value);
      } catch (e) {
        if (!abort.signal.aborted) setError(e instanceof Error ? e.message : "Chưa tải được lời xác nhận.");
      }
    }
    void read();
    return () => abort.abort();
  }, [ownProfile]);

  async function save(action: DeclarationAction) {
    const token = current?.[action];
    if (!token || inFlight.current || (action === "declare" && !confirmed)) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch(DECLARATION_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json", [DECLARATION_SUBJECT_HEADER]: await declarationSubject(ownProfile) },
        body: JSON.stringify({ action, token }),
      });
      const result = await response.json();
      if (!response.ok || !result || typeof result !== "object" || !("saved" in result) || result.saved !== true)
        throw new Error(failure(result, "Chưa lưu được lời xác nhận."));
      setStatus("status" in result && isStatus(result.status) ? result.status : null);
      setMessage(action === "withdraw" ? "Đã rút lời xác nhận." : "Đã lưu lời xác nhận. Bài Nói vẫn tắt.");
    } catch (e) {
      // A stale or uncertain POST is never retried or refreshed automatically.
      setStatus(null);
      setError(e instanceof Error ? e.message : "Chưa xác nhận được kết quả. Hãy đóng rồi mở lại Cài đặt để kiểm tra.");
    } finally {
      setConfirmed(false);
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <section aria-label="Lời xác nhận cho Bài Nói" className="mt-5 grid gap-2 border-t border-line pt-4 text-ink">
    <h3 className="font-semibold">Lời xác nhận cho Bài Nói</h3>
    <p className="text-sm">{DECLARATION_BOUNDARY}</p>
    {!status && !error && !message && <p role="status" className="text-sm text-muted">Đang kiểm tra lời xác nhận…</p>}
    {error && <p role="alert" className="text-sm text-accent">{error}</p>}
    {message && <p role="status" className="text-sm">{message}</p>}
    {current && <p className="text-sm text-muted">Hồ sơ đang xác nhận: {ownName}</p>}
    {current?.recorded && <p className="text-sm">Đang có lời xác nhận đã lưu.</p>}
    {current?.blocked && <p className="text-sm">Hồ sơ này không thể lưu lời xác nhận mới.</p>}
    {status?.reselect && <p className="text-sm">Nếu phiên biểu mẫu 30 phút đã hết hoặc chưa được tạo, bấm ảnh hồ sơ rồi chọn “Chọn người học” để chọn lại hồ sơ. Không cần đăng nhập lại.</p>}
    {current?.declare && <>
      <p className="text-sm">{DECLARATION_RETENTION}</p>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1 shrink-0" checked={confirmed} disabled={busy}
          onChange={event => setConfirmed(event.target.checked)} />
        <span>{DECLARATION_STATEMENT}</span>
      </label>
      <div><button type="button" className="notebook-button notebook-primary" disabled={busy || !confirmed}
        onClick={() => void save("declare")}>Lưu lời xác nhận</button></div>
    </>}
    {(current?.declare || current?.withdraw) && <p className="text-sm text-muted">{DECLARATION_WITHDRAWAL}</p>}
    {current?.withdraw && <div><button type="button" className="notebook-button" disabled={busy}
      onClick={() => void save("withdraw")}>Rút lời xác nhận</button></div>}
  </section>;
}
