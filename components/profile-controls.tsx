"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { changeOfflineProfile } from "../app/hub/offline-client";
import { SketchIcon } from "../app/hub/sketch-icons";
import { BackupStatusDialog } from "../app/hub/backup-status";
import { PaperDialog } from "../app/hub/paper-dialog";
import { LazyProfileSettings, LazySpeakingSettings } from "../app/hub/profile-settings-loader";
import { LocalFractionConsent } from "../app/hub/local-fraction-consent";
import { StudyTargetDialog } from "../app/hub/study-meter";
import type { StudyClock } from "../app/hub/use-study-clock";
import { OPEN_SPEAKING_SETTINGS } from "../lib/speaking/events";

type Profile = { id: string; displayName: string; avatar: string };

async function post<T = unknown>(body: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch("/api/profiles", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error("Mất kết nối. Thử lại khi có mạng.");
  }
  const value = (await response.json().catch(() => null)) as { error?: string } | null;
  if (!response.ok) throw new Error(value?.error || "Chưa lưu được.");
  const action = body as { action?: string; id?: string };
  if (action.action === "select" || action.action === "leave") await changeOfflineProfile(action.action === "select" ? action.id ?? "" : "");
  return value as T;
}

function shownEmoji(avatar: string) {
  return /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(avatar) ? avatar : "🙂";
}

function Badge({ avatar, size = "size-8 text-lg" }: { avatar: string; size?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`grid ${size} shrink-0 place-items-center rounded-full bg-paper/85 leading-none text-ink-paper`}
    >
      {shownEmoji(avatar)}
    </span>
  );
}

function EmojiField({ value, onChange, disabled, inputRef }: {
  value: string; onChange: (value: string) => void; disabled?: boolean; inputRef?: React.Ref<HTMLInputElement>;
}) {
  return (
    <label className="grid justify-items-start gap-1 text-sm">
      Biểu tượng
      <input
        ref={inputRef}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        maxLength={32}
        autoComplete="off"
        spellCheck={false}
        placeholder="🙂"
        className="min-h-11 w-24 rounded border border-line bg-paper px-3 text-xl text-ink"
      />
    </label>
  );
}

