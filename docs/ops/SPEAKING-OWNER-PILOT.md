# Bài Nói thử riêng cho chủ tài khoản (owner-only pilot)

**Trạng thái:** code đã có, **chưa bật ở đâu**. Production giữ `SPEAKING_ENABLED=false` và không có biến `SPEAKING_OWNER_*`; khi đó mọi hồ sơ đều thấy "Cuộc gọi đang tạm tắt" như trước.

## Cách hoạt động

- **Tách khỏi đường cả nhà.** Đường cả nhà (`SPEAKING_ENABLED`, `SPEAKING_PRIVACY_VERIFIED`, `SPEAKING_ENDPOINT_ZDR_VERIFIED`) không đổi và vẫn tắt. Đường thử riêng chỉ có hiệu lực khi đường cả nhà tắt. Nó chỉ mở cho **một** hồ sơ có ID trùng chính xác `SPEAKING_OWNER_PROFILE_ID`.
- **Điều kiện người dùng.** Hồ sơ phải đang hiển thị trong nhà, `status='active'`, `learner_settings.role='adult'`, và không có dòng `guardians` nào trỏ tới hồ sơ hoặc tài khoản. Tài khoản Hub `SPEAKING_OWNER_ACCOUNT_ID` phải `active`, đã xác minh email và có địa chỉ email thật (không phải `@local.invalid`). Không cần mật khẩu. Các điều kiện này được đọc lại ở mỗi bước: xem bài, xác minh, bắt đầu, nối lại, và trong Durable Object trước mỗi lần tạo phiên Live.
- **Xác minh lại bằng mã một lần gửi qua email** (`lib/speaking/owner-code.ts`). Người nhận luôn là email đã xác minh của tài khoản `SPEAKING_OWNER_ACCOUNT_ID`, đọc từ D1; trình duyệt không gửi địa chỉ. Việc này không thêm trang đăng nhập, mật khẩu hay phiên Better Auth.
  - `POST /api/speaking/owner {action:'send'}` tạo 6 chữ số ngẫu nhiên (CSPRNG, đều), chỉ lưu HMAC của mã (khóa `PROFILE_COOKIE_SECRET`), gắn với phiên cổng nhà (Access token hoặc cookie `lh_house`), một nonce cookie `lh_speaking_code` của trình duyệt (`Path=/api/speaking/owner; HttpOnly; SameSite=Strict`), hồ sơ, tài khoản và project. Mã sống 10 phút. Gửi qua `sendAuthEmail` hiện có (`RESEND_API_KEY`, `EMAIL_FROM`).
  - Giới hạn gửi: cách nhau ít nhất 60 giây và tối đa 5 lần mỗi giờ; slot được giữ trong D1 trước khi gửi, nên gửi song song chỉ tạo một thư. Mã mới thay mã cũ. Gửi lỗi hoặc không chắc chắn thì mã bị vô hiệu và trả "Chưa gửi được mã"; lỗi của nhà cung cấp không được log hay trả về.
  - `POST /api/speaking/owner {action:'verify',code}` đếm lượt thử trước khi so (tối đa 5 lượt mỗi mã), so digest trong thời gian hằng, rồi dùng mã bằng một lệnh ghi có điều kiện; hai yêu cầu song song chỉ mở một permit. Sai, hết hạn, đã dùng, bị thay, khác trình duyệt hoặc khác phiên nhà đều nhận cùng câu trả lời. Mã và địa chỉ không bao giờ có trong response hay log.
  - Khi đúng, server đặt cookie ký `lh_speaking_owner`. Cookie sống 15 phút, có `Path=/api; HttpOnly; SameSite=Strict; Secure` và gắn với hồ sơ, tài khoản, project.
  - D1 giữ đúng một băm permit còn hiệu lực; mỗi cuộc gọi gắn với permit duy nhất. Khóa lại hoặc chuyển hồ sơ thu hồi permit ở server và yêu cầu room kết thúc; đóng thành công vẫn cần bằng chứng từ provider. Mỗi lần nối lại, xem phụ đề hay trả SDP answer đều kiểm lại permit.
  - Cookie bị xóa khi chọn hồ sơ khác (kể cả chọn lại chính hồ sơ này), khi rời hồ sơ, khi bật hoặc tắt "Chế độ quản lý", hoặc khi bấm "Khóa lại".
  - Mỗi yêu cầu gửi hoặc nhập mã còn bị giới hạn bằng `HOUSEHOLD_LIMITER` (khóa `speaking-owner:<account>`). Thiếu limiter ngoài local thì trả 503 trước khi tạo mã.
  - Chọn hồ sơ, rời hồ sơ, bật/tắt "Chế độ quản lý" hoặc "Khóa lại" cũng vô hiệu mã đang chờ của trình duyệt này.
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
  - "Nối lại" trong cùng cuộc gọi không hỏi lại mã, vì nó vẫn thuộc cuộc gọi đã được phép.

