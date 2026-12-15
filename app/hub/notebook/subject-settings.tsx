"use client";

import { useState } from "react";
import { apiJson } from "../api";
import type { BookLessons } from "./use-book";
import type { ShelfApi, ShelfSubject } from "../use-shelf";
import { DeleteNotebook, NotebookSettings, SubjectFacts, SubjectForm } from "./settings";

export function SubjectSettings({ subject, shelf, viewer, canEdit, canDelete, canManage, onSaved, onRefresh, onClose, onDeleted, transferReview, ownerId }: {
  subject: ShelfSubject; shelf: ShelfApi; viewer: string; canEdit: boolean;
  transferReview?: BookLessons["transferReview"]; ownerId: string;
  canDelete: boolean; canManage: boolean; onSaved: (subject: ShelfSubject) => void; onRefresh: () => Promise<void>; onClose: () => void; onDeleted: () => void;
}) {
  return <NotebookSettings title={subject.title} onClose={onClose}>
    {canEdit && subject.status !== "archived"
      ? <SubjectForm subject={subject} shelf={shelf} viewer={viewer} canManage={canManage} onSaved={onSaved} onRefresh={onRefresh} /> : <SubjectFacts subject={subject} />}
    {transferReview && ("personalSignInRequired" in transferReview
      ? <p className="border-t border-rule pt-4 text-sm text-muted-paper">
          Để bật hoặc tắt ôn tự làm, hãy dùng phiên cá nhân đã xác minh trong Hồ sơ → Cài đặt cá nhân → Bài Nói,
          rồi mở lại Cài đặt sổ. Bạn chỉ cần xác minh, không cần bật Bài Nói.
        </p>
      : <TransferReview key={transferReview.revision} subjectId={subject.id} ownerId={ownerId} initial={transferReview} />)}
    {canDelete && subject.status !== "archived" && <DeleteNotebook subject={subject} shelf={shelf} onDeleted={onDeleted} />}
  </NotebookSettings>;
}

function TransferReview({subjectId,ownerId,initial}: {subjectId:string; ownerId:string; initial: Extract<BookLessons["transferReview"], { enabled: boolean }>}) {
  const [saved,setSaved] = useState(initial);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  async function change(enabled: boolean) {
    setBusy(true);
    setError("");
    try {
      setSaved(await apiJson<typeof saved>("/api/subjects/" + subjectId + "/transfer-review", {
        method:"PATCH", headers:{"X-LH-Profile":ownerId}, json:{enabled,revision:saved.revision},
      }));
    } catch {
      setError("Chưa xác nhận được cài đặt. Mở lại sổ trước khi thử lại.");
    } finally {
      setBusy(false);
    }
  }
  return <section className="space-y-2 border-t border-rule pt-4">
    <label className="flex min-h-11 items-center gap-3">
      <input type="checkbox" checked={saved.enabled} disabled={busy} onChange={event => void change(event.target.checked)} />
      Thử câu ôn tự làm trong sổ này
    </label>
    <p className="text-sm text-muted-paper">Khi có bài phù hợp, sổ có thể thêm một câu ôn tự làm. Câu này tạm ẩn trợ giúp và lời giải.
      Kết quả tự làm có thể được dùng để theo dõi mức ghi nhớ của kỹ năng. Bạn có thể tắt cho các bài sau.</p>
    {busy && <p role="status">Đang lưu…</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
