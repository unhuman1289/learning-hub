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
  - `GET /api/speaking/owner` chỉ đọc `{codePending,remembered,rememberedUntil}`: trình duyệt này, trong phiên nhà này, còn mã đã gửi và chưa dùng. Khi Safari trên iPhone tải lại thẻ sau khi mở app Mail, ô nhập mã hiện lại mà không gửi thư mới. Không có mic hay kết nối nào trước khi bấm "Bắt đầu gọi"; ẩn trang khi đang mở hoặc đang gọi vẫn kết thúc cuộc gọi.
  - Cookie bị xóa khi chọn hồ sơ khác (kể cả chọn lại chính hồ sơ này), khi rời hồ sơ, khi bật hoặc tắt "Chế độ quản lý", hoặc khi bấm "Khóa lại".
  - Mỗi yêu cầu gửi hoặc nhập mã còn bị giới hạn bằng `HOUSEHOLD_LIMITER` (khóa `speaking-owner:<account>`). Thiếu limiter ngoài local thì trả 503 trước khi tạo mã.
  - Chọn hồ sơ, rời hồ sơ, bật/tắt "Chế độ quản lý" hoặc "Khóa lại" cũng vô hiệu mã đang chờ của trình duyệt này.
  - Mọi hồ sơ khác, và mọi deploy chưa cấu hình, đều nhận cùng câu trả lời 404.
- **"Xác minh một lần cho mọi máy": ghi danh tài khoản + đăng nhập riêng từng trình duyệt** (`lib/speaking/owner-device.ts`, migration `0061_speaking_owner_devices.sql` và `0062_speaking_owner_account.sql`). Owner chọn phương án này; không có passkey hay Face ID.
  - **Ghi danh** (`speaking_owner_enrollments`): mã email đầu tiên được xác minh ghi danh đúng tài khoản `SPEAKING_OWNER_ACCOUNT_ID`, hồ sơ, sổ và project, kèm một `generation`. Ghi danh **tự nó không mở gì**. Mã email được gửi kèm `generation` lúc bấm Gửi và chỉ được dùng (và chỉ ghi danh) khi `generation` đó vẫn hiện hành, trong cùng lệnh SQL; mã gửi trước "Đăng xuất trên mọi máy" hay trước một thay đổi điều kiện (kể cả khi đổi ngược lại) không bao giờ ghi danh được. Đăng xuất trên mọi máy cũng huỷ mã đang chờ.
  - **Đăng nhập trên trình duyệt** (`speaking_owner_devices`): chỉ tạo khi mã email được xác minh *trên chính trình duyệt đó* và người dùng **tự tick** "Ghi nhớ thiết bị này" (mặc định không tick; chỉ máy riêng). Cookie `lh_speaking_device`: token ngẫu nhiên 256 bit, `Path=/api; HttpOnly; SameSite=Strict; Secure`; D1 chỉ lưu HMAC của token cùng hồ sơ, tài khoản, project, hạn và `generation`. **Không giới hạn số trình duyệt** (hạn mức 3 là số cuộc gọi mỗi ngày); mỗi đăng nhập cần một mã email riêng (có giới hạn gửi), và mỗi lần đăng nhập mới xoá các dòng đã kết thúc hoặc đã hết hạn, không bao giờ xoá trình duyệt đang dùng.
  - **Không xác minh lại theo chu kỳ.** Đăng nhập tự gia hạn mỗi lần dùng, cả hạn trên server lẫn cookie (cùng token, `Max-Age` 180 ngày, dưới giới hạn 400 ngày của trình duyệt), không có hạn tổng: chỉ hết khi bỏ không 180 ngày. Trình duyệt đã đăng nhập không cần mã lại, kể cả cho từng cuộc gọi. Token không đổi khi gia hạn để một phản hồi bị mất không làm máy bị đăng xuất.
  - Trình duyệt đã đăng nhập **không mở cuộc gọi**. Nó chỉ gọi `resume` để lấy permit 15 phút. Permit chỉ được ghi trong cùng lệnh SQL khi đăng nhập còn mở và ghi danh còn đúng `generation`; xác minh bằng mã thì permit cần ghi danh còn đúng `generation`. Server vẫn kiểm cổng nhà, hồ sơ hiện tại, điều kiện chủ tài khoản và `HOUSEHOLD_LIMITER`; sau đó vẫn là hai ô đồng ý chưa tick và nút "Bắt đầu gọi".
  - **Không phải phiên Better Auth.** Ở chế độ cổng nhà, `/api/auth/*` trả 404 và trang đăng nhập chuyển về trang chủ, nên không trình duyệt nào có phiên Better Auth; tạo phiên Better Auth cho tài khoản admin sẽ được các trang OAuth/MCP chấp nhận (staging MCP dùng chung D1). Vì vậy đăng nhập bài Nói chỉ có giá trị cho bài Nói.
  - Một trình duyệt đăng xuất khi: bấm "Đăng xuất trên máy này" hoặc "Khóa lại"; chọn hồ sơ khác hoặc rời hồ sơ, bật/tắt "Chế độ quản lý" trên trình duyệt này; xác minh lại mà không tick ô; bỏ không 180 ngày; xoá dữ liệu trang.
  - **Mọi máy** đăng xuất (ghi danh sang `generation` mới, mọi đăng nhập và permit bị xoá, cuộc gọi đang mở được báo kết thúc) khi: bấm "Đăng xuất trên mọi máy" (cần permit của chính trình duyệt này; trình duyệt đã đăng nhập tự lấy permit trước); email, trạng thái xác minh, vai trò hoặc trạng thái của hồ sơ hay tài khoản đổi; `learner_settings.role` đổi; có liên kết `guardians` (trigger trong 0061 và 0062). Không gì tự ghi danh lại; lần sau cần mã email mới.
  - Đổi cấu hình pilot sang tài khoản, sổ hay project khác: đăng nhập cũ không hợp lệ cho cấu hình mới; ghi danh mới sang `generation` mới nên đổi ngược lại cũng không mở lại đăng nhập cũ.
  - Sau khi áp 0062, các trình duyệt đã "ghi nhớ" theo kiểu cũ (0061, không có `generation`) không còn dùng được: Vũ nhập mã email một lần trên mỗi máy riêng.
  - Hồ sơ khác, trình duyệt của người khác chọn hồ sơ Vũ (chưa đăng nhập), hay đăng nhập của tài khoản khác đều không lấy được permit. Log không có token, mã hay địa chỉ email.
  - Thu hồi khẩn cấp không cần deploy: `UPDATE speaking_owner_enrollments SET generation=generation+1, enrolled_at=NULL` (hoặc tắt `SPEAKING_OWNER_PILOT`).
