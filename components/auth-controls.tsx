"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { StudyTargetDialog } from "../app/hub/study-meter";
import type { StudyClock } from "../app/hub/use-study-clock";
import { authClient } from "../lib/auth/client";

export default function AuthControls({ name, email, studyClock }: { name: string; email: string; studyClock?: StudyClock }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [targetOpen, setTargetOpen] = useState(false);
  async function signOut() {
    setBusy(true);
    const result = await authClient.signOut();
    if (result.error) {
      setBusy(false);
      return;
    }
    router.replace("/login");
    router.refresh();
  }

  return (
    <div className="flex min-w-0 items-center gap-2">
      {studyClock
        ? <button type="button" className="lh-profile-trigger text-sm font-semibold uppercase" aria-label="Mục tiêu học"
            title="Mục tiêu học" onClick={event => { event.currentTarget.focus(); setTargetOpen(true); }}>{name.slice(0, 1)}</button>
        : <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-full bg-paper/85 text-sm font-semibold uppercase text-accent-paper">{name.slice(0, 1)}</span>}
      {targetOpen && studyClock && <StudyTargetDialog clock={studyClock} onClose={() => setTargetOpen(false)} />}
      <span title={email} className="hidden max-w-40 truncate text-sm opacity-80 md:inline">{name}</span>
      <button type="button" onClick={signOut} disabled={busy} className="min-h-11 shrink-0 rounded-md border border-oak-dark/60 bg-paper/85 px-3 text-sm text-ink-paper hover:border-accent hover:text-accent-paper disabled:opacity-50">
        {busy ? "Đang thoát…" : "Đăng xuất"}
      </button>
    </div>
  );
}
