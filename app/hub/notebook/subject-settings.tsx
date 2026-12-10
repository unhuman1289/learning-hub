"use client";

import { useState } from "react";
import type { ListeningCompetencyState } from "../../../lib/subjects/listening-competency";
import { apiJson } from "../api";
import { paperAction } from "../paper-bits";
import type { ShelfApi, ShelfSubject } from "../use-shelf";
import { DeleteNotebook, NotebookSettings, SubjectFacts, SubjectForm } from "./settings";

export function SubjectSettings({ subject, shelf, canEdit, canDelete, canManage, listeningCompetency, onSaved, onRefresh, onClose, onDeleted }: {
  subject: ShelfSubject; shelf: ShelfApi; canEdit: boolean;
  listeningCompetency?: ListeningCompetencyState;
  canDelete: boolean; canManage: boolean; onSaved: (subject: ShelfSubject) => void; onRefresh: () => Promise<void>; onClose: () => void; onDeleted: () => void;
}) {
  return <NotebookSettings title={subject.title} onClose={onClose}>
    {canEdit && subject.status !== "archived"
      ? <SubjectForm subject={subject} shelf={shelf} canManage={canManage} onSaved={onSaved} onRefresh={onRefresh} /> : <SubjectFacts subject={subject} />}
    {listeningCompetency && !shelf.learner && <ListeningCompetency subject={subject} state={listeningCompetency} onRefresh={onRefresh} />}
    {canDelete && subject.status !== "archived" && <DeleteNotebook subject={subject} shelf={shelf} onDeleted={onDeleted} />}
  </NotebookSettings>;
}

function ListeningCompetency({ subject, state, onRefresh }: {
  subject: ShelfSubject; state: NonNullable<ListeningCompetencyState>; onRefresh: () => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  async function add() {
    setSaving(true);
    setError("");
    try {
      await apiJson(`/api/subjects/${subject.id}/listening-competency`, {
        method: "POST", json: { revision: subject.revision },
      });
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Chưa lưu được kỹ năng Nghe hiểu.");
    } finally {
      await onRefresh();
      setSaving(false);
    }
  }

  return <section className="mt-4 border-t border-line pt-3">
    {saved || state === "added" ? <p role="status">Đã thêm kỹ năng Nghe hiểu.</p>
      : state === "conflict" ? <p>Sổ đã có một kỹ năng khác dùng cho mục tiêu Nghe hiểu.</p>
      : state === "full" ? <p>Sổ đã đạt giới hạn 120 kỹ năng.</p>
      : state === "busy" ? <p>Sổ đang chuẩn bị bài mới. Thêm kỹ năng sau khi bài sẵn sàng.</p>
      : <button type="button" className={paperAction} disabled={saving} onClick={() => void add()}>
        {saving ? "Đang thêm…" : "Thêm kỹ năng Nghe hiểu"}
      </button>}
    {error && <p role="alert" className="text-accent-paper">{error}</p>}
  </section>;
}