- **Đồng ý cho từng cuộc gọi.** Nút bắt đầu chỉ mở khi người dùng tick hai ô riêng:
  - bật mic và gửi giọng nói tới OpenAI;
  - lưu giữ mặc định của OpenAI, tức nhật ký giám sát lạm dụng tối đa 30 ngày và **không phải ZDR**.

  Server từ chối lời gọi thiếu `ownerConsent` hoặc có `ownerConsent` khác `{microphone:true,retention:'openai-standard-30d'}`.
- **Không lưu ghi âm hay bản chép lời.**
  - Yêu cầu Live gửi `store:false`.
  - Phụ đề tạm chỉ nằm trong bộ nhớ của Durable Object.
  - D1 chỉ lưu metadata cuộc gọi và nhận xét ngắn. Phần này không đổi so với đường hiện có.
- **Giới hạn.**
  - Mỗi ngày Berlin có tối đa `min(SPEAKING_OWNER_PER_DAY, 3)` cuộc gọi. Mỗi cuộc gọi đã bắt đầu đều tính, kể cả khi nhà cung cấp lỗi sau đó.
  - Khi không mở được cuộc gọi mới, trang nói rõ lý do (`speakingBlockMessage`, `lib/speaking/contracts.ts`):
    - hết lượt: "Hôm nay đã dùng N/N lượt gọi. Lượt mới mở lại sau 00:00 giờ Berlin." (preflight `callBlocked.reason='quota'`, start trả 429);
    - cuộc gọi trước chưa đóng: "Cuộc gọi trước chưa đóng xong…" (`pending`, 409);
    - bài đã hoàn thành hoặc bước tùy chọn đang để sau (`completed`, `deferred`);
    - lỗi phía nhà cung cấp lúc tạo phiên: "Dịch vụ giọng nói chưa kết nối được (lỗi phía nhà cung cấp)…" (503 từ Durable Object);
    - chỉ khi pilot tắt, hồ sơ không đủ điều kiện hoặc là hồ sơ khác mới là "Cuộc gọi đang tạm tắt." (`off`). Hồ sơ khác không thấy số lượt.
  - Trước khi bật mic, trang hiện "Lượt gọi hôm nay: x/y". Sau khi lưu nhận xét có nút "Gọi lượt mới": về lại màn đồng ý (bỏ tick), mic vẫn tắt tới khi bấm "Bắt đầu gọi".
  - Mỗi cuộc gọi dài tối đa 5 phút và có tối đa 2 phiên kết nối.
  - "Nối lại" trong cùng cuộc gọi không hỏi lại mã, vì nó vẫn thuộc cuộc gọi đã được phép.