## Biến cần đặt (Worker secrets, không commit)

| Biến | Giá trị | Bằng chứng cần có trước khi đặt |
|---|---|---|
| `SPEAKING_OWNER_PILOT` | `true` | Owner duyệt bật thử. |
| `SPEAKING_OWNER_PROFILE_ID` | `user.id` của hồ sơ Vũ | Truy vấn D1 chỉ đọc cho thấy hồ sơ đó `active` và hiển thị trong nhà (có trong `HOUSEHOLD_LEGACY_PROFILE_IDS` hoặc là `prf_…`), `learner_settings.role='adult'`, và không có dòng `guardians` nào. |
| `SPEAKING_OWNER_ACCOUNT_ID` | `user.id` của tài khoản Hub có email đã xác minh | Truy vấn chỉ đọc cho thấy tài khoản có `email_verified=1`, `status='active'` và email là hộp thư Vũ dùng. Nếu hồ sơ Vũ chính là tài khoản cũ thì hai ID trùng nhau. Không cần mật khẩu. |
| `RESEND_API_KEY`, `EMAIL_FROM` | Giữ nguyên binding thư hiện có | Gửi thư thật chưa được kiểm tra; lượt staging đầu tiên phải xác nhận thư tới hộp thư Vũ. |
| `SPEAKING_OWNER_OPENAI_PROJECT` | `proj_…` | Dashboard OpenAI cho thấy khóa production thuộc project này, có quyền Live và project dùng đúng chế độ lưu giữ. Worker không suy ra project từ key và không ghi key vào dữ liệu. |
| `OPENAI_API_KEY` | Giữ nguyên khóa production hiện có | Không tạo hoặc sao chép khóa. Tạo, nối và đóng đều dùng cùng khóa đã ghim lúc đặt cuộc gọi. Tắt pilot bằng công tắc riêng, không thu hồi khóa dùng chung với bài Nghe và soạn bài. Không thay khóa khi phiên còn chưa rõ. |
| `SPEAKING_OWNER_RETENTION` | `openai-standard-30d` | Dashboard cho thấy project dùng lưu giữ mặc định, hoặc chặt hơn. Lời đồng ý dựa trên mức mặc định. **Không** đặt `SPEAKING_ENDPOINT_ZDR_VERIFIED` hay `SPEAKING_PRIVACY_VERIFIED` cho thử nghiệm này. |
| `SPEAKING_OWNER_PER_DAY` | `1`–`3` | Owner chọn. |

Các binding sau đã có ở production: `OPENAI_ENABLED=true`, `OPENAI_API_KEY`, `HOUSEHOLD_GATE`, `PROFILE_COOKIE_SECRET`, `HOUSEHOLD_LIMITER`, Durable Object `SPEAKING_ROOM`. Migration 0058 thêm bảng permit và các cột nullable; migration 0059 thêm bảng `speaking_owner_codes`. Worker chỉ chấp nhận HTTP 201 cho scoped create. Trước khi gửi SDP về máy người dùng, sideband được xác thực bằng đúng key/project cho đúng session và phải phản hồi hai lệnh mới mute rồi unmute với đúng `client_event_id`; không dựa vào `session.started` phát lại. Nếu không chứng minh được quyền điều khiển, không trả SDP và vẫn thử đóng ID đã biết bằng đúng key. Đóng thành công cần `session.closed` khớp ID. Lượt verify thật phải ghi riêng bằng chứng project/key, kiểm tra fake transport không phải provider proof và kiểm tra một cuộc gọi hai chiều trên iPhone; chưa mở production.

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
   - Hồ sơ Vũ thấy nút "Gửi mã tới email" và nhận thư.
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
- Thư chứa mã được fixture giữ trong bộ nhớ; không gọi nhà cung cấp thư. Fixture chặn `api.openai.com` và `api.resend.com` trước khi app nạp.
