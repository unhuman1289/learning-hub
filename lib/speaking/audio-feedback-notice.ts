/**
 * The exact text a person agrees to in Hồ sơ → Cài đặt cá nhân → Bài Nói before the post-call pronunciation feedback
 * (owner pilot) may keep a short excerpt of their microphone in page memory. It is a consent of its own: the Speaking
 * consent (owner-consent-notice.ts) says no audio is sent anywhere else, so it is never reused for this. Shared by the
 * Settings page (shows it, sends its hash) and the server (recomputes the hash, stores it with the grant).
 */
export const AUDIO_FEEDBACK_VERSION = 'speaking-audio-feedback-v1';
export const AUDIO_FEEDBACK_PURPOSE = 'speaking-audio-feedback';
/** The longest excerpt kept and sent, and how long a kept excerpt waits after the call. Stated in the notice. */
export const AUDIO_CLIP_MAX_MS = 15_000;
export const AUDIO_CLIP_KEEP_MS = 10 * 60 * 1000;
export const AUDIO_FEEDBACK_NOTICE = [
  'Nhận xét phát âm là thử nghiệm riêng, tách khỏi Bài Nói và mặc định tắt. Bật ở đây chưa gửi gì đi.',
  'Khi bật, trong mỗi cuộc gọi trình duyệt giữ tạm một đoạn ngắn (tối đa 15 giây) giọng của bạn từ mic, chỉ lấy lúc Bột im lặng. Đoạn này chỉ nằm trong bộ nhớ của trang, không lưu vào máy hay vào Learning Hub, và tự xoá khi rời trang, sau 10 phút, sau khi gửi, hoặc khi bạn tắt mục này.',
  'Đoạn ghi chỉ được gửi khi sau cuộc gọi bạn bấm “Nhận xét phát âm (thử nghiệm)” và xác nhận. Khi đó nó được gửi riêng tới OpenAI, sau cuộc gọi, để nhận xét âm, trọng âm, ngữ điệu và nhịp nói.',
  'OpenAI giữ nhật ký giám sát lạm dụng tối đa 30 ngày theo mặc định, lâu hơn nếu pháp luật buộc. Đây không phải chế độ không lưu dữ liệu (ZDR).',
  'Learning Hub không lưu đoạn ghi âm; chỉ lưu nhận xét ngắn nhận được và thời điểm. Đây là nhận xét thử nghiệm, không phải điểm thi, và không đổi kết quả bài Nói.',
  'Mỗi cuộc gọi gửi tối đa một lần. Tắt lúc nào cũng được; tắt Bài Nói cũng tắt mục này. Dữ liệu đã gửi trước đó không bị xoá.',
] as const;

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');

/** SHA-256 of the version, purpose and every sentence, in order. */
export async function audioFeedbackHash() {
  const text = JSON.stringify([AUDIO_FEEDBACK_VERSION, AUDIO_FEEDBACK_PURPOSE, ...AUDIO_FEEDBACK_NOTICE]);
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}
