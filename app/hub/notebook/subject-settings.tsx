"use client";

import { useState } from "react";
import { apiJson } from "../api";
import type { BookLessons } from "./use-book";
import type { ShelfApi, ShelfSubject } from "../use-shelf";
import { LearnProfile, VerifyLearnProfile } from "./learn-profile";
import { PaperSummary } from "../paper-bits";
import { NotebookProfileEditor } from "./profile-editor";
import { DeleteNotebook, NotebookSettings } from "./settings";

export function NotebookProfileSettings({subject,shelf,viewer,showWeekly,saveProfile,refreshProfile,onClose,canDelete,onDeleted}: {
  subject:ShelfSubject; shelf:ShelfApi; viewer:string; showWeekly:boolean;
  refreshProfile:()=>Promise<ShelfSubject|undefined>;
  saveProfile?:(revision:number,goal:string)=>Promise<ShelfSubject>;
  onClose:()=>void; canDelete:boolean; onDeleted:()=>void;
}) {
  return <NotebookSettings title={subject.title} heading="Hồ sơ học" closeLabel="Đóng Hồ sơ học" onClose={onClose}>
    <NotebookProfileEditor subject={subject} viewer={viewer} learner={shelf.learner} showWeekly={showWeekly} saveProfile={saveProfile} refreshProfile={refreshProfile} />
    {canDelete && <DeleteNotebook subject={subject} shelf={shelf} onDeleted={onDeleted} />}
  </NotebookSettings>;
}

export function NotebookLearningPermissions({subject,viewer,transferReview,onRefresh}: {
  subject:ShelfSubject; viewer:string; transferReview?:BookLessons["transferReview"]; onRefresh:()=>Promise<void>;
}) {
  const [open,setOpen]=useState(false);
  if (subject.status === "archived" || (!transferReview && !subject.learnProfile)) return null;
  return <details className="mt-4" onToggle={event=>setOpen(event.currentTarget.open)}>
    <PaperSummary>Quyền dùng kết quả học</PaperSummary>
    {open && <div className="grid gap-3">
    {subject.learnProfile === "verify" ? <VerifyLearnProfile key={subject.id + ":" + viewer}
      id={subject.id} viewer={viewer} dirty={false} onRefresh={onRefresh} /> : subject.learnProfile === true
      ? <LearnProfile key={subject.id + ":" + viewer} id={subject.id} revision={subject.revision} viewer={viewer}
        dirty={false} onRefresh={onRefresh} /> : null}
    {transferReview && ("personalSignInRequired" in transferReview
      ? <p className="border-t border-rule pt-4 text-sm text-muted-paper">
          Để bật hoặc tắt ôn tự làm, hãy dùng phiên cá nhân đã xác minh trong Hồ sơ → Cài đặt cá nhân → Bài Nói,
          rồi mở lại Giáo án. Bạn chỉ cần xác minh, không cần bật Bài Nói.
        </p>
      : <TransferReview key={transferReview.revision} subjectId={subject.id} ownerId={viewer} initial={transferReview} />)}
    </div>}
  </details>;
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
