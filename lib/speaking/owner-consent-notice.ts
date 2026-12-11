/**
 * The exact text a person agrees to in Hồ sơ → Cài đặt cá nhân → Bài Nói before the owner pilot opens any call.
 * Shared by the Settings page (which shows it and sends its hash) and the server (which recomputes the hash and stores
 * it with the grant). Any wording change changes the hash, so an earlier grant stops being current and the person is
 * asked again; raise the version as well when the processing itself changes.
 */
export const OWNER_CONSENT_VERSION = 'speaking-owner-consent-v1';
export const OWNER_CONSENT_PURPOSE = 'speaking-owner-call';
export const OWNER_CONSENT_NOTICE = [
  'Mic chỉ bật khi bạn bấm “Bắt đầu gọi” trong một bài Nói. Quyền dùng mic của trình duyệt là cài đặt riêng của trình duyệt.',
  'Trong cuộc gọi, giọng nói và nội dung cuộc gọi được gửi tới OpenAI để Bột (giọng AI) trả lời. OpenAI giữ nhật ký giám sát lạm dụng tối đa 30 ngày theo mặc định, lâu hơn nếu pháp luật buộc. Đây không phải chế độ không lưu dữ liệu (ZDR).',
  'Learning Hub không ghi âm và không lưu bản chép lời. Phụ đề và bản chép lời chỉ nằm trong bộ nhớ tạm của máy chủ cuộc gọi: hiện trong cuộc gọi và khoảng 2 phút sau khi cuộc gọi kết thúc, rồi bị xoá.',
  'Learning Hub lưu cho hồ sơ này: thời điểm và số lượt gọi, kết quả (mức, nhận xét ngắn, số lượt trao đổi) và vài số đo cách nói: thời gian nói, ngắt nghỉ, độ lên xuống của cao độ. Các số đo này do trình duyệt tính từ mic ngay trên máy, không gửi thêm âm thanh đi đâu.',
  'Chỉ luyện hội thoại giả định; không nói thông tin riêng tư hay dữ liệu bệnh nhân.',
  'Bạn có thể tắt Bài Nói ở đây bất cứ lúc nào. Tắt sẽ kết thúc cuộc gọi đang mở; dữ liệu đã gửi trước đó không bị xoá.',
] as const;

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');

/** SHA-256 of the version, purpose and every sentence, in order. */
export async function ownerConsentHash() {
  const text = JSON.stringify([OWNER_CONSENT_VERSION, OWNER_CONSENT_PURPOSE, ...OWNER_CONSENT_NOTICE]);
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}
