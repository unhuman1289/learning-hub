# Bài Nói thử riêng cho chủ tài khoản (owner-only pilot)

**Trạng thái:** code đã có, **chưa bật ở đâu**. Production giữ `SPEAKING_ENABLED=false` và không có biến `SPEAKING_OWNER_*`; khi đó mọi hồ sơ đều thấy "Cuộc gọi đang tạm tắt" như trước.

## Cách hoạt động

- **Tách khỏi đường cả nhà.** Đường cả nhà (`SPEAKING_ENABLED`, `SPEAKING_PRIVACY_VERIFIED`, `SPEAKING_ENDPOINT_ZDR_VERIFIED`) không đổi và vẫn tắt. Đường thử riêng chỉ có hiệu lực khi đường cả nhà tắt. Nó chỉ mở cho **một** hồ sơ có ID trùng chính xác `SPEAKING_OWNER_PROFILE_ID`.
- **Điều kiện người dùng.** Hồ sơ phải đang hiển thị trong nhà, `status='active'`, `learner_settings.role='adult'`, và không có dòng `guardians` nào trỏ tới hồ sơ hoặc tài khoản. Tài khoản Hub `SPEAKING_OWNER_ACCOUNT_ID` phải `active`, đã xác minh email và có mật khẩu (`provider_id='credential'`). Các điều kiện này được đọc lại ở mỗi bước: xem bài, xác minh, bắt đầu, nối lại, và trong Durable Object trước mỗi lần tạo phiên Live.
- **Xác minh lại bằng cùng tài khoản.** Đây là tài khoản Hub hiện có, cũng là tài khoản dùng để kết nối ChatGPT. Việc này không thêm cách đăng nhập chung.
  - `POST /api/speaking/owner` kiểm tra mật khẩu bằng hasher mặc định của Better Auth và không tạo phiên đăng nhập Better Auth.
  - Khi đúng, server đặt cookie ký `lh_speaking_owner`. Cookie sống 15 phút, có `Path=/api; HttpOnly; SameSite=Strict; Secure` và gắn với hồ sơ, tài khoản, project.
  - D1 giữ đúng một băm permit còn hiệu lực; mỗi cuộc gọi gắn với permit duy nhất. Khóa lại hoặc chuyển hồ sơ thu hồi permit ở server và yêu cầu room kết thúc; đóng thành công vẫn cần bằng chứng từ provider. Mỗi lần nối lại, xem phụ đề hay trả SDP answer đều kiểm lại permit.
  - Cookie bị xóa khi chọn hồ sơ khác (kể cả chọn lại chính hồ sơ này), khi rời hồ sơ, khi bật hoặc tắt "Chế độ quản lý", hoặc khi bấm "Khóa lại".
  - Mỗi lần thử bị giới hạn bằng `HOUSEHOLD_LIMITER` (khóa `speaking-owner:<account>`). Thiếu limiter ngoài local thì trả 503.
  - Mọi hồ sơ khác, và mọi deploy chưa cấu hình, đều nhận cùng câu trả lời 404.
- **Đồng ý cho từng cuộc gọi.** Nút bắt đầu chỉ mở khi người dùng tick hai ô riêng:
  - bật mic và gửi giọng nói tới OpenAI;
  - lưu giữ mặc định của OpenAI, tức nhật ký giám sát lạm dụng tối đa 30 ngày và **không phải ZDR**.

  Server từ chối lời gọi thiếu `ownerConsent` hoặc có `ownerConsent` khác `{microphone:true,retention:'openai-standard-30d'}`.
- **Không lưu ghi âm hay bản chép lời.**
  - Yêu cầu Live gửi `store:false`.
  - Phụ đề tạm chỉ nằm trong bộ nhớ của Durable Object.
  - D1 chỉ lưu metadata cuộc gọi và nhận xét ngắn. Phần này không đổi so với đường hiện có.
- **Giới hạn.**
  - Mỗi ngày Berlin có tối đa `min(SPEAKING_OWNER_PER_DAY, 3)` cuộc gọi.
  - Mỗi cuộc gọi dài tối đa 5 phút và có tối đa 2 phiên kết nối.
  - "Nối lại" trong cùng cuộc gọi không hỏi lại mật khẩu, vì nó vẫn thuộc cuộc gọi đã được phép.

## Biến cần đặt (Worker secrets, không commit)

