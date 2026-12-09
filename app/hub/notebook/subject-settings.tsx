"use client";

import type { ShelfApi, ShelfSubject } from "../use-shelf";
import { DeleteNotebook, NotebookSettings, SubjectFacts, SubjectForm } from "./settings";

export function SubjectSettings({ subject, shelf, canEdit, canDelete, canManage, onSaved, onClose, onDeleted }: {
  subject: ShelfSubject; shelf: ShelfApi; canEdit: boolean;
  canDelete: boolean; canManage: boolean; onSaved: (subject: ShelfSubject) => void; onClose: () => void; onDeleted: () => void;
}) {
  return <NotebookSettings title={subject.title} onClose={onClose}>
    {canEdit && subject.status !== "archived"
      ? <SubjectForm subject={subject} shelf={shelf} canManage={canManage} onSaved={onSaved} /> : <SubjectFacts subject={subject} />}
    {canDelete && subject.status !== "archived" && <DeleteNotebook subject={subject} shelf={shelf} onDeleted={onDeleted} />}
  </NotebookSettings>;
}
