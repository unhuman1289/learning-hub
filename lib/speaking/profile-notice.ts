import { sha256Hex } from '../hash.ts';

const shortAudioNotice = [
  'Tôi đủ 18 tuổi và đồng ý bật Bài Nói cho tất cả sổ phù hợp hiện có và sau này của hồ sơ. Mic chỉ bật khi tôi bấm “Bắt đầu gọi”. Trong cuộc gọi, giọng nói và nội dung được gửi tới OpenAI để Bột trả lời.',
  'Khi máy chủ xác nhận cuộc gọi đã kết thúc, Learning Hub tự gửi riêng tới OpenAI tối đa 15 giây từ chính mic của lượt gọi đó, kèm mốc thời gian từng câu, để nhận xét phát âm, trọng âm, ngữ điệu và nhịp nói. Đoạn có thể lẫn tiếng vọng hoặc tiếng xung quanh. Tôi sẽ chọn nơi riêng tư, chỉ luyện tình huống giả định và tránh thông tin cá nhân hay dữ liệu bệnh nhân.',
  'Learning Hub giữ đoạn âm thanh tạm trong bộ nhớ để gửi một lần rồi xóa. Bản chép lời tạm hết sau khoảng hai phút. Hub lưu thông tin lượt gọi, kết quả, số đo và nhận xét ngắn. Nhận xét giọng nói không đổi kết quả bài.',
  'Theo chế độ lưu giữ mặc định, OpenAI có thể giữ nhật ký an toàn tối đa 30 ngày và lâu hơn khi pháp luật yêu cầu. Tôi có thể tắt Bài Nói bất cứ lúc nào để kết thúc cuộc gọi và ngừng gửi tiếp. Việc tắt không xóa dữ liệu đã gửi.',
] as const;
// The previous agreement can finish an already-open Live call, but cannot authorize audio feedback.
export const shortAudioNoticeHash = () => sha256Hex(JSON.stringify(shortAudioNotice));
export const profileSpeakingNotice = [
  shortAudioNotice[0],
  'Với hồ sơ được bật nhận xét giọng nói, khi máy chủ xác nhận cuộc gọi đã kết thúc, Learning Hub tự gửi riêng tới OpenAI toàn bộ phần mic dùng được trong lượt gọi tối đa 5 phút, kèm mốc thời gian gốc và khoảng bị bỏ. Hub bỏ các đoạn biết có tiếng Bột, tiếng vọng gần đó, mic tắt hoặc mất kết nối, và khoảng im lặng dài. Hub vẫn có thể thu lẫn tiếng vọng, tiếng xung quanh hoặc người khác và có thể bỏ sót lời của tôi. Tôi sẽ chọn nơi riêng tư, chỉ luyện tình huống giả định và tránh thông tin cá nhân hay dữ liệu bệnh nhân.',
  'Learning Hub giữ âm thanh nhận xét tạm trong bộ nhớ để gửi một lần rồi xóa. Bản chép lời tạm hết sau khoảng hai phút. Hub lưu thông tin lượt gọi, kết quả, số đo và nhận xét ngắn về phát âm, trọng âm, ngữ điệu và nhịp nói. Khi không rõ giọng, Hub có thể không đưa nhận xét. Nhận xét giọng nói không đổi kết quả bài.',
  shortAudioNotice[3],
] as const;
export const profileNoticeHash = () => sha256Hex(JSON.stringify(profileSpeakingNotice));