- **Hai kiểu bài Nói trong cùng loại Speak** (`lib/speaking/contracts.ts`):
  - *Nhập vai* (`mode` vắng hoặc `roleplay`): kịch bản do server chọn (thư viện, cộng đồng). Tình huống đổi lịch giữ cách chấm cũ (`assessesRescheduling`).
  - *Trò chuyện theo chủ đề* (`mode:'discussion'`, `assessmentVersion:1`): chủ đề do server chọn (cuối tuần, việc học ngôn ngữ) hoặc do planner đề xuất. Với đề xuất của planner, server chỉ giữ chữ của tiêu đề, tình huống và mục tiêu sau khi qua kiểm tra an toàn hiện có. Vai, tiêu chí và thời lượng luôn là khung server; trình duyệt không gửi chữ nào vào chỉ dẫn của Live.
  - Kiểm tra trò chuyện: một lượt hỏi của bạn gọi chỉ được tính khi provider có âm thanh cho nó và trình duyệt đã phát nó; câu trả lời của người học phải bắt đầu sau câu hỏi (de ≥ 3 từ, zh ≥ 4 chữ Hán). Cần ít nhất 3 lượt như vậy. Hỏi lại kiểu "Wie bitte?" được ghi là có hỗ trợ. Nhận xét nói rõ không chấm ngữ pháp hay phát âm.
  - Bài chỉ hoàn thành sau khi `speaking_calls.status='closed'` và bằng chứng đạt. Kịch bản không có cách chấm thì không có nút "Xong bài". JSON kịch bản cũ không đổi; điểm và bài đã hoàn thành không bị ghi lại.
- **Tạo bài Nói cho đúng sổ.** Bài được tạo bằng đường planner hiện có (`lib/ai-jobs/apply/language-plan.ts`): job kế hoạch ngôn ngữ hằng ngày hoặc yêu cầu từ sổ, khi kết quả planner có mục `call`. Server chọn kịch bản; planner chỉ quyết định có buổi Nói hay không. ID bài là `stableId('la_', job.id, skill)` và có ràng buộc UNIQUE, nên phát lại cùng kết quả không tạo bài trùng và không đổi job đã xong. Làn Nói chỉ mở khi `readySpeakingLocale` thấy đúng hồ sơ và đúng `SPEAKING_OWNER_SUBJECT_ID`; sổ khác nhận `call_unavailable`, và vào phòng gọi của sổ khác trả 404. Không cần SQL tay.
  - **Planner không bảo đảm có bài Nói.** Đường planner chỉ chạy cho sổ ngôn ngữ còn dùng job kế hoạch ngôn ngữ (`language_plan=1`). Sổ đã qua writer Goal (`GOAL_ASSIGNMENT_WRITER` có sổ này, `GOAL_ASSIGNMENT_DAILY_FROM_DAY` đang hiệu lực, `subjects.opening_protocol=1`, hoặc sổ đã có job `assignment_protocol=1`) không bao giờ nhận làn Nói từ planner. Với sổ ngôn ngữ cũ, có bài Nói hay không là do OpenAI chọn.
  - **Bài Nói đầu tiên, tất định** (`lib/speaking/first-speak.ts`, mặc định tắt). Khi `SPEAKING_OWNER_FIRST_SPEAK` bằng đúng `SPEAKING_OWNER_SUBJECT_ID`, nhịp cron 5 phút (ngoài khung 00:00) lưu một bài Nói cho đúng sổ đó, không gọi AI. Bài có job neo bình thường (`kind='plan'`, `purpose='daily'`, `trigger='on_demand'`, `status='succeeded'`; `outcome` ghi ID bài). ID job và ID bài cố định theo hồ sơ và sổ, nên mỗi sổ có tối đa một bài như vậy; chạy lại chỉ đọc bài đã lưu. Kịch bản do server chọn và có cách chấm. Điều kiện kiểm trong cùng lệnh ghi: sổ chưa từng có bài Nói; hôm đó không có job hằng ngày đang `queued`/`leased`, không có job Goal và không có bài chính đơn. Nếu Goal giữ lượt hôm nay thì chỉ ghi khi Goal không đủ điều kiện hôm nay (sau mốc 00:00 điều kiện này không mở lại trong ngày), nên không chiếm chỗ bài chính nào. Với planner ngôn ngữ cũ, các làn độc lập: bài Nói chỉ làm làn Nói thành `assigned_today`. Bài Nói chưa xong không chặn bài chính của ngày sau. Kết quả `day_taken` hoặc `regular_pending` nghĩa là sẽ thử lại ở nhịp sau, nên ngày lưu là **ngày Berlin đầu tiên còn trống chỗ**, không phải một ngày cố định. Nếu Vũ hoàn thành bài chính trước 00:00 mỗi ngày trên sổ Goal thì chưa có ngày trống.

