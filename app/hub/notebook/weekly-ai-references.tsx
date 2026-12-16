import { useState } from "react";
import type { WeeklyAiReferences } from "../../../lib/knowledge/weekly-ai-references";
import { apiJson } from "../api";
import { SketchIcon } from "../sketch-icons";

const date = new Intl.DateTimeFormat("vi-VN", {dateStyle: "medium", timeZone: "Europe/Berlin"});

export function WeeklyAiReferencesPanel({ state, subjectId, viewerId, refresh }: {
  state: WeeklyAiReferences; subjectId: string; viewerId: string; refresh: () => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function change(action: "designate" | "consent", enabled: boolean) {
    setSaving(true);
    setError("");
    try {
      await apiJson("/api/subjects/" + subjectId + "/weekly-ai-references", {
        method: "PUT", headers: { "Content-Type": "application/json", "X-LH-Profile": viewerId },
        body: JSON.stringify({ action, enabled, version: state.version }),
      });
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      try {
        await refresh();
      } finally {
        setSaving(false);
      }
    }
  }
  return <details className="lh-folio-parent">
    <summary className="lh-editorial-section">
      {state.references.length ? "Nguồn tham khảo AI mới" : "Nguồn tham khảo AI hằng tuần"}
      <SketchIcon name="chevron" size={17} />
    </summary>
    <div className="lh-folio-archive" aria-busy={saving}>
      {state.canDesignate && !state.designated && !state.eligible && <>
        <p>Chọn riêng sổ này nếu bạn muốn thử nguồn tham khảo về OpenAI Agents SDK for Python. Chọn sổ chưa bật nhận nguồn.</p>
        <button type="button" className="lh-text-button" disabled={saving} onClick={() => void change("designate", true)}>
          Chọn sổ này để thử
        </button>
      </>}
      {state.eligible && !state.optedIn && <p>Tôi là người lớn và muốn nhận liên kết đến các bản phát hành mới của OpenAI Agents SDK for Python trong sổ này.</p>}
      {state.optedIn && !state.eligible && <p>Sổ hiện chưa đủ điều kiện nhận liên kết.</p>}
      {state.optedIn && state.eligible && !state.references.length && <p>Chưa có liên kết mới kể từ khi bạn bật.</p>}
      {!!state.references.length && <ul aria-label="Bản phát hành OpenAI Agents SDK for Python">
        {state.references.map(ref => <li key={ref.tag} className="lh-row">
          <a className="lh-task" href={ref.url} target="_blank" rel="noopener noreferrer">
            <strong>OpenAI Agents SDK for Python {ref.tag}</strong>
            <small>Phát hành <time dateTime={ref.publishedAt}>{date.format(new Date(ref.publishedAt))}</time></small>
          </a>
        </li>)}
      </ul>}
      {(state.optedIn || state.eligible) && <button type="button" className="lh-text-button" disabled={saving} onClick={() => void change("consent", !state.optedIn)}>
        {state.optedIn ? "Tắt nguồn tham khảo" : "Đồng ý bật cho sổ này"}
      </button>}
      {state.designated && <button type="button" className="lh-text-button" disabled={saving} onClick={() => void change("designate", false)}>
        Bỏ chọn sổ này{state.optedIn ? " và tắt nguồn" : ""}
      </button>}
      {error && <p role="alert">{error}</p>}
    </div>
  </details>;
}
