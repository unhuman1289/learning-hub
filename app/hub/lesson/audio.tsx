"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { FileText, Pause, Play, RotateCcw } from "lucide-react";
import { PaperConfirm } from "../paper-confirm";
import { buttonClass } from "../ui";
import { recordPlaybackSupport, revealTranscript, type ListeningAudio, type ListeningItem, type Voice } from "./listen-api";

type PlayState = "idle" | "authorizing" | "ready" | "starting" | "playing" | "paused" | "retry";
type PlayAttempt = { slow: boolean; retry: boolean };

export type ListeningControls = {
  item: ListeningItem;
  voice: Voice;
  asText: boolean;
  voiceSaving: boolean;
  voiceError: string;
  onVoice: (voice: Voice) => void;
  plays: number;
  onPlayed: (slow: boolean) => Promise<void>;
  playSaving: boolean;
  nextSrc?: string;
  answered: boolean;
};

function playbackIsExposed(player: HTMLAudioElement | null): player is HTMLAudioElement {
  return !!player?.isConnected && !player.closest("[hidden], [inert]") &&
    !document.querySelector("dialog:modal, [aria-modal='true']");
}

function clock(seconds: number) {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

const prefixBytes = 64 * 1024;

async function prefetchAudioPrefix(url: string, signal: AbortSignal) {
  const response = await fetch(url, { headers: { Range: `bytes=0-${prefixBytes - 1}` }, signal });
  const body = response.body;
  if (!body) return;
  const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range") ?? "");
  const length = range ? Number(range[1]) + 1 : 0;
  const contentLength = response.headers.get("Content-Length");
  if (response.status !== 206 || !range || length !== Math.min(prefixBytes, Number(range[2])) ||
      (contentLength !== null && Number(contentLength) !== length)) {
    await body.cancel();
    return;
  }
  const reader = body.getReader();
  let received = 0;
  try {
    while (received < length) {
      const { done, value } = await reader.read();
      if (done) return;
      received += value.byteLength;
    }
  } finally {
    await reader.cancel();
  }
}

// Unmount the media element at cutoff even if a review tab stayed open.
// The route rechecks the server clock independently on every request.
export function usePlaybackDeadline(expiresAt?: string) {
  const [ended, setEnded] = useState<string>();
  useEffect(() => {
    if (!expiresAt) return;
    const deadline = Date.parse(expiresAt);
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(timer);
      const remaining = deadline - Date.now();
      if (remaining > 0) timer = setTimeout(update, Math.min(remaining, 2_147_483_647));
      else setEnded(expiresAt);
    };
    timer = setTimeout(update, 0);
    window.addEventListener("pageshow", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pageshow", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [expiresAt]);
  return !!expiresAt && ended === expiresAt;
}

export function LessonAudio({ audio, active = true, ...controls }: { audio: ListeningAudio; active?: boolean } & ListeningControls) {
  const expired = usePlaybackDeadline(audio.expiresAt);
  if (audio.unavailable || expired) return <p role="status" className="text-sm text-muted-paper">
    {audio.unavailable === "unverified" ? "Chưa xác nhận được thời hạn nghe lại." :
      "Đã hết 7 ngày nghe lại. Bài làm và điểm vẫn được giữ."}
  </p>;
  if (controls.asText) return <AudioTranscript audio={audio} item={controls.item} automatic active={active} />;
  const src = audio.src?.[controls.voice];
  return <>
    {src ? <Player key={src} audio={audio} src={src} {...controls} active={active} /> :
      <p className="text-sm text-muted-paper">Âm thanh chưa sẵn sàng</p>}
    {audio.transcript === "after_answer" && !controls.item.readOnly &&
      (!audio.afterSubmission || controls.answered) &&
      <AudioTranscript audio={audio} item={controls.item} answered={controls.answered} active={active} />}
  </>;
}

function Player({ audio, src, item, voice, voiceSaving, voiceError, onVoice, plays, onPlayed, playSaving, nextSrc, active }:
  { audio: ListeningAudio; src: string; active: boolean } & ListeningControls) {
  const media = useRef<HTMLAudioElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const attempt = useRef<PlayAttempt | null>(null);
  const supportSaved = useRef(false);
  const timeout = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [state, setState] = useState<PlayState>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [mediaDuration, setMediaDuration] = useState(0);
  const [slow, setSlow] = useState(false);
  const [recordError, setRecordError] = useState(false);
  const run = useRef<{
    resumeSeek?: () => void;
    receiptOnly?: boolean;
    requested: boolean;
    blocked: boolean;
    sample?: number;
  } | null>(null);
  const remaining = Math.max(0, audio.maxPlays - plays);

  useEffect(() => {
    if (!active) return;
    const player = media.current;
    const root = panel.current;
    if (!player || !root) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      // Keep preload=none. Only request the small prefixes used for connection warm-up.
      for (const url of new Set([src, nextSrc])) {
        if (url) void prefetchAudioPrefix(url, controller.signal).catch(() => {});
      }
    });
    const controller = new AbortController();
    observer.observe(root);
    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [src, nextSrc, active]);

  function clearWatchdog() {
    clearTimeout(timeout.current);
    timeout.current = undefined;
  }

  const deactivate = useEffectEvent((player: HTMLAudioElement | null) => {
    // A hidden, still-mounted item can acknowledge its pending support save,
    // but even reopening before the reply must not start playback automatically.
    if (!active && state === "authorizing" && run.current && player && media.current === player) {
      run.current.receiptOnly = true;
    } else {
      if (run.current && player && media.current === player) setState("paused");
      run.current = null;
    }
    clearWatchdog();
    player?.pause();
  });
  useEffect(() => {
    if (!active) return;
    const player = media.current;
    return () => deactivate(player);
  }, [src, active]);

  function failed() {
    run.current = null;
    clearWatchdog();
    setState("retry");
    media.current?.pause();
  }

  function waitForPlayback() {
    clearWatchdog();
    timeout.current = setTimeout(failed, 12_000);
  }

  async function start(slow = false, restart = false) {
    const player = media.current;
    if (!active || !playbackIsExposed(player) || state === "starting" || state === "authorizing" || playSaving) return;
    const retry = state === "retry" && !!attempt.current;
    if (retry && player.error) player.load();
    const restartFromBeginning = (state !== "paused" && state !== "ready") || restart || slow;
    if (restartFromBeginning) {
      attempt.current = { slow: slow || (retry && !!attempt.current?.slow), retry };
    }
    const current = attempt.current;
    if (!current) return;
    const cycle: NonNullable<typeof run.current> = { requested: false, blocked: false };
    run.current = cycle;
    const valid = () => run.current === cycle && media.current === player;
    setSlow(current.slow);
    const support = current.slow ? "slow" : remaining === 0 ? "extra" : null;
    const authorizing = support && !supportSaved.current && !item.readOnly;
    if (authorizing) {
      // Commit assistance before any assisted audio can be heard, including when the learner
      // submits from another tab or leaves this page before the audio ends.
      setState("authorizing");
      player.pause();
      setRecordError(false);
      try {
        await recordPlaybackSupport(item, support);
      } catch {
        if (valid()) {
          run.current = null;
          setRecordError(true);
          setState("ready");
        }
        return;
      }
      if (!valid()) return;
      supportSaved.current = true;
      if (cycle.receiptOnly) {
        run.current = null;
        setState("ready");
        return;
      }
    }
    const rewind = player.seeking || ((restartFromBeginning || authorizing || state === "ready") && player.currentTime !== 0);
    const play = () => {
      if (!valid()) return;
      if (!playbackIsExposed(player)) {
        run.current = null;
        clearWatchdog();
        setState("ready");
        return;
      }
      const normalRate = audio.bakedRate?.[voice] ? 1 : audio.rate;
      player.playbackRate = current.slow ? 0.8 : normalRate;
      player.preservesPitch = true;
      cycle.requested = true;
      void player.play().catch(error => {
        if (!valid()) return;
        if (error.name === "NotAllowedError" && (authorizing || rewind)) {
          clearWatchdog();
          run.current = null;
          setState("ready");
        } else if (error.name !== "AbortError") failed();
      });
    };

    setState("starting");
    waitForPlayback();
    if (rewind) {
      // Do not race a backwards seek with a rate change and play(). Keep the
      // existing watchdog running across both phases, including a lost seeked.
      player.pause();
      try {
        player.currentTime = 0;
      } catch {
        failed();
        return;
      }
      setElapsed(0);
      if (player.seeking) {
        cycle.resumeSeek = play;
        return;
      }
      if (player.currentTime !== 0) return failed();
    }
    play();
  }

  function toggle() {
    if (state === "playing" || state === "starting") {
      clearWatchdog();
      run.current = null;
      setState("paused");
      media.current?.pause();
    } else void start();
  }

  function toggleSlow() {
    if (!slow) {
      void start(true, true);
      return;
    }
    // Restarting in normal mode is a separate listen. Only a completed listen counts.
    clearWatchdog();
    run.current = null;
    attempt.current = null;
    media.current?.pause();
    setElapsed(0);
    setSlow(false);
    setState("idle");
  }

  const shortcut = useEffectEvent((event: KeyboardEvent) => {
    if (!active || event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey ||
        event.shiftKey || !(event.target instanceof Element) ||
        event.target.closest("input, textarea, select, [contenteditable], dialog, [role=dialog], [role=alertdialog], [data-reader-controls]") ||
        document.querySelector(".reader-help[open]") || !playbackIsExposed(media.current)) return;
    if (event.code === "Space" && !event.target.closest("button, a, summary")) {
      event.preventDefault();
      toggle();
    } else if (event.key.toLowerCase() === "r") {
      event.preventDefault();
      void start(false, true);
    }
  });
  useEffect(() => {
    if (!active) return;
    const keydown = (event: KeyboardEvent) => shortcut(event);
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [active]);

  function finished(player: HTMLAudioElement) {
    if (!active || media.current !== player || !player.isConnected || !run.current?.requested ||
        !player.ended || player.seeking || player.error) return;
    run.current = null;
    clearWatchdog();
    const current = attempt.current;
    attempt.current = null;
    setSlow(false);
    setState("idle");
    if (!current || current.retry) return;
    setRecordError(false);
    void onPlayed(current.slow).catch(() => setRecordError(true));
  }

  // Events may have queued before the current attempt. Check the live node at delivery.
  function canAdvance(player: HTMLAudioElement) {
    return active && media.current === player && player.isConnected && !player.paused &&
      !player.seeking && !player.ended && !player.error && player.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
  }

  function markPlaying(player: HTMLAudioElement) {
    if (!run.current?.requested || !canAdvance(player)) return;
    run.current.blocked = false;
    clearWatchdog();
    setState("playing");
  }

  function blockProgress() {
    if (!run.current) return;
    run.current.sample = undefined;
    run.current.blocked = true;
  }

  function updateTime(player: HTMLAudioElement) {
    const position = player.currentTime;
    setElapsed(position);
    const cycle = run.current;
    if (!cycle?.requested || state !== "starting") return;
    if (cycle.blocked || !canAdvance(player) || !Number.isFinite(position)) {
      cycle.sample = undefined;
      return;
    }
    // A seek itself emits timeupdate. Require two post-seek samples with forward motion.
    if (cycle.sample !== undefined && position > cycle.sample) markPlaying(player);
    cycle.sample = position;
  }

  const playing = state === "playing" || state === "starting";
  const playLabel = playing ? "Tạm dừng" : state === "ready" ? "Phát âm thanh" : state === "retry" ? "Phát lại" : state === "paused" ? "Nghe tiếp" :
    remaining === 0 ? "Nghe thêm (tính là gợi ý)" : "Phát âm thanh";
  const duration = mediaDuration || (audio.durationMs ?? 0) / 1000;
  const percent = duration > 0 ? Math.min(100, (elapsed / duration) * 100) : 0;
  const time = `${clock(elapsed)} / ${duration > 0 ? clock(duration) : "–:–"}`;
  const status = playSaving || state === "authorizing" ? "Đang ghi lượt nghe…" :
    state === "starting" ? "Đang mở âm thanh…" : state === "retry" ? "Chưa phát được âm thanh. Hãy thử phát lại." : "";
  return <div ref={panel} className="grid gap-1">
    <audio
      ref={media} src={src} preload="none"
      onPlaying={event => markPlaying(event.currentTarget)}
      onSeeking={() => { if (run.current) run.current.sample = undefined; }}
      onSeeked={event => {
        const cycle = run.current;
        const player = event.currentTarget;
        if (!cycle?.resumeSeek || player.seeking || player.currentTime !== 0) return;
        const resume = cycle.resumeSeek;
        cycle.resumeSeek = undefined;
        resume();
      }}
      onStalled={blockProgress}
      onCanPlay={() => { if (run.current) run.current.blocked = false; }}
      onWaiting={event => {
        blockProgress();
        if (run.current?.requested && timeout.current === undefined && !event.currentTarget.paused) waitForPlayback();
      }}
      onPause={event => { if (run.current?.requested && state === "playing" && event.currentTarget.paused && !event.currentTarget.ended) failed(); }}
      onLoadedMetadata={event => {
        const seconds = event.currentTarget.duration;
        if (Number.isFinite(seconds)) setMediaDuration(seconds);
      }}
      onTimeUpdate={event => updateTime(event.currentTarget)}
      onEnded={event => finished(event.currentTarget)}
      onError={() => { if (run.current) failed(); }}
    />
    <div className="flex items-center gap-3">
      <button type="button" className="notebook-button audio-disc" aria-label={playLabel}
        onClick={toggle} disabled={playSaving || state === "authorizing"}>
        {playing ? <Pause size={22} fill="currentColor" aria-hidden /> : state === "retry" ? <RotateCcw size={22} aria-hidden /> :
          <Play size={22} fill="currentColor" aria-hidden />}
      </button>
      <div className="min-w-0 flex-1 px-1">
        <div className="audio-track" role="progressbar" aria-label="Tiến độ nghe" aria-valuenow={Math.round(percent)}
          aria-valuetext={duration > 0 ? `Đã nghe ${Math.floor(elapsed)} trên ${Math.floor(duration)} giây` :
            `Đã nghe ${Math.floor(elapsed)} giây. Chưa rõ thời lượng.`}>
          <span style={{ width: `${percent}%` }} />
        </div>
        <div className="flex flex-wrap justify-between gap-x-2 font-hand text-lg leading-tight tabular-nums text-muted-paper">
          <span aria-hidden="true">{time}</span>
          <span role="status">
            <span className="sr-only">{remaining ? `Còn ${remaining} lượt nghe` : "Đã hết lượt nghe"}</span>
            {remaining > 0 ? <span aria-hidden="true">còn {Array.from({ length: remaining }, (_, i) => <i key={i} className="audio-tally" />)} lượt</span> :
              <span aria-hidden="true">hết lượt</span>}
          </span>
        </div>
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-1 font-hand text-lg text-muted-paper">
      <div role="group" aria-label="Giọng đọc" className="flex items-center gap-1">
        <span aria-hidden="true">Giọng</span>
        {(["f", "m"] as const).map(v => <button type="button" key={v} aria-pressed={v === voice}
          aria-label={v === "f" ? "Giọng nữ" : "Giọng nam"} className="notebook-button notebook-choice min-h-11 min-w-11" disabled={voiceSaving || item.readOnly}
          onClick={() => onVoice(v)}>{v === "f" ? "nữ" : "nam"}</button>)}
      </div>
      <span aria-hidden="true" className="mx-1 h-5 w-px bg-rule" />
      <button type="button" aria-pressed={slow} aria-label="Nghe chậm" aria-describedby={item.itemId + "-slow-note"}
        disabled={playSaving || state === "authorizing" || state === "starting" || state === "retry"}
        className="notebook-button notebook-choice min-h-11" onClick={toggleSlow}>Nghe chậm</button>
      <small id={item.itemId + "-slow-note"}>{item.readOnly ? "Đổi tốc độ nghe." : "Nghe chậm tính là dùng gợi ý."}</small>
    </div>
    {status && <p role="status" className="text-sm text-muted-paper">{status}</p>}
    {state === "playing" && <span role="status" className="sr-only">Đang phát</span>}
    {(voiceError || recordError) && <p role="status" className="text-sm text-muted-paper">
      {voiceError || "Chưa ghi được lượt nghe."}
    </p>}
  </div>;
}

function AudioTranscript({ audio, item, answered = false, automatic = false, active }:
  { audio: ListeningAudio; item: ListeningItem; answered?: boolean; automatic?: boolean; active: boolean }) {
  const transcriptTab = useRef<HTMLButtonElement>(null);
  const [transcript, setTranscript] = useState("");
  const [confirm, setConfirm] = useState(false);
  const request = useRef<"idle" | "pending" | "loaded" | "failed">("idle");
  const [status, setStatus] = useState("");
  const loadingMessage = "Đang tải lời thoại…";
  const failureMessage = "Lời thoại chưa sẵn sàng.";

  function load() {
    if (!active || request.current === "pending" || request.current === "loaded") return;
    request.current = "pending";
    setConfirm(false);
    setStatus(loadingMessage);

    function receive(text: string | null) {
      request.current = text ? "loaded" : "failed";
      if (text) setTranscript(text);
      setStatus(text ? "" : failureMessage);
    }

    // The mounted transcript owns the receipt even while the work page is hidden.
    void revealTranscript(item).then(receive, () => receive(null));
  }

  const loadAutomatically = useEffectEvent(() => {
    if (request.current === "idle") load();
  });
  useEffect(() => {
    if (active && automatic) loadAutomatically();
  }, [active, automatic]);

  if (transcript) return <div className="border-y border-rule py-1">
    <p className="font-hand text-lg text-muted-paper">Lời thoại</p>
    <p lang={audio.lang} className="whitespace-pre-wrap break-words">{transcript}</p>
  </div>;
  return <div>
    {!automatic && <button type="button" ref={transcriptTab} className={confirm ? "sr-only" : "notebook-button audio-transcript-tab"}
      aria-hidden={confirm || undefined} tabIndex={confirm ? -1 : undefined} disabled={status === loadingMessage}
      onClick={() => answered && status !== failureMessage ? load() : setConfirm(true)}><FileText size={16} aria-hidden /> Lời thoại</button>}
    <PaperConfirm open={confirm} message={answered ? "Mở lời thoại để xem lại?" : "Xem lời thoại bây giờ thì câu này tính là đã dùng gợi ý nha."}
      confirmLabel="Mở xem" cancelLabel="Thôi" returnFocus={transcriptTab} onCancel={() => setConfirm(false)} onConfirm={load} />
    {(status || automatic) && <p role="status" className="text-sm text-muted-paper">{status || loadingMessage}</p>}
    {automatic && status === failureMessage && !item.readOnly &&
      <button type="button" className={buttonClass("secondary")} onClick={load}>Thử lại</button>}
  </div>;
}
