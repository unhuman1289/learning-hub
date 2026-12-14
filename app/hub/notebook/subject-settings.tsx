"use client";

import type { ShelfApi, ShelfSubject } from "../use-shelf";
import { DeleteNotebook, NotebookSettings, SubjectFacts, SubjectForm } from "./settings";

export function SubjectSettings({ subject, shelf, viewer, canEdit, canDelete, canManage, onSaved, onRefresh, onClose, onDeleted }: {
  subject: ShelfSubject; shelf: ShelfApi; viewer: string; canEdit: boolean;
  canDelete: boolean; canManage: boolean; onSaved: (subject: ShelfSubject) => void; onRefresh: () => Promise<void>; onClose: () => void; onDeleted: () => void;
}) {
  return <NotebookSettings title={subject.title} onClose={onClose}>
    {canEdit && subject.status !== "archived"
      ? <SubjectForm subject={subject} shelf={shelf} viewer={viewer} canManage={canManage} onSaved={onSaved} onRefresh={onRefresh} /> : <SubjectFacts subject={subject} />}
    {canDelete && subject.status !== "archived" && <DeleteNotebook subject={subject} shelf={shelf} onDeleted={onDeleted} />}
  </NotebookSettings>;
}
