"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { KnowledgePanel } from "../admin/knowledge-panel";
import { WindowPreview } from "./lubeck/preview";
import { WoodFrame } from "../../components/notebook/house";
import { RuledPage } from "../../components/notebook/paper";
import PendingApprovals from "../../components/pending-approvals";
import { BackupStatusDialog } from "./backup-status";
import RunStatus from "../run-status";
import { ImportPanel } from "./lesson-v2/import-panel";
import { AiJobsPanel } from "./ai-jobs-panel";
import { AdminAttention, AdminGradingQuality, type ReadLearnerNames } from "./admin-disputes";
import { AiControls } from "./ai-controls";
import { FamilyAdmin } from "./family-admin";
import { PerfTable } from "./perf-table";
import { apiJson } from "./api";
import type { LearnerSummary } from "../../lib/learners/list";
import type { DailyApi } from "./use-daily";

const sections = { attention: "Cần xem", family: "Gia đình", books: "Sổ", knowledge: "Tri thức", system: "Hệ thống" } as const;
type Section = keyof typeof sections;

export function AdminView({ daily, profileMode = false }: {
  daily: DailyApi; profileMode?: boolean;
}) {
  const [showBackupStatus, setShowBackupStatus] = useState(false);
  const [selection, setSelection] = useState<Section>("attention");
  const [opened, setOpened] = useState(() => new Set<Section>([selection]));
  const heading = useRef<HTMLHeadingElement>(null);
  const focusPanel = useRef(false);
  const names = useRef<ReturnType<ReadLearnerNames> | null>(null);
  const readNames = useCallback<ReadLearnerNames>(() => {
    names.current ??= apiJson<{ learners: LearnerSummary[] }>("/api/learners")
      .then(({ learners }) => new Map(learners.map(learner => [learner.id, learner.name])))
      .catch(error => {
        names.current = null;
        throw error;
      });
    return names.current;
  }, []);


  function select(next: Section) {
    if (next === selection) return;
    focusPanel.current = true;
    setOpened(current => new Set([...current, next]));
    setSelection(next);
  }

  useEffect(() => {
    if (!focusPanel.current) return;
    focusPanel.current = false;
    heading.current?.focus({ preventScroll: true });
  }, [selection]);

  return (
    <div className="admin-notebook mx-auto w-full max-w-4xl">
      <h1 className="mb-4 font-print text-4xl font-medium">Quản trị</h1>
      <nav aria-label="Khu quản trị" className="flex flex-wrap gap-1 pb-1">
        {(Object.keys(sections) as Section[]).map(section => <button key={section} type="button" aria-pressed={selection === section} aria-controls="admin-current"
          onClick={() => select(section)} className="notebook-button notebook-choice admin-section-button px-3">
          {sections[section]}
        </button>)}
      </nav>
      <RuledPage as="section" className="admin-notebook-page rounded-b-lg shadow-page">
        <div id="admin-current" aria-labelledby="admin-panel-heading">
          <h2 id="admin-panel-heading" ref={heading} tabIndex={-1} className="mb-4 font-print text-3xl">{sections[selection]}</h2>

          {opened.has("attention") && <div hidden={selection !== "attention"}>
            <AdminAttention readNames={readNames} onSystem={() => select("system")} />
          </div>}

          {(opened.has("family") || selection === "family") && <div hidden={selection !== "family"} className="grid gap-6">
            {!profileMode && <PendingApprovals isAdmin />}
            <FamilyAdmin />
            <AdminDetails title="Nhập bài đã duyệt"><ImportPanel /></AdminDetails>
          </div>}

          {opened.has("books") && <div hidden={selection !== "books"}><AiControls /></div>}

          {opened.has("knowledge") && <div hidden={selection !== "knowledge"}>
            <KnowledgePanel />
          </div>}

          {opened.has("system") && <div hidden={selection !== "system"} className="grid min-w-0 gap-5">
            <PerfTable active={selection === "system"} />
            <AdminDetails title="Lượt soạn và chấm"><AiJobsPanel active={selection === "system"} /></AdminDetails>
            <AdminDetails title="Chất lượng chấm"><AdminGradingQuality readNames={readNames} /></AdminDetails>
            <button type="button" aria-haspopup="dialog" className="notebook-button notebook-secondary min-h-11 justify-self-start"
              onClick={() => setShowBackupStatus(true)}>Tình trạng sao lưu</button>
            {showBackupStatus && <BackupStatusDialog onClose={() => setShowBackupStatus(false)} />}
            <AdminDetails title="Tạo và tải bản sao">
              {daily.data ? <RunStatus backup={daily.data.backup} isAdmin onBackup={daily.setBackup} />
                : <p role={daily.error ? "alert" : "status"} className="text-muted-paper">{daily.error || "Đang tải…"}</p>}
            </AdminDetails>
            <AdminDetails title="Xem thử cửa sổ"><WoodFrame label="Xem thử cửa sổ"><WindowPreview /></WoodFrame></AdminDetails>
          </div>}
        </div>
      </RuledPage>
    </div>
  );
}

function AdminDetails({ title, children }: { title: string; children: ReactNode }) {
  const [visited, setVisited] = useState(false);
  return <details className="border-t border-rule" onToggle={event => {
    if (event.currentTarget.open) setVisited(true);
  }}>
    <summary className="min-h-11 cursor-pointer content-center font-hand text-xl text-accent-paper">{title}</summary>
    {visited && <div className="min-w-0 pt-2">{children}</div>}
  </details>;
}
