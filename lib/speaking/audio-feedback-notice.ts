/** Historical 0064 permission. Keep the exact strings for existing stored hashes. */
export const AUDIO_FEEDBACK_VERSION = 'speaking-audio-feedback-v2';
export const AUDIO_FEEDBACK_PURPOSE = 'speaking-audio-feedback';
export const AUDIO_FEEDBACK_NOTICE = [
  'Nhận xét phát âm là thử nghiệm riêng, tách khỏi Bài Nói và mặc định tắt. Bật ở đây chưa gửi gì đi.',
  'Khi bật, trong mỗi cuộc gọi trình duyệt giữ tạm một đoạn ngắn (tối đa 15 giây) giọng của bạn từ mic, chỉ lấy lúc Bột im lặng và mic đã yên sau lượt Bột. Đoạn này chỉ nằm trong bộ nhớ của trang, không lưu vào máy hay vào Learning Hub, và tự xoá khi rời trang, sau 10 phút, sau khi gửi, hoặc khi bạn tắt mục này.',
  'Cách lọc này không bảo đảm tách hết tiếng vọng của Bột hay tiếng người khác trong phòng. Hãy gọi ở nơi yên tĩnh, riêng tư. Nếu máy không chắc phần nào là giọng bạn, sẽ không có nhận xét.',
  'Đoạn ghi chỉ được gửi khi sau cuộc gọi bạn bấm “Nhận xét phát âm (thử nghiệm)” và xác nhận. Khi đó nó được gửi riêng tới OpenAI, sau cuộc gọi, cùng thời điểm bắt đầu của từng câu (chỉ là con số), để nhận xét âm, trọng âm, ngữ điệu và nhịp nói.',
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
