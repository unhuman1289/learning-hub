import { useState } from "react";
import { createRoot } from "react-dom/client";
import { SpeakingCallScreen } from "../../../app/hub/speaking-call-screen";
import { useLessonSession } from "../../../app/hub/lesson/use-session";
import { relayCompletion } from "../../../app/hub/lesson/completion-events";
import { useStudyClock } from "../../../app/hub/use-study-clock";
import { ProfileSettings } from "../../../app/hub/profile-settings";

const learnerId = "demo";
const lessonId = "les_00000000000000000001";

function Call() {
  const [cc, setCc] = useState(false);
  const [muted, setMuted] = useState(false);
  const [closed, setClosed] = useState(false);
  const [phase, setPhase] = useState<"active" | "network">("active");
  const call = {
    cc, muted, phase, remaining: 249,
    session: { startedAt: Date.UTC(2026, 11, 12) },
    captions: Array.from({ length: 10 }, (_, at) => ({
      who: "bot" as const, at, text: "Guten Tag, wann passt es Ihnen am besten?",
    })),
    toggleMute: () => setMuted(value => !value),
    toggleCaptions: () => setCc(value => !value),
    close: () => setClosed(true),
    connect: () => setPhase("active"),
  } as unknown as React.ComponentProps<typeof SpeakingCallScreen>["call"];
  return closed ? <p>Đã kết thúc</p> : <>
    <SpeakingCallScreen call={call} remoteLevel={{ current: 0 }}
      brief={{ title: "Hẹn khám qua điện thoại", goal: "Tìm giờ khám phù hợp.", language: "Tiếng Đức", locale: "de-DE",
        aid: { intent: "Hỏi giờ hẹn.", starters: ["Guten Tag!", "Hätten Sie …?"], frame: "Wäre ein Termin möglich?" } }} />
    <input type="hidden" id="network" ref={element => { if (element) element.onchange = () => setPhase("network"); }} />
  </>;
}

const drafts = { values: {}, set: () => {} };
function Lesson() {
  const session = useLessonSession({ id: lessonId, ownerId: learnerId, learner: null, drafts });
  return <>
    <output id="completion">{session.lesson?.completedAt ? "Xong" : session.lesson ? "Mở" : ""}</output>
    <output id="notice">{session.completionNotice}</output>
    <output id="error">{session.error}</output>
    <output id="remote">{session.conflict?.remote.draft.i1?.answer ?? ""}</output>
    <input aria-label="Nháp" value={session.answers.i1?.answer ?? ""}
      onChange={event => session.change("i1", { answer: event.target.value })} />
    <button disabled={session.busy || !!session.verification} onClick={() => void session.complete(true)}>
      {session.lesson?.completedAt ? "Mở lại bài" : "Xong bài"}
    </button>
  </>;
}

function Clock() {
  const [track, setTrack] = useState<string | null>("AI");
  const state = useStudyClock(learnerId, track);
  return <><output>{state.seconds}</output><button onClick={() => setTrack(null)}>Rời sổ</button></>;
}

window.addEventListener("storage", event => relayCompletion(event, learnerId));
const view = new URLSearchParams(location.search).get("view");
createRoot(document.getElementById("root")!).render(
  view === "lesson" ? <Lesson /> : view === "study" ? <Clock /> :
    view === "settings" ? <ProfileSettings learner={learnerId} /> : <Call />,
);
