"use client";

import { useEffect, useState } from "react";
import { fieldClass, labelClass } from "./paper-dialog";
import { buttonClass } from "./ui";
import { apiJson } from "./api";

type Settings = { displayName: string | null; avatar: string; personalPrompt: string; explainLanguage: string; preferences: Record<string, unknown> };

/** Profile card (L5.5): name, icon, explanation language and the personal prompt the lesson writers and graders read. */
export function ProfileSettings(props: { learner: string; title?: string }) {
  return <ProfileSettingsForm key={props.learner} {...props} />;
}

function ProfileSettingsForm({ learner, title = "Về bạn" }: { learner: string; title?: string }) {
  const [settings, setSettings] = useState<Settings | null>(null),
    [state, setState] = useState(""),
    [error, setError] = useState("");
  const [formVersion, setFormVersion] = useState(0);
  const url = `/api/learners/${encodeURIComponent(learner)}/settings`;
  useEffect(() => {
    let live = true;
    apiJson<{ settings: Settings }>(url)
      .then((value) => {
        if (live) setSettings(value.settings);
      })
      .catch((e: Error) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [url]);
  if (!settings) return <p className="text-muted">{error || "Đang tải hồ sơ…"}</p>;
  async function save(form: FormData) {
    if (!settings || state === "Đang lưu…") return;
    setState("Đang lưu…");
    setError("");
    try {
      const displayName = String(form.get("displayName") ?? "").trim() || null;
      const explainLanguage = String(form.get("explainLanguage") ?? "vi");
      const personalPrompt = String(form.get("personalPrompt") ?? "");
      const replaceAudioWithText = form.has("replaceAudioWithText");
      const patch: Partial<Settings> = {};
      if (displayName !== settings.displayName) patch.displayName = displayName;
      if (explainLanguage !== settings.explainLanguage) patch.explainLanguage = explainLanguage;
      if (personalPrompt !== settings.personalPrompt) patch.personalPrompt = personalPrompt;
      if (replaceAudioWithText !== (settings.preferences.replaceAudioWithText === true)) patch.preferences = { replaceAudioWithText };
      if (!Object.keys(patch).length) {
        setState("Không có thay đổi.");
        return;
      }
      const expected = {
        ...(patch.displayName !== undefined && { displayName: settings.displayName }),
        ...(patch.explainLanguage !== undefined && { explainLanguage: settings.explainLanguage }),
        ...(patch.personalPrompt !== undefined && { personalPrompt: settings.personalPrompt }),
        ...(patch.preferences && { replaceAudioWithText: settings.preferences.replaceAudioWithText === true }),
      };
      const value = await apiJson<{ settings: Settings }>(url, { method: "PATCH", json: { ...patch, expected } });
      setSettings(value.settings);
      setFormVersion(version => version + 1);
      setState("Đã lưu.");
    } catch (e) {
      setState("");
      setError((e as Error).message);
    }
  }
  return (
    <form
      aria-label={title}
      className="grid gap-3 sm:grid-cols-[1fr_auto_auto]"
      onSubmit={(event) => {
        event.preventDefault();
        void save(new FormData(event.currentTarget));
      }}
    >
      <h2 className="font-hand text-2xl sm:col-span-3">{title}</h2>
      <fieldset key={formVersion} className="contents" disabled={state === "Đang lưu…"}>
        <label className={labelClass}>
          Tên hiển thị
          <input name="displayName" maxLength={40} defaultValue={settings.displayName ?? ""} className={fieldClass} />
        </label>
        <label className={labelClass}>
          Giải thích bằng
          <select name="explainLanguage" defaultValue={settings.explainLanguage} className={fieldClass}>
            <option value="vi">Tiếng Việt</option>
            <option value="de">Tiếng Đức</option>
            <option value="en">Tiếng Anh</option>
          </select>
        </label>
        <label className={labelClass + " sm:col-span-3"}>
          Lời dặn
          <span className="text-sm font-normal text-muted">Điều bạn muốn cô soạn và sửa bài lưu ý.</span>
          <textarea name="personalPrompt" maxLength={4000} rows={6} defaultValue={settings.personalPrompt} className={fieldClass} />
        </label>
        <label className="flex min-h-11 cursor-pointer items-center gap-3 sm:col-span-3">
          <input type="checkbox" name="replaceAudioWithText" defaultChecked={settings.preferences?.replaceAudioWithText === true} />
          Thay âm thanh bằng chữ
        </label>
      </fieldset>
      {error && (
        <p role="alert" className="sm:col-span-3">
          {error}
        </p>
      )}
      <div className="flex items-center gap-3 sm:col-span-3">
        <button type="submit" disabled={state === "Đang lưu…"} className={buttonClass("primary")}>
          Lưu
        </button>
        <span role="status" className="text-sm text-muted">
          {state}
        </span>
      </div>
    </form>
  );
}