## Biến cần đặt (Worker secrets, không commit)

| Biến | Giá trị | Bằng chứng cần có trước khi đặt |
|---|---|---|
| `SPEAKING_OWNER_PILOT` | `true` | Owner duyệt bật thử. |
| `SPEAKING_OWNER_PROFILE_ID` | `user.id` của hồ sơ Vũ | Truy vấn D1 chỉ đọc cho thấy hồ sơ đó `active` và hiển thị trong nhà (có trong `HOUSEHOLD_LEGACY_PROFILE_IDS` hoặc là `prf_…`), `learner_settings.role='adult'`, và không có dòng `guardians` nào. |
| `SPEAKING_OWNER_SUBJECT_ID` | `subjects.id` của sổ tiếng Đức của Vũ | Truy vấn chỉ đọc cho thấy sổ thuộc hồ sơ Vũ, `status='active'`, `learning_purpose='language'`, `target_language` là tiếng Đức. Cuộc gọi, bài Nói và làn Nói của planner chỉ mở cho đúng sổ này. |
| `SPEAKING_OWNER_FIRST_SPEAK` | đúng giá trị `SPEAKING_OWNER_SUBJECT_ID` (không đặt = tắt) | Chỉ đặt khi truy vấn chỉ đọc cho thấy sổ chưa có dòng `language_assignments` với `skill='speak'`. Giá trị khác ID sổ, kể cả `true`, đều tắt. Xóa secret sau khi đã thấy bài. |
| `SPEAKING_OWNER_ACCOUNT_ID` | `user.id` của tài khoản Hub có email đã xác minh | Truy vấn chỉ đọc cho thấy tài khoản có `email_verified=1`, `status='active'` và email là hộp thư Vũ dùng. Nếu hồ sơ Vũ chính là tài khoản cũ thì hai ID trùng nhau. Không cần mật khẩu. |
| `RESEND_API_KEY`, `EMAIL_FROM` | Giữ nguyên binding thư hiện có | Gửi thư thật chưa được kiểm tra; lượt staging đầu tiên phải xác nhận thư tới hộp thư Vũ. |
| `SPEAKING_OWNER_OPENAI_PROJECT` | `proj_…` | Dashboard OpenAI cho thấy khóa production thuộc project này, có quyền Live và project dùng đúng chế độ lưu giữ. Worker không suy ra project từ key và không ghi key vào dữ liệu. |
| `OPENAI_API_KEY` | Giữ nguyên khóa production hiện có | Không tạo hoặc sao chép khóa. Tạo, nối và đóng đều dùng cùng khóa đã ghim lúc đặt cuộc gọi. Tắt pilot bằng công tắc riêng, không thu hồi khóa dùng chung với bài Nghe và soạn bài. Không thay khóa khi phiên còn chưa rõ. |
| `SPEAKING_OWNER_RETENTION` | `openai-standard-30d` | Dashboard cho thấy project dùng lưu giữ mặc định, hoặc chặt hơn. Lời đồng ý dựa trên mức mặc định. **Không** đặt `SPEAKING_ENDPOINT_ZDR_VERIFIED` hay `SPEAKING_PRIVACY_VERIFIED` cho thử nghiệm này. |
| `SPEAKING_OWNER_PER_DAY` | `1`–`3` | Owner chọn. Giá trị lớn hơn vẫn bị chặn ở 3. |

**Nâng riêng pilot của Vũ lên 3 lượt/ngày** (cần owner duyệt đúng lệnh này cho production; chỉ đổi biến của đường thử riêng, không đổi đường cả nhà hay hồ sơ khác):