function EmojiForm({ avatar, id, name, onSaved, onClose }: {
  avatar: string; id?: string; name: string; onSaved: (avatar: string) => void; onClose: () => void;
}) {
  const [value, setValue] = useState(avatar), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  async function save() {
    setBusy(true);
    setError("");
    try {
      const result = await post<{ avatar: string }>({ action: "avatar", id, avatar: value });
      onSaved(result.avatar);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      aria-label={`Đổi biểu tượng của ${name}`}
      className="grid gap-3 text-ink"
      onSubmit={(event) => { event.preventDefault(); void save(); }}
      onKeyDown={(event) => { if (event.key === "Escape" && !busy) { event.stopPropagation(); onClose(); } }}
    >
      <p className="font-semibold">Biểu tượng của {name}</p>
      <EmojiField value={value} onChange={setValue} disabled={busy} inputRef={input} />
      <p className="text-sm text-muted">Nhập hoặc dán một emoji. Để trống để dùng mặc định.</p>
      {error && <p role="alert" className="text-sm text-accent">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button disabled={busy} className="notebook-button notebook-primary">{busy ? "Đang lưu…" : "Lưu emoji"}</button>
        <button type="button" disabled={busy} onClick={onClose} className="min-h-11 px-3 text-sm underline">Huỷ</button>
      </div>
    </form>
  );
}

/** "Ai đang học?": pick a profile on this device. No passwords: the household gate is in front of the whole app. */
export function ProfilePicker() {
  const [profiles, setProfiles] = useState<Profile[] | null>(null),
    [manage, setManage] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [asking, setAsking] = useState(false),
    [adding, setAdding] = useState(false),
    [name, setName] = useState(""),
    [avatar, setAvatar] = useState(""),
    [editing, setEditing] = useState<Profile | null>(null),
    [selected, setSelected] = useState<string | null>(null),
    [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    fetch("/api/profiles", { cache: "no-store" })
      .then(async (r) => {
        const value = (await r.json()) as { profiles: Profile[]; manage: boolean; error?: string };
        if (!r.ok) throw new Error(value.error || "Chưa tải được hồ sơ.");
        if (live) {
          setProfiles(value.profiles);
          setManage(value.manage);
        }
      })
      .catch((e: Error) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [version]);
  async function run(body: unknown, after?: () => void) {
    setBusy(true);
    setError("");
    try {
      await post(body);
      after?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="mx-auto grid max-w-2xl gap-6 px-4 py-12">
      <h1 className="font-hand text-4xl">Ai đang học?</h1>
      {error && (
        <p role="alert" className="text-accent">
          {error}
        </p>
      )}
      {!profiles && !error && <p role="status">Đang tải hồ sơ…</p>}
      {profiles && (
        <ul className="profile-hooks grid grid-cols-2 gap-x-4 gap-y-7 pt-8 sm:grid-cols-3">
          {profiles.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setSelected(p.id);
                  void run({ action: "select", id: p.id }, () => {
                    if (matchMedia("(prefers-reduced-motion: reduce)").matches) window.location.reload();
                    else window.setTimeout(() => window.location.reload(), 300);
                  });
                }}
                className="profile-tag grid w-full justify-items-center gap-2 rounded-sm border border-line bg-paper p-4 text-ink-paper hover:border-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                data-selected={selected === p.id && !error}
              >
                <Badge avatar={p.avatar} size="size-14 text-2xl" />
                <span className="font-hand text-xl">{p.displayName}</span>
              </button>
              {manage && (
                <button type="button" onClick={() => setEditing(p)} aria-label={`Đổi biểu tượng của ${p.displayName}`} className="min-h-11 w-full text-sm text-accent underline">
                  Đổi biểu tượng
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {profiles && !profiles.length && <p>Chưa có hồ sơ nào. Bật chế độ quản lý để thêm hồ sơ đầu tiên.</p>}
      <section className="grid gap-3 border-t border-line pt-4">
        {!manage ? (
          <>
            <button type="button" disabled={busy} aria-haspopup="dialog" className="inline-flex min-h-11 items-center gap-2 justify-self-start text-sm underline"
              onClick={() => { setError(""); setAsking(true); }}>
              <SketchIcon name="key" size={18} /> Chế độ quản lý
            </button>
            {asking && <ManageDialog onClose={() => setAsking(false)}
              onEnabled={() => { setAsking(false); setVersion(v => v + 1); }} />}
          </>
        ) : (
          <>
            <p className="text-sm text-muted">Đang quản lý danh sách hồ sơ. Chọn hồ sơ sẽ thoát quản lý. Bạn có thể bật lại từ ảnh đại diện.</p>
            {editing && (
              <EmojiForm
                key={editing.id}
                id={editing.id}
                name={editing.displayName}
                avatar={editing.avatar}
                onSaved={(icon) => {
                  setProfiles((current) => current?.map((p) => p.id === editing.id ? { ...p, avatar: icon } : p) ?? null);
                  setEditing(null);
                }}
                onClose={() => setEditing(null)}
              />
            )}
            {!adding ? (
              <button type="button" className="min-h-11 justify-self-start underline" onClick={() => setAdding(true)}>
                + Thêm hồ sơ
              </button>
            ) : (
              <form
                className="grid gap-2 sm:grid-cols-[1fr_auto_auto_auto] sm:items-end"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run({ action: "create", displayName: name, avatar }, () => {
                    setAdding(false);
                    setName("");
                    setAvatar("");
                    setVersion((v) => v + 1);
                  });
                }}
              >
                <label className="grid gap-1 text-sm">
                  Tên hiển thị
                  <input
                    required
                    maxLength={40}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="rounded border border-line bg-paper p-2 text-ink-paper"
                  />
                </label>
                <EmojiField value={avatar} onChange={setAvatar} disabled={busy} />
                <button disabled={busy} className="rounded-md border border-line bg-paper px-3 py-2 text-ink-paper disabled:opacity-50">
                  Lưu
                </button>
              </form>
            )}
            <button
              type="button"
              className="inline-flex min-h-11 items-center gap-2 justify-self-start text-sm underline"
              onClick={() => void run({ action: "unmanage" }, () => { setEditing(null); setVersion((v) => v + 1); })}
            >
              Thoát quản lý
            </button>
          </>
        )}
      </section>
    </main>
  );
}

function ManageDialog({ activeProfile = false, onEnabled, onClose }: {
  activeProfile?: boolean; onEnabled: () => void; onClose: () => void;
}) {
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const labelId = useId();
  const field = useRef<HTMLInputElement>(null);

  async function enable() {
    setBusy(true);
    setError("");
    try {
      const result = await post<{ manage: boolean }>({ action: "manage", pin: pin || undefined });
      if (result?.manage !== true) throw new Error("Chưa xác nhận được chế độ quản lý.");
      onEnabled();
    } catch (e) {
      setError((e as Error).message);
      setPin("");
      setBusy(false);
      field.current?.focus();
    }
  }

  return (
    <PaperDialog title="Chế độ quản lý" labelId={labelId} onClose={onClose} closeDisabled={busy}>
      <form className="grid gap-3.5 leading-7 text-ink-paper" onSubmit={event => {
        event.preventDefault();
        if (!busy) void enable();
      }}>
        <p>{activeProfile
          ? "Khi trang tải lại, mở ảnh đại diện để xem tình trạng sao lưu. Chọn lại hoặc đổi hồ sơ sẽ thoát quản lý."
          : "Tại đây bạn có thể quản lý danh sách hồ sơ. Để xem sao lưu, hãy chọn hồ sơ rồi bật quản lý từ ảnh đại diện."}</p>
        <label className="grid gap-1 text-sm">
          Mã quản lý (bỏ trống nếu chưa đặt)
          <input ref={field} type="password" autoComplete="off" inputMode="numeric" pattern="\d{0,8}" maxLength={8}
            readOnly={busy} value={pin} onChange={event => setPin(event.target.value)}
            className="min-h-11 w-full rounded border border-rule bg-paper px-3 text-base text-ink-paper" />
        </label>
        {error && <p role="alert" className="text-accent-paper">{error}</p>}
        <button disabled={busy} className="notebook-button notebook-primary min-h-11 justify-self-start">
          {busy ? "Đang kiểm tra…" : "Bật quản lý"}
        </button>
      </form>
    </PaperDialog>
  );
}

/** Header controls in profile mode: who is studying, switch person, manage mode on/off. */
export function ProfileControls({ name, manage, initialAvatar, settingsLearner, studyClock }: { name: string; manage: boolean; initialAvatar: string; settingsLearner?: string; studyClock?: StudyClock }) {
  const [busy, setBusy] = useState(false), [editing, setEditing] = useState(false), [avatar, setAvatar] = useState(initialAvatar);
  const editorId = useId();
  const [menu, setMenu] = useState(false), [error, setError] = useState("");
  const [management, setManagement] = useState<"enable" | "status" | null>(null);
  const [settings, setSettings] = useState(false);
  const [targetOpen, setTargetOpen] = useState(false);
  // Opened from a Speak exercise whose setup is missing: the dialog shows its Bài Nói section first.
  const [speakingFocus, setSpeakingFocus] = useState(false);
  const closeSettings = useCallback(() => { setSettings(false); setSpeakingFocus(false); }, []);
  useEffect(() => {
    if (!settingsLearner || manage) return;
    const open = () => { setMenu(false); setEditing(false); setSettings(true); setSpeakingFocus(true); };
    window.addEventListener(OPEN_SPEAKING_SETTINGS, open);
    return () => window.removeEventListener(OPEN_SPEAKING_SETTINGS, open);
  }, [settingsLearner, manage]);
  const avatarButton = useRef<HTMLButtonElement>(null);
  const menuContainer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuContainer.current?.contains(event.target)) {
        setMenu(false);
        setEditing(false);
      }
    };
    document.addEventListener("pointerdown", dismissOutside);
    return () => document.removeEventListener("pointerdown", dismissOutside);
  }, [menu]);
  function closeEditor() {
    setEditing(false);
    document.getElementById(editorId + "-edit")?.focus();
  }
  function closeMenu() {
    setMenu(false);
    setEditing(false);
    avatarButton.current?.focus();
  }
  async function act(body: unknown) {
    setError("");
    setBusy(true);
    try {
      await post(body);
      // The server page decides between the picker and the hub, so load it again.
      window.location.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div ref={menuContainer} className="relative flex min-w-0 items-center"
      onBlur={event => {
        if (menu && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
          setMenu(false);
          setEditing(false);
        }
      }}
      onKeyDown={event => {
        if (menu && event.key === "Escape") { event.stopPropagation(); closeMenu(); }
      }}>
      <button ref={avatarButton} type="button" aria-label="Đổi người" title={name}
        aria-expanded={menu} aria-controls={menu ? editorId : undefined} aria-describedby={editorId + "-name"}
        onClick={event => {
          if (menu) closeMenu();
          else { event.currentTarget.focus({ preventScroll: true }); setMenu(true); }
        }}
        className="lh-profile-trigger">
        <Badge avatar={avatar} />
        <span id={editorId + "-name"} className="sr-only text-sm md:not-sr-only md:max-w-36 md:truncate">{name}{manage ? " · quản lý" : ""}</span>
      </button>
      {menu && (
        <div id={editorId} className="lh-profile-menu">
          <div className="border-b border-rule px-2 py-2 text-sm leading-6">
            <div className="flex items-center justify-between gap-2">
              <strong className="min-w-0 truncate">{name}</strong>
              <span className="inline-flex shrink-0 items-center gap-1 text-accent-paper">
                {manage && <SketchIcon name="key" size={16} />}
                {manage ? "Đang quản lý" : "Đang học"}
              </span>
            </div>
            {manage && <p className="text-muted-paper">Đổi người sẽ thoát quản lý.</p>}
          </div>
          <button type="button" disabled={busy} onClick={() => void act({ action: "leave" })}>Chọn người học</button>
          {settingsLearner && <button type="button" onClick={() => { closeMenu(); setSettings(true); }}>Hồ sơ</button>}
          {studyClock && <button type="button" onClick={() => { closeMenu(); setTargetOpen(true); }}>Mục tiêu học</button>}
          <button id={editorId + "-edit"} type="button" aria-expanded={editing}
            onClick={() => setEditing(value => !value)}>Đổi biểu tượng hồ sơ</button>
          {editing && <EmojiForm avatar={avatar} name={name}
            onSaved={icon => { setAvatar(icon); closeEditor(); }} onClose={closeEditor} />}
          {manage ? (
            <>
              <button type="button" disabled={busy} aria-haspopup="dialog" onClick={() => { closeMenu(); setManagement("status"); }}>
                <span className="font-semibold text-accent-paper">Tình trạng sao lưu</span>
              </button>
              <button type="button" disabled={busy} onClick={() => void act({ action: "unmanage" })}>Thoát quản lý</button>
            </>
          ) : (
            <button type="button" disabled={busy} aria-haspopup="dialog" onClick={() => { closeMenu(); setManagement("enable"); }}>
              <span className="inline-flex items-center gap-2 text-accent-paper"><SketchIcon name="key" size={16} /> Chế độ quản lý</span>
            </button>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
      )}
      {!manage && management === "enable" && <ManageDialog activeProfile onClose={() => setManagement(null)}
        onEnabled={() => window.location.reload()} />}
      {manage && management === "status" && <BackupStatusDialog onClose={() => setManagement(null)} />}
      {targetOpen && studyClock && <StudyTargetDialog clock={studyClock} onClose={() => setTargetOpen(false)} />}
      {settings && settingsLearner && <PaperDialog title="Hồ sơ" labelId={editorId + "-settings"} onClose={closeSettings}>
        <div className="text-ink"><LazyProfileSettings learner={settingsLearner} title="Cài đặt cá nhân" /></div>
        {!manage && <LocalFractionConsent key={settingsLearner} owner={settingsLearner} />}
        {!manage && <LazySpeakingSettings key={settingsLearner} ownProfile={settingsLearner} ownName={name} focus={speakingFocus} />}
      </PaperDialog>}
    </div>
  );
}
