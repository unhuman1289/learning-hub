export const DECLARATION_PATH = '/api/me/speaking-declaration';
export const DECLARATION_SUBJECT_HEADER = 'x-lh-speaking-subject';
export const DECLARATION_NOTICE_VERSION = 'speaking-self-declaration-v1';
export const DECLARATION_STATEMENT = 'Tôi là người sẽ luyện nói, xác nhận mình từ đủ 18 tuổi và đồng ý gửi giọng nói và nội dung cuộc gọi tới OpenAI nếu Bài Nói được mở.';
export const DECLARATION_RETENTION = 'OpenAI có thể lưu nhật ký giám sát lạm dụng tối đa 30 ngày theo mặc định. Nhật ký có thể được giữ lâu hơn nếu pháp luật yêu cầu hoặc khi cần thiết một cách hợp lý để bảo vệ dịch vụ hoặc bên thứ ba khỏi bị tổn hại. Việc lưu dữ liệu khác có thể tùy theo tính năng và cấu hình.';
export const DECLARATION_BOUNDARY = 'Lưu lời xác nhận không phải là xác minh tuổi hay đăng ký dùng Bài Nói. Bài Nói vẫn tắt. Learning Hub chỉ lưu lời xác nhận cho hồ sơ này; không mở mic, không thu âm và không gửi dữ liệu tới OpenAI khi bạn bấm lưu.';
export const DECLARATION_WITHDRAWAL = 'Bạn có thể rút lời xác nhận bất cứ lúc nào. Việc rút chỉ áp dụng cho lần sử dụng sau, không xóa dữ liệu đã gửi trước đó nếu có.';
export type DeclarationAction = 'declare' | 'withdraw';
export type DeclarationStatus = { reselect: true } | {
  reselect: false; recorded: boolean; blocked: boolean; declare: string | null; withdraw: string | null;
};

const encoder = new TextEncoder();
export async function declarationDigest(value: string) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))),
    byte => byte.toString(16).padStart(2, '0')).join('');
}
/** Compare-only hint from the self modal: never use this to look up/select a profile. */
export function declarationSubject(profileId: string) {
  return declarationDigest('learning-hub:speaking-modal-subject:v1:' + profileId);
}
export function declarationNoticeHash() {
  return declarationDigest(JSON.stringify([
    DECLARATION_NOTICE_VERSION, DECLARATION_STATEMENT, DECLARATION_RETENTION, DECLARATION_BOUNDARY, DECLARATION_WITHDRAWAL,
  ]));
}
