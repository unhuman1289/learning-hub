import { prompts } from "./prompts.js";

const get = (id) => document.getElementById(id);
const recorderPanel = get("recorder");
const start = get("start");
const stop = get("stop");
const replay = get("replay");
const discard = get("discard");
const status = get("recording-status");
const audio = get("audio");
const recordMs = 60_000;
const maxBytes = 2 * 1024 * 1024;

let generation = 0;
let state = "idle";
let capture = null;
let recordingUrl = "";
let locked = false;
const canRecord = window.isSecureContext && typeof MediaRecorder === "function" &&
    typeof navigator.mediaDevices?.getUserMedia === "function";

function render(message = "") {
  start.disabled = state !== "idle";
  stop.hidden = state !== "pending" && state !== "recording";
  stop.textContent = state === "pending" ? "Hủy yêu cầu mic" : "Dừng ghi âm";
  replay.disabled = !recordingUrl || state !== "idle";
  discard.disabled = !recordingUrl && state === "idle";
  status.textContent = message;
}

function stopTracks(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}

function releaseCapture() {
  const active = capture;
  capture = null;
  if (!active) return;
  clearTimeout(active.timer);
  active.recorder.ondataavailable = null;
  active.recorder.onstop = null;
  active.recorder.onerror = null;
  active.chunks.length = 0;
  try {
    if (active.recorder.state !== "inactive") active.recorder.stop();
  } catch {
    // The recorder can become inactive as its stream ends.
  } finally {
    stopTracks(active.stream);
  }
}

function clearRecording() {
  const url = recordingUrl;
  if (!url) return;
  recordingUrl = "";
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  URL.revokeObjectURL(url);
}

function reset(message = "", dropRecording = true) {
  generation += 1;
  releaseCapture();
  if (dropRecording) clearRecording();
  state = "idle";
  render(message);
}

function finish() {
  if (state === "pending") {
    reset("Đã hủy yêu cầu mic. Bạn vẫn có thể nói theo gợi ý.", false);
    return;
  }
  if (state !== "recording" || !capture) return;
  state = "finishing";
  render("Đang chuẩn bị bản nghe lại…");
  const active = capture;
  clearTimeout(active.timer);
  try {
    active.recorder.stop();
    // Never leave the UI waiting indefinitely if the browser omits the stop event.
    active.timer = setTimeout(() => reset("Chưa tạo được bản ghi. Bạn vẫn có thể nói theo gợi ý.", false), 3000);
  } catch {
    reset("Chưa tạo được bản ghi. Bạn vẫn có thể nói theo gợi ý.", false);
  } finally {
    stopTracks(active.stream);
  }
}

async function begin() {
  if (locked || state !== "idle" || document.visibilityState === "hidden") return;
  audio.pause();
  const request = ++generation;
  state = "pending";
  render("Đang chờ bạn cho phép dùng mic…");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    if (request !== generation || document.visibilityState === "hidden") {
      stopTracks(stream);
      if (request === generation) reset();
      return;
    }
    const recorder = new MediaRecorder(stream);
    const active = { stream, recorder, chunks: [], bytes: 0, timer: null };
    capture = active;
    recorder.ondataavailable = ({ data }) => {
      if (capture !== active || !data.size) return;
      if (active.bytes + data.size > maxBytes) {
        reset("Bản ghi quá lớn. Hãy thử ghi một câu ngắn hơn.", false);
        return;
      }
      active.bytes += data.size;
      active.chunks.push(data);
    };
    recorder.onstop = () => {
      if (capture !== active) return;
      if (document.visibilityState === "hidden") return reset();
      if (!active.bytes) return reset("Chưa có âm thanh để nghe lại.", false);
      const blob = new Blob(active.chunks, { type: active.chunks[0].type || recorder.mimeType });
      const url = URL.createObjectURL(blob);
      reset();
      recordingUrl = url;
      audio.src = url;
      render("Đã ghi xong. Bạn có thể nghe lại hoặc xóa.");
    };
    recorder.onerror = () => {
      if (capture === active) reset("Mic đã dừng. Bạn vẫn có thể nói theo gợi ý.", false);
    };
    recorder.start(1000);
    active.timer = setTimeout(finish, recordMs);
    state = "recording";
    render("Đang ghi âm. Bạn có thể dừng bất cứ lúc nào.");
  } catch {
    if (request === generation) {
      reset("Không dùng được mic. Bạn vẫn có thể nói theo gợi ý.", false);
    }
    stopTracks(stream);
  }
}

function showPrompt() {
  reset();
  if (locked) return;
  const prompt = location.hash === "#de" ? prompts.de : location.hash === "#zh" ? prompts.zh : null;
  get("choose-language").hidden = !!prompt;
  get("prompt").hidden = !prompt;
  recorderPanel.hidden = !prompt || !canRecord;
  if (!prompt) return;
  get("answer").closest("details").open = false;
  get("language").textContent = prompt.name;
  get("scenario-title").textContent = prompt.title;
  get("situation").textContent = prompt.situation;
  for (const id of ["cue", "answer"]) {
    get(id).lang = prompt.lang;
    get(id).textContent = prompt[id];
  }
}

showPrompt();
window.addEventListener("hashchange", showPrompt);

if (canRecord) {
  start.addEventListener("click", begin);
  stop.addEventListener("click", finish);
  discard.addEventListener("click", () => reset("Đã xóa bản ghi và tắt mic."));
  replay.addEventListener("click", async () => {
    if (locked || !recordingUrl || state !== "idle") return;
    const url = recordingUrl;
    try {
      audio.currentTime = 0;
      await audio.play();
    } catch {
      if (recordingUrl === url && state === "idle") render("Chưa nghe lại được bản ghi trên trình duyệt này.");
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") reset();
  });
}

function lock() {
  locked = true;
  reset();
  get("choose-language").hidden = true;
  get("prompt").hidden = true;
  recorderPanel.hidden = true;
  get("locked").hidden = false;
}

if ("BroadcastChannel" in window) {
  const profileChannel = new BroadcastChannel("lh-profile");
  profileChannel.addEventListener("message", lock);
  window.addEventListener("pagehide", () => profileChannel.close(), { once: true });
}

get("reload").addEventListener("click", () => location.reload());
window.addEventListener("pagehide", lock);
window.addEventListener("pageshow", ({ persisted }) => {
  if (persisted) {
    lock();
    location.reload();
  }
});