```sh
# Chỉ đọc: lượt hôm nay (ngày Berlin) của hồ sơ pilot.
npx wrangler d1 execute <DB> --env production --remote --command \
  "SELECT status,count(*) FROM speaking_calls WHERE learner_id='<SPEAKING_OWNER_PROFILE_ID>' AND learning_day='<YYYY-MM-DD>' GROUP BY status"
# Ghi (sau khi owner duyệt): nhập 3 khi được hỏi.
npx wrangler secret put SPEAKING_OWNER_PER_DAY --env production
```

`wrangler secret put` tạo ngay một phiên bản Worker mới với mã đang chạy; không cần deploy lại và không đổi migration. Hiệu lực từ request kế tiếp, kể cả trong cùng ngày Berlin (cuộc gọi đã có vẫn được tính). Hoàn tác: đặt lại `1`. Sau khi đổi: `/api/health` bình thường, hồ sơ Vũ thấy "Lượt gọi hôm nay: 1/3", hồ sơ khác vẫn "Cuộc gọi đang tạm tắt".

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
   - Áp migration `0058_speaking_owner_permits.sql`, `0059_speaking_owner_codes.sql`, `0060_goal_speaking.sql`, `0061_speaking_owner_devices.sql` và `0062_speaking_owner_account.sql` một cách tường minh (`wrangler d1 migrations apply … --env production --remote`), rồi kiểm tra danh sách migration.
   - Deploy từ checkout đã tag.
   - Đặt secrets bằng `wrangler secret put … --env production`.
4. **Kiểm tra sau khi bật:**
   - `/api/health` và AI Queue vẫn bình thường.
   - Hồ sơ khác thấy "Cuộc gọi đang tạm tắt".
   - Hồ sơ Vũ thấy nút "Gửi mã tới email" và nhận thư.
   - Sau một cuộc gọi, `speaking_calls.status='closed'` và D1 không có bản chép lời.
   - Nếu đặt `SPEAKING_OWNER_FIRST_SPEAK`: sau nhịp 5 phút đầu tiên còn trống chỗ, log Worker có `Owner first Speak saved.`; truy vấn chỉ đọc thấy đúng một job `dedupe_key LIKE '%:speaking-first:v1'` ở `succeeded` và một dòng `language_assignments` `skill='speak'` có `job_id` đó; bài hiện trong "Bài học hiện có" của sổ. Các bài, job và điểm khác không đổi.
   - **Bài Nói trong bài Goal theo lịch:** khi sổ đúng của Vũ dùng Goal (`GOAL_ASSIGNMENT_WRITER`), bật giọng đọc của sổ và không còn bài Nói hay cuộc gọi đang mở, job Goal 00:00 Berlin được đề nghị một bài Nói tùy chọn (đóng vai hoặc thảo luận chủ đề, tối đa 5 phút). Planner có thể trả `speaking: null`. `outcome.goalAssignment.speaking` tách `planned` (planner chọn gì) khỏi `assignmentId` (bài đã lưu thật). Lỗi phần Nói không làm mất bài viết. Hồ sơ khác, sổ khác hoặc sổ tắt giọng đọc không nhận đề nghị.
   - Job kế hoạch kế tiếp của sổ tiếng Đức có `outcome` ghi bài Nói (`language_assignments.skill='speak'`) chỉ khi planner chọn buổi Nói; nếu không, sổ vẫn bình thường và chưa có bài Nói. Các bài và điểm cũ không đổi.
5. **Tắt khẩn cấp:** xóa secret `SPEAKING_OWNER_PILOT` hoặc đặt khác `true`. Route và Durable Object sẽ từ chối tạo phiên Live mới ngay. Cuộc gọi đang mở vẫn đóng được.

## Kiểm thử local (chỉ dữ liệu và kết nối giả)

```sh
node --experimental-strip-types --test tests/speaking-owner.test.mjs tests/speaking-owner-code.test.mjs tests/speaking-first-speak.test.mjs
npm run build && npx playwright test --config playwright.speaking-owner.config.mjs
npx playwright test --config playwright.speaking-owner-mail.config.mjs   # Safari → Mail → Safari, Worker mới
```

Bản e2e chạy Worker thật ở local với fixture `E2E_SPEAKING`:

- Provider Live là bản giả, và mọi lời gọi tới `api.openai.com` đều bị chặn.
- Mic và peer trong trình duyệt là bản giả.
- Thư chứa mã được fixture giữ trong bộ nhớ; không gọi nhà cung cấp thư. Fixture chặn `api.openai.com` và `api.resend.com` trước khi app nạp.