| Biến | Giá trị | Bằng chứng cần có trước khi đặt |
|---|---|---|
| `SPEAKING_OWNER_PILOT` | `true` | Owner duyệt bật thử. |
| `SPEAKING_OWNER_PROFILE_ID` | `user.id` của hồ sơ Vũ | Truy vấn D1 chỉ đọc cho thấy hồ sơ đó `active` và hiển thị trong nhà (có trong `HOUSEHOLD_LEGACY_PROFILE_IDS` hoặc là `prf_…`), `learner_settings.role='adult'`, và không có dòng `guardians` nào. |
| `SPEAKING_OWNER_ACCOUNT_ID` | `user.id` của tài khoản Hub có mật khẩu | Truy vấn chỉ đọc cho thấy tài khoản có `account.provider_id='credential'`, `email_verified=1`, `status='active'`. Nếu hồ sơ Vũ chính là tài khoản cũ thì hai ID trùng nhau. Owner phải nhớ mật khẩu này (đặt lại qua email nếu quên). |
| `SPEAKING_OWNER_OPENAI_PROJECT` | `proj_…` | Dashboard OpenAI cho thấy key riêng của pilot thuộc project này và project dùng đúng chế độ lưu giữ. Worker không suy ra project từ key, không ghi key vào dữ liệu, và không dùng credential chia sẻ cho pilot. |
| `SPEAKING_OWNER_API_KEY_V1` | Key riêng từ service account của project trên | Không được trùng key soạn bài. Tạo, nối điều khiển và đóng đều dùng cùng key đã ghim lúc đặt cuộc gọi. Không thay hoặc gỡ key cùng lúc tắt pilot: dừng mở cuộc gọi mới trước, xác nhận các phiên cũ đã đóng, rồi mới thay/xóa key. Không thay key khi phiên còn chưa rõ. |
| `SPEAKING_OWNER_RETENTION` | `openai-standard-30d` | Dashboard cho thấy project dùng lưu giữ mặc định, hoặc chặt hơn. Lời đồng ý dựa trên mức mặc định. **Không** đặt `SPEAKING_ENDPOINT_ZDR_VERIFIED` hay `SPEAKING_PRIVACY_VERIFIED` cho thử nghiệm này. |
| `SPEAKING_OWNER_PER_DAY` | `1`–`3` | Owner chọn. |

Các binding sau đã có ở production: `OPENAI_ENABLED=true`, `OPENAI_API_KEY`, `HOUSEHOLD_GATE`, `PROFILE_COOKIE_SECRET`, `HOUSEHOLD_LIMITER`, Durable Object `SPEAKING_ROOM`. Migration 0058 thêm bảng permit và các cột nullable. Worker chỉ chấp nhận HTTP 201 cho scoped create. Trước khi gửi SDP về máy người dùng, sideband được xác thực bằng đúng key/project cho đúng session và phải phản hồi hai lệnh mới mute rồi unmute với đúng `client_event_id`; không dựa vào `session.started` phát lại. Nếu không chứng minh được quyền điều khiển, không trả SDP và vẫn thử đóng ID đã biết bằng đúng key. Đóng thành công cần `session.closed` khớp ID. Lượt verify thật phải ghi riêng bằng chứng project/key, kiểm tra fake transport không phải provider proof và kiểm tra một cuộc gọi hai chiều trên iPhone; chưa mở production.

Tài liệu OpenAI dùng làm căn cứ, đọc ngày 10/12/2026:

- [Voice WebRTC](https://developers.openai.com/api/docs/guides/voice-webrtc): `POST /v1/live/sessions` trả HTTP 201. Việc khởi tạo một phiên được tính 15 giây.
- [Server controls](https://developers.openai.com/api/docs/guides/voice-server-controls): server gửi `session.close` và nhận `session.closed`.
- [Your data](https://developers.openai.com/api/docs/guides/your-data):
  - `/v1/live/sessions` giữ nhật ký giám sát lạm dụng 30 ngày.
  - Trạng thái ứng dụng là "None, or 30 days if stored".
  - ZDR chỉ dùng được sau khi OpenAI duyệt trước.

## Thứ tự bật (owner duyệt từng bước)

1. Review và merge PR. CI phải xanh.
2. **Staging:**
   - Đặt các biến trên cho một hồ sơ QA người lớn trên staging. Không dùng dữ liệu trẻ em.
   - Chạy một cuộc gọi thật trên iPhone Safari để kiểm tra:
     - quyền mic;
     - loa ngoài hay loa trong;
     - nút "Bật loa" khi trình duyệt chặn tự phát;
     - khóa màn hình hoặc chuyển ứng dụng thì cuộc gọi kết thúc;
     - "Nối lại".
   - Cuộc gọi thật **tốn phí**: khoảng $0.05/phút khi hoạt động, cộng 15 giây khởi tạo cho mỗi phiên.
3. **Production:**
   - Sao lưu D1 theo quy trình phát hành.
   - Deploy từ checkout đã tag.
   - Đặt secrets bằng `wrangler secret put … --env production`.
4. **Kiểm tra sau khi bật:**
   - `/api/health` và AI Queue vẫn bình thường.
   - Hồ sơ khác thấy "Cuộc gọi đang tạm tắt".
   - Hồ sơ Vũ thấy ô nhập mật khẩu.
   - Sau một cuộc gọi, `speaking_calls.status='closed'` và D1 không có bản chép lời.
5. **Tắt khẩn cấp:** xóa secret `SPEAKING_OWNER_PILOT` hoặc đặt khác `true`. Route và Durable Object sẽ từ chối tạo phiên Live mới ngay. Cuộc gọi đang mở vẫn đóng được.

## Kiểm thử local (chỉ dữ liệu và kết nối giả)

```sh
node --experimental-strip-types --test tests/speaking-owner.test.mjs
npm run build && npx playwright test --config playwright.speaking-owner.config.mjs
```

Bản e2e chạy Worker thật ở local với fixture `E2E_SPEAKING`:

- Provider Live là bản giả, và mọi lời gọi tới `api.openai.com` đều bị chặn.
- Mic và peer trong trình duyệt là bản giả.
- `demo-adult` dùng mật khẩu demo local.
