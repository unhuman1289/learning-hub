import { sha256Hex } from "../../../lib/hash";
import type { SourceScope } from "../../../lib/subjects/source-scope";

// Only a standalone request can open the existing practice topic. Keep detailed notes in the writer.
export function requestsSpeaking(note: string) {
  return /^(?:(?:xin|cho (?:mình|tôi)) )?(?:một )?(?:bài (?:luyện )?nói|luyện nói)(?: với bột)?[.!?]?$/iu.test(note.normalize("NFC").trim().replace(/\s+/g, " "));
}

type Input = { subjectId: string; mode: "learn" | "personal"; note: string; sourceScope?: SourceScope } |
  { subjectId: string; kind: "extra_practice"; urgency: "now"; text: string };
type Receipt = { id: string; subjectId: string | null; kind: string; byLearner: boolean; text: string; mode: string | null; status: string };
const unknown = "Chưa xác nhận được lượt gửi. Giữ nguyên nội dung và thử lại để kiểm tra.";

// Keep only an opaque retry key. Scope it to the exact input and active profile.
// A new, deliberate submission after confirmation gets a fresh UUID.
export async function submitExtra<T extends Receipt>(owner: string, input: Input): Promise<T> {
  const scope = "lh:submit:" + await sha256Hex(JSON.stringify([owner, input]));
  if (!navigator.locks) throw Error("Trình duyệt chưa hỗ trợ lưu mã gửi. Hãy mở sổ trong Safari hoặc Chrome.");
  return navigator.locks.request(scope, { ifAvailable: true }, async lock => {
    if (!lock) throw Error("Lượt này đang được gửi ở tab khác.");
    let previous: string | null, key: string;
    try {
      previous = localStorage.getItem(scope);
      key = previous ?? crypto.randomUUID();
      if (!previous) localStorage.setItem(scope, key);
      if (localStorage.getItem(scope) !== key || !/^[a-f0-9-]{36}$/.test(key)) throw Error();
    } catch { throw Error("Chưa lưu được mã gửi. Hãy bật bộ nhớ trình duyệt rồi thử lại."); }
    const id = "req_" + (await sha256Hex(owner + ":" + key)).slice(0,20);
    const read = async (post: boolean) => {
      const response = await fetch("/api/requests" + (post ? "" : "?id=" + id), {
        cache: "no-store", signal: AbortSignal.timeout(15000),
        ...(post && {method:"POST", headers:{"Content-Type":"application/json"},
          body:JSON.stringify({...input,clientRequestId:key})}),
      }).catch(() => { throw Error(unknown); });
      if (!post && response.status === 404) return null;
      const data = await response.json().catch(() => null) as { request?: T; error?: string } | null;
      if (!response.ok && response.status === 400 && "kind" in input && data?.error === "Yêu cầu có trường lạ.")
        throw Error("Phiên bản này chưa nhận được lượt gửi. Hãy giữ ghi chú và thử lại sau.");
      if (!response.ok) throw Error(response.status < 500 && data?.error || unknown);
      const row = data?.request as T | undefined;
      if (!row || row.id !== id || row.subjectId !== input.subjectId || !row.byLearner ||
          row.kind !== "extra_practice" || row.mode !== ("mode" in input ? input.mode : null) ||
          row.text !== ("mode" in input ? input.note || "Học mới" : input.text))
        throw Error(unknown);
      return row;
    };
    // A queued receipt can still need its existing deterministic job link repaired.
    let row = previous ? await read(false) : null;
    if (!row || row.status === "queued") row = await read(true);
    if (!row || row.status === "queued") throw Error(unknown);
    localStorage.removeItem(scope);
    return row;
  });
}
