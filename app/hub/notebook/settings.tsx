"use client";

import { detectNotebookOnly } from '../../../lib/subjects/source-scope';
import { SourceScopeField } from '../source-scope-field';
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { RuledPage } from "../../../components/notebook/paper";
import { SketchIcon } from "../sketch-icons";
import { fieldClass, labelClass } from "../paper-dialog";
import { paperAction, PaperSummary } from "../paper-bits";
import type { ShelfApi, ShelfSubject } from "../use-shelf";
import { itemPolicy, type ItemKind } from "../../../lib/subjects/item-kinds";
import { frameworks } from "../../../lib/roadmap/frameworks";
import { PaperConfirm } from "../paper-confirm";

import { LearnProfile, VerifyLearnProfile } from "./learn-profile";

export function NotebookSettings({ title, heading = "Cài đặt sổ", closeLabel = "Đóng cài đặt", onClose, children }: {
  title: string; heading?: string; closeLabel?: string; onClose: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  useEffect(() => {
    const panel = dialog.current;
    panel?.showModal();
    return () => { panel?.close(); };
  }, []);
  return <dialog ref={dialog} aria-labelledby={headingId} className="notebook-settings"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <RuledPage>
      <button type="button" autoFocus onClick={onClose} aria-label={closeLabel}
        className="absolute right-3 top-3 grid size-11 place-items-center rounded-sm text-accent-paper hover:bg-paper-2">
        <SketchIcon name="close" size={20} />
      </button>
      <h2 id={headingId} className="pr-9 font-print text-3xl">{heading}</h2>
      <p className="font-hand text-lg text-muted-paper">{title}</p>
      {children}
    </RuledPage>
  </dialog>;
}

export function SubjectFacts({ subject }: { subject: ShelfSubject }) {
  const rows: [string, string][] = [["Mục tiêu", subject.goal], ["Trình độ", subject.level], ["Chương trình", subject.curriculum]];
  return (
    <section aria-label="Thông tin sổ" className="mt-4">
      <h3 className="font-semibold">Thông tin sổ</h3>
      <p className="text-sm text-muted">Chỉ xem. Sổ này không chỉnh sửa được từ đây.</p>
      <dl className="mt-4 grid gap-1">
        {rows.map(([label, value]) => (
          <div key={label} className="grid gap-x-4 sm:grid-cols-[9rem_1fr]">
            <dt className="text-sm font-semibold leading-7 text-muted">{label}</dt>
            <dd className="whitespace-pre-wrap leading-7">{value || "—"}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

const itemLabels: Record<ItemKind, string> = {
  choice: "Trắc nghiệm", short: "Trả lời ngắn", long: "Viết tự luận", cloze: "Điền vào chỗ trống",
  order: "Sắp xếp", code: "Viết mã", table: "Điền bảng", label: "Gắn nhãn", match: "Nối cặp",
};

type Draft = Partial<Pick<ShelfSubject, "goal" | "level" | "curriculum" | "instructions" | "sourceScope">>;
const draftFields = ["goal", "level", "curriculum", "instructions", "sourceScope"] as const;

export function SubjectForm({ subject, shelf, viewer, canManage = false, onSaved, onRefresh }: {
  subject: ShelfSubject; shelf: ShelfApi; viewer: string; canManage?: boolean; onSaved: (subject: ShelfSubject) => void; onRefresh: () => Promise<void>;
}) {
  const [draft, setDraft] = useState<Draft>({});
  const [editedFramework, setEditedFramework] = useState<{ key: ShelfSubject["framework"]["key"]; custom: string } | null>(null);
  const framework = editedFramework?.key ?? subject.framework.key;
  const custom = editedFramework?.custom ?? subject.framework.custom ?? "";
  const frameworkChanged = framework !== subject.framework.key || (framework === "custom" && custom.trim() !== subject.framework.custom);
  const [editedKinds, setEditedKinds] = useState<ItemKind[] | null>(null);
  const policy = itemPolicy(framework);
  const kinds = editedKinds ?? subject.limits.itemKinds ?? policy.kinds;
  const availableKinds = [...new Set([...policy.kinds, ...kinds, ...(subject.limits.itemKinds ?? [])])];
  const kindsInvalid = canManage && kinds.length < policy.minimum;
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState("");
  const [reviewRevision, setReviewRevision] = useState<number | null>(null);
  const suggested = !subject.sourceScopeExplicit && detectNotebookOnly([draft.goal, draft.instructions].filter(Boolean).join("\n"));
  const sourceScope = draft.sourceScope ?? (suggested ? "notebook" : subject.sourceScope);
  const scopeChanged = (draft.sourceScope !== undefined && !subject.sourceScopeExplicit) || sourceScope !== subject.sourceScope;
  const dirty = { ...draft };
  for (const field of draftFields) if (dirty[field] === subject[field]) delete dirty[field];
  const changed = scopeChanged || editedKinds !== null || frameworkChanged || Object.keys(dirty).length > 0;
  const draftRevision = useRef<number | null>(null);
  const saving = useRef(false);

  function beginEdit() {
    // A background read must not silently rebase a draft onto another editor's revision.
    if (!changed && !saving.current) draftRevision.current = subject.revision;
    else draftRevision.current ??= subject.revision;
    setState(current => current === "saving" ? current : "idle");
  }

  function edit(fields: Draft) {
    beginEdit();
    setDraft(current => ({ ...current, ...fields }));
  }

  function acknowledgeRevision() {
    if (reviewRevision === null || subject.revision < reviewRevision) return;
    draftRevision.current = subject.revision;
    setReviewRevision(null);
  }

  async function save() {
    if (saving.current || !changed || kindsInvalid || reviewRevision !== null) return;
    saving.current = true;
    const revision = draftRevision.current ?? subject.revision;
    const submitted = {
      goal: draft.goal ?? subject.goal,
      level: draft.level ?? subject.level,
      curriculum: draft.curriculum ?? subject.curriculum,
      instructions: draft.instructions ?? subject.instructions,
      sourceScope,
    };
    setState("saving");
    setError("");
    try {
      const saved = await shelf.update(subject.id, {
        revision, ...dirty, ...(scopeChanged ? {sourceScope} : {}),
        ...(editedKinds ? { limits: { ...subject.limits, itemKinds: editedKinds } } : {}),
        ...(frameworkChanged ? { framework: { key: framework, ...(framework === "custom" ? { custom: custom.trim() } : {}) } } : {}),
      });
      if (saved.id !== subject.id) throw new Error("Chưa xác nhận được thay đổi của sổ.");
      onSaved(saved);
      setDraft(current => {
        const remaining = { ...current };
        for (const field of draftFields) if (remaining[field] === submitted[field]) delete remaining[field];
        return remaining;
      });
      setEditedFramework(current =>
        current?.key === framework && current.custom === custom ? null : current);
      setEditedKinds(current =>
        current?.length === kinds.length && current.every((kind, index) => kind === kinds[index]) ? null : current);
      if (saved.revision !== revision + 1) {
        setReviewRevision(Math.max(saved.revision, revision + 1));
        setState("idle");
      } else {
        draftRevision.current = saved.revision;
        setState("saved");
      }
    } catch (cause) {
      setError((cause as Error).message);
      setState("idle");
    } finally {
      saving.current = false;
    }
  }

  const goal = (
      <label className={labelClass}>Mục tiêu
        <textarea value={draft.goal ?? subject.goal} maxLength={2000} rows={3} onChange={(event) => edit({ goal: event.target.value })} className={fieldClass} />
      </label>
  );
  const fields = <>
      <label className={labelClass}>Trình độ hiện tại
        <input value={draft.level ?? subject.level} maxLength={200} onChange={(event) => edit({ level: event.target.value })} className={fieldClass} />
      </label>
      <label className={labelClass}>Chương trình
        <input value={draft.curriculum ?? subject.curriculum} maxLength={500} onChange={(event) => edit({ curriculum: event.target.value })} className={fieldClass} />
      </label>
      <label className={labelClass}>Chuẩn học
        <select value={framework} className={fieldClass} onChange={event => { beginEdit(); setEditedFramework({ key: event.target.value as typeof framework, custom }); }}>
          {frameworks.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
          <option value="custom">Yêu cầu riêng</option>
        </select>
        {frameworkChanged && <span className="text-sm font-normal text-muted">Các bước chưa học sẽ được soạn lại ở lượt kế tiếp.</span>}
      </label>
      {framework === "custom" && <label className={labelClass}>Tên chuẩn học
        <input required value={custom} maxLength={80} className={fieldClass} onChange={event => { beginEdit(); setEditedFramework({ key: framework, custom: event.target.value }); }} />
      </label>}
      <label className={labelClass}>Lời dặn
        <span className="block text-sm font-normal text-muted">Điều bạn muốn cô soạn và sửa bài lưu ý.</span>
        <textarea value={draft.instructions ?? subject.instructions} maxLength={4000} rows={6} onChange={(event) => edit({ instructions: event.target.value })} className={fieldClass} />
      </label>
      <SourceScopeField value={sourceScope} onChange={sourceScope => edit({sourceScope})} disabled={state === "saving"} />
      {canManage && <fieldset className="grid gap-1" disabled={state === "saving"}>
        <legend className={labelClass}>Dạng câu trong bài mới</legend>
        {availableKinds.map(kind => <label key={kind} className="flex min-h-9 items-center gap-3 text-sm">
          <input type="checkbox" checked={kinds.includes(kind)} onChange={event => {
            beginEdit();
            setEditedKinds(event.target.checked ? [...kinds, kind] : kinds.filter(value => value !== kind));
          }} />
          {itemLabels[kind]}
        </label>)}
        {kindsInvalid && <p role="status" className="text-sm text-muted">Chọn ít nhất {policy.minimum} dạng câu.</p>}
      </fieldset>}
      {subject.openingBrief && <details>
        <PaperSummary>Nội dung lúc mở sổ</PaperSummary>
        <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-7 text-muted">{subject.openingBrief}</p>
      </details>}
      {reviewRevision !== null && <div role="alert" className="rounded-md bg-rose-soft px-3 py-2 text-sm leading-6 text-accent-hover">
        <p>Sổ đã thay đổi ở nơi khác trong lúc lưu. Xem lại bản mới và phần bạn vừa sửa trước khi lưu tiếp.</p>
        {subject.revision < reviewRevision
          ? <button type="button" className="lh-text-button" onClick={() => void onRefresh()}>Tải bản mới</button>
          : <button type="button" className="lh-text-button" onClick={acknowledgeRevision}>Đã xem, tiếp tục sửa</button>}
      </div>}
      {error && <p role="alert" className="rounded-md bg-rose-soft px-3 py-2 text-sm leading-6 text-accent-hover">{error}</p>}
      <div className="flex flex-wrap items-center justify-end gap-3">
        <span role="status" className="text-sm text-muted">{state === "saved" && !changed ? "Đã lưu." : ""}</span>
        <button type="submit" disabled={!changed || kindsInvalid || state === "saving" || reviewRevision !== null} className={paperAction}>{state === "saving" ? "Đang lưu…" : "Lưu"}</button>
      </div>
  </>;
  return (
    <form className="mt-4 grid gap-7" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <section aria-label="Thiết lập sổ" className="grid min-w-0 gap-7">
        <h3 className="font-semibold">Thiết lập sổ</h3>
        {goal}
        {fields}
        {subject.learnProfile === "verify" ? <VerifyLearnProfile key={subject.id + ":" + viewer}
          id={subject.id} viewer={viewer} dirty={changed || state === "saving" || reviewRevision !== null} onRefresh={onRefresh} /> : subject.learnProfile === true ? <LearnProfile key={subject.id + ":" + viewer} id={subject.id} revision={subject.revision} viewer={viewer}
          dirty={changed || state === "saving" || reviewRevision !== null} onRefresh={onRefresh} /> : null}
      </section>
    </form>
  );
}

/** Deleting hides the notebook from the shelf; the server keeps its history. */
export function DeleteNotebook({ subject, shelf, onDeleted }: { subject: ShelfSubject; shelf: ShelfApi; onDeleted: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function remove() {
    setBusy(true);
    setError("");
    try {
      await shelf.update(subject.id, { revision: subject.revision, status: "archived" });
      await shelf.load();
      onDeleted();
    } catch (cause) {
      setError((cause as Error).message);
      setBusy(false);
      setAsking(false);
    }
  }
  return (
    <section className="mt-10 border-t border-muted/30 pt-4">
      <h3 className="font-hand text-xl leading-7">Xoá sổ</h3>
      <p className="text-sm leading-6 text-muted">Sổ biến mất khỏi kệ và không soạn bài mới nữa.</p>
      {error && <p role="alert" className="mt-2 rounded-md bg-rose-soft px-3 py-2 text-sm leading-6 text-accent-hover">{error}</p>}
      {!asking && <button type="button" className={paperAction + " mt-2"} onClick={() => setAsking(true)}>Xoá sổ “{subject.title}”</button>}
      <PaperConfirm open={asking} message={`Xoá sổ “${subject.title}”? Sổ sẽ không còn trên kệ.`} confirmLabel={busy ? "Đang xoá…" : "Xoá sổ"}
        onConfirm={() => { if (!busy) void remove(); }} onCancel={() => setAsking(false)} />
    </section>
  );
}
