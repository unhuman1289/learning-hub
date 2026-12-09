import { notebookOnlyLabel, type SourceScope } from "../../lib/subjects/source-scope";

export function SourceScopeField({ value, onChange, disabled }: {
  value: SourceScope; onChange: (scope: SourceScope) => void; disabled?: boolean;
}) {
  return <label className="flex min-h-11 items-center gap-3 text-sm">
    <input type="checkbox" checked={value === "notebook"} disabled={disabled}
      onChange={event => onChange(event.target.checked ? "notebook" : "supplemental")} />
    {notebookOnlyLabel}
  </label>;
}
