# Nhận xét phát âm (thử nghiệm) — pilot riêng của Vũ

Tính năng thử nghiệm trên đường owner pilot của Bài Nói ([SPEAKING-OWNER-PILOT.md](SPEAKING-OWNER-PILOT.md)). Sau một cuộc gọi đã đóng, người học có thể chủ động gửi **một** đoạn ngắn giọng của chính mình để nhận nhận xét về âm, trọng âm, ngữ điệu và nhịp nói. Kết quả bài Nói (chấm theo bản chép lời) và hạn mức cuộc gọi giữ nguyên.

## Vì sao là lần gửi riêng sau cuộc gọi

Theo tài liệu chính thức, phiên GPT-Live với `delegation:{type:'client'}` không gửi âm thanh cho lớp quyết định, Decisions chỉ nhận bản chép lời, còn Live chỉ trả lời bằng giọng. Vì vậy không có đường được tài liệu hoá nào để chấm âm thanh ngay trong phiên đang chạy. Đường được tài liệu hoá là Responses API với input âm thanh gốc:

| Điều cần | Nguồn chính thức (đọc ngày 12/12/2026) |
|---|---|
| `POST /v1/responses`, item `{"type":"input_audio","audio_url":"data:audio/wav;base64,…"}`; WAV `audio/wav` được hỗ trợ; tối đa 20 phút/bản ghi, 50 MiB inline | https://developers.openai.com/api/docs/guides/audio-understanding |
| "Only GPT-6.3 Astra currently supports audio" | như trên |
| `gpt-6.3-astra`: modality Audio; endpoint `v1/responses` | https://developers.openai.com/api/docs/models/gpt-6.3-astra |
| Khoảng 600 token ngữ cảnh/phút; tính phí 1.200 token input/phút | audio-understanding (như trên) |
| Nhật ký giám sát lạm dụng giữ tối đa 30 ngày theo mặc định; không phải ZDR | https://developers.openai.com/api/docs/guides/your-data |

**Chưa kiểm chứng:** nhà cung cấp có thực sự nhận request này với key và project production hay không. Không có lệnh gọi trả phí nào được chạy; lần thử đầu tiên là lần Vũ tự gửi sau khi phát hành.

## Luồng và ranh giới

1. **Đồng ý riêng.** Hồ sơ → Cài đặt cá nhân → Bài Nói → "Nhận xét phát âm (thử nghiệm)". Mục này chỉ hiện khi công tắc bật và Bài Nói đang bật. Nội dung thông báo nằm ở `lib/speaking/audio-feedback-notice.ts`, gồm: gửi riêng tới OpenAI sau cuộc gọi, lưu 30 ngày, không phải ZDR, Learning Hub không lưu bản ghi, là nhận xét thử nghiệm chứ không phải điểm thi, và mỗi cuộc gọi gửi một lần. Đồng ý cần permit của chính trình duyệt này; chọn hồ sơ thôi thì chưa đủ. Bản ghi đồng ý (`speaking_audio_consents`, chỉ thêm dòng) gắn với số revision đồng ý Bài Nói, nên bất kỳ thay đổi nào về Bài Nói đều làm nó hết hiệu lực: tắt, đồng ý lại, hoặc email/vai trò/người giám hộ thay đổi qua trigger của 0063. Đồng ý cũ của Bài Nói không bao giờ được dùng lại cho mục này.
2. **Trong cuộc gọi** (chỉ khi đồng ý đang hiệu lực lúc bấm Bắt đầu): trình duyệt đưa mic vào `ClipRecorder` (`lib/speaking/audio-clip.ts`), chỉ trong bộ nhớ trang:
   - Bỏ mọi khối âm thanh khi Bột đang nói hoặc vừa nói xong chưa tới 300 ms, khi mic tắt và khi trang bị ẩn.
   - Khối ngay trước lúc Bột bắt đầu nói cũng bị bỏ.
   - Chỉ giữ tiếng nói, cộng tối đa 400 ms khoảng lặng sau đó; tối đa 15 giây; định dạng PCM16 mono 16 kHz.
3. **Sau cuộc gọi:** màn hình kết quả có mục "Nhận xét phát âm (thử nghiệm)" nếu có ít nhất 2 giây tiếng nói rõ. Đoạn ghi chỉ được gửi khi người học bấm và xác nhận phần thông báo tóm tắt. Đoạn ghi bị xoá trong các trường hợp sau:
   - ngay trước khi gửi;
   - khi bấm "Xoá đoạn ghi" hoặc "Không gửi";
   - sau 10 phút;
   - khi trang bị ẩn hoặc rời trang, hoặc khi đổi hồ sơ;
   - khi bắt đầu cuộc gọi mới hoặc bấm "Gọi lượt mới";
   - khi Cài đặt Bài Nói thay đổi.
4. **Máy chủ** (`app/api/speaking/calls/[id]/audio-feedback/route.ts`) kiểm tra lại theo thứ tự:
   - đúng nguồn gửi (origin);
   - hồ sơ owner, và công tắc `SPEAKING_AUDIO_FEEDBACK` phải đúng bằng `SPEAKING_OWNER_PROFILE_ID` (các trường hợp khác đều trả về cùng một 404);
   - cuộc gọi owner của chính hồ sơ, đúng sổ;
   - permit hiện tại của trình duyệt;
   - cả hai đồng ý còn hiệu lực;
   - cuộc gọi đã `closed`;
   - còn trong hạn `deadline_at + 10 phút`;
   - key và project giống lúc mở cuộc gọi;
   - limiter;
   - thân request tối đa khoảng 640 KB;
   - WAV đúng định dạng, dài 2–15 giây.

   Sau đó máy chủ **giữ chỗ** một dòng `speaking_audio_feedback` (khoá chính là `call_id`) bằng đúng câu lệnh kiểm tra đồng ý, rồi mới gọi `gpt-6.3-astra` (`store:false`, JSON schema strict, timeout 40 giây). Từ chối trả lời khi gặp im lặng, âm kém, chồng giọng hoặc sai ngôn ngữ. Lỗi hoặc câu trả lời sai dạng được ghi là `failed`. Không có điểm số trong bất kỳ trường hợp nào.

   Các trường hợp đặc biệt:
   - Gửi lại, dù cùng hay khác request ID, chỉ trả về kết quả đã lưu; không gửi lần hai.
   - Đoạn ghi gần như im lặng: không gọi nhà cung cấp, kết quả là `abstained/no_learner_speech`.
   - Đồng ý bị rút trong lúc chờ: kết quả không được giữ (`failed`, `outcome` NULL).
   - Lượt giữ chỗ quá 90 giây chưa xong: chuyển sang `failed`, không thử lại.
5. **Lưu và log.** D1 chỉ lưu `status`, nhận xét ngắn đã rút ra (tóm tắt và tối đa 3 ghi chú), độ dài đoạn ghi và số token. Log Worker chỉ có kết quả, mã HTTP, độ dài và số token. Không bao giờ lưu hay log âm thanh, thân request hoặc response, nội dung nhận xét hay key. Không có queue.

Chi phí cho mỗi lần gửi (đoạn 15 giây): khoảng 300 token âm thanh, khoảng 700 token chỉ dẫn và tối đa 1.500 token output. Tổng dưới khoảng USD 0,07, tối đa 1 lần cho mỗi cuộc gọi, tối đa 3 cuộc gọi mỗi ngày.

## Phát hành (cần owner duyệt; không tự deploy)

Đang chạy production: `prod-20261212-1` = `43d69dc`, cũng là `origin/main` (kiểm tra ngày 12/12/2026). Ứng viên là các commit nằm ngay trên `43d69dc`, nên đưa vào `main` bằng fast-forward, không kéo theo thay đổi nào khác. `scripts/release.mjs` yêu cầu HEAD có đúng một tag `prod-YYYYMMDD-N` và nằm trong `origin/main`. Vì vậy cần đẩy lên `main` trước (do owner hoặc coordinator làm).

**Kiểm tra trước, không in giá trị bí mật nào:**

1. Trong checkout phát hành, `git rev-parse HEAD` phải đúng commit ứng viên đã review. Lệnh `git diff --name-only 43d69dc HEAD -- drizzle` chỉ được in ra `drizzle/0064_speaking_audio_feedback.sql`.
2. `node scripts/release.mjs prepare production` (chạy test, typecheck, lint, build và `d1 migrations list --remote`, chỉ đọc). Danh sách migration **chưa áp** phải có đúng một dòng là `0064_speaking_audio_feedback.sql`. Nếu thấy thêm migration khác thì dừng: lệnh apply sẽ áp tất cả migration đang chờ.
3. 0064 chỉ tạo hai bảng mới và một index. Không có `ALTER`, `DROP`, `UPDATE`, `DELETE` hay trigger nào. Mã cũ không đọc hai bảng này.

**Các bước:**

1. Sao lưu D1 production theo quy trình phát hành.
2. Áp migration: `npx wrangler d1 migrations apply DB --config wrangler.jsonc --env production --remote`, sau đó `… migrations list` phải không còn migration nào chờ. Lệnh deploy không tự áp migration.
3. Deploy từ checkout đã tag: `LEARNING_HUB_RELEASE=1 npm run deploy:production`. Khi chưa đặt công tắc, mọi thứ chạy như bản hiện tại:
   - `ownerCallState` không đọc hai bảng mới;
   - Cài đặt không hiện mục mới;
   - route trả 404.
4. Bật công tắc. Owner tự chạy trong terminal của mình: `npx wrangler secret put SPEAKING_AUDIO_FEEDBACK --env production`. Ở dấu nhắc ẩn, dán **cùng** ID hồ sơ đang dùng cho `SPEAKING_OWNER_PROFILE_ID`, lấy từ chỗ owner đang giữ giá trị đó. Không đưa giá trị vào tham số dòng lệnh, `echo`, log hay tin nhắn. Secret không đọc ngược ra được, nên không ai cần xem giá trị.
   - Nếu dán sai: tính năng vẫn tắt, mọi route trả 404. Như vậy là an toàn khi lỗi.
   - `wrangler secret put` tạo ngay một phiên bản Worker mới với mã đang chạy. Nếu lỡ đặt trước bước deploy thì mã cũ bỏ qua công tắc này.
   - Không cần secret mới nào khác: route dùng binding `OPENAI_API_KEY` sẵn có trong runtime.
5. Kiểm tra sau khi bật, không thay Vũ thử và không có lệnh gọi trả phí:
   - `/api/health` và AI Queue bình thường.
   - Hồ sơ khác không thấy gì mới.
   - Giá trị khớp mà không cần xem nó: hồ sơ Vũ (đang có permit, Bài Nói bật) thấy mục "Nhận xét phát âm (thử nghiệm)" trong Cài đặt Bài Nói, ở trạng thái tắt. Nói cách khác, `GET /api/speaking/owner` trả `audioFeedback` khác `null`. Nếu không thấy mục này nghĩa là giá trị chưa khớp: đặt lại theo bước 4.
   - Sau khi Vũ tự bật và tự gửi: đúng một dòng `speaking_audio_feedback` cho cuộc gọi đó, `status` thuộc `done|abstained|failed`, `outcome` không chứa âm thanh. Log có một dòng `speaking-audio-feedback` với `http` và số token. `speaking_history` của cuộc gọi đó không đổi.
   - Nếu `http` là 400 hoặc 404 từ nhà cung cấp: mô hình hoặc định dạng chưa được nhận với project này. Tắt công tắc và báo lại; không thử lại thay Vũ.

**Hoàn tác:**

1. Tắt tính năng: `npx wrangler secret delete SPEAKING_AUDIO_FEEDBACK --env production`. Có hiệu lực từ request kế tiếp, không cần deploy. Route trả 404, Cài đặt không hiện mục này, cuộc gọi mới không giữ đoạn ghi nào.
2. Nếu cần quay về mã cũ: deploy lại `prod-20261212-1` từ checkout phát hành. Làm bước 1 trước.
3. Giữ nguyên hai bảng của 0064, không cần migration ngược và không cần khôi phục D1. Mã cũ không đọc hai bảng này, còn trong đó chỉ có dòng đồng ý và nhận xét ngắn.
4. Dừng khẩn cấp toàn bộ Bài Nói vẫn theo [SPEAKING-OWNER-PILOT.md](SPEAKING-OWNER-PILOT.md).

## Kiểm thử (chỉ dữ liệu và kết nối giả)

```sh
node --experimental-strip-types --test tests/speaking-audio-feedback.test.mjs
npm run build && npx playwright test --config playwright.speaking-audio-feedback.config.mjs
```

Unit test chạy qua route thật với D1 SQLite và fetch giả, kiểm tra:
- đồng ý, permit, công tắc và đường 404 cho mọi trường hợp khác;
- hạn thời gian, định dạng và độ dài;
- mỗi cuộc gọi một lần (idempotent);
- im lặng, chồng giọng, lỗi và câu trả lời sai dạng;
- rút đồng ý giữa chừng;
- nội dung request gửi nhà cung cấp;
- không có âm thanh, key hay nội dung nhận xét trong D1 hay log.

E2E chạy Worker local với phòng Live tổng hợp, mic và peer giả, request nhận xét được trả lời ngay trong trình duyệt. Kịch bản: bật trong Cài đặt → gọi → xác nhận → kiểm tra WAV (mono 16 kHz, 2–15 giây) **không có khung 1 kHz** của "Bột". Một khung chỉ bị tính là Bột khi hơn một phần tư năng lượng của nó là âm 1 kHz đều (`tests/e2e/clip-frames.mjs`). Nhờ vậy vài mẫu tiếng người học bị cắt ở mép khối không bị tính nhầm là Bột. Bỏ cổng chặn Bột trong hook thì khoảng 160 khung bị lọt và test fail (đã thử ngày 12/12/2026 trên cả ba thiết bị: 158, 162 và 162 khung). `tests/speaking-clip-frames.test.mjs` kiểm tra phép đo này, kể cả đối chứng âm tính qua `ClipRecorder` thật. Test cũng kiểm tra trường hợp không xác nhận thì không gửi gì.

**Giới hạn đã biết: tiếng vọng trễ của Bột.** Cổng chặn dựa trên mức âm Bột đang phát (analyser trong trang), cộng thêm 300 ms đuôi. Nó không nhận ra *ai* đang nói. Tiếng của Bột lọt vào mic muộn hơn khoảng đó sẽ bị giữ như tiếng người học, ví dụ khi:
- loa Bluetooth có độ trễ lớn;
- phòng vang;
- Bột ngừng giữa lượt quá 300 ms.

Khối ScriptProcessor 85 ms làm biên an toàn thực tế còn ngắn hơn trên máy thật. Thử ngày 12/12/2026 qua hook thật, mic giả, Chrome desktop:

| Tiếng vọng kéo dài sau khi Bột ngừng | Khung Bột trong đoạn ghi |
|---|---|
| ≤ 250 ms | 0 |
| 400 ms | 5 |
| 700 ms | 17 |

Tiếng người học sau 500 ms ngắt vẫn được giữ (199–232 khung). Khử vọng của trình duyệt (`getUserMedia` mặc định) có thể giảm hiện tượng này nhưng không chứng minh được ai đang nói.

Nếu người học im lặng cả cuộc gọi, phần vọng lọt vào phải đạt tổng ít nhất 2 giây thì mới có đoạn ghi để gửi. Khi đó máy chủ không phân biệt được: việc từ chối trả lời chỉ dựa vào phán đoán của mô hình, không được bảo đảm.

Nếu cần bảo đảm đúng giọng người học, cách an toàn tối thiểu là một mẫu riêng do người học chủ động ghi sau cuộc gọi, khi Bột đã ngắt và không có gì đang phát. Cách này cần đổi mã và cần owner duyệt.

**Chưa kiểm chứng:**
- nhà cung cấp có thực sự nhận request không;
- chất lượng nhận xét trên giọng thật;
- thu âm qua ScriptProcessor trên thiết bị thật (Safari iPhone, Chrome Android);
- CPU thực tế của Worker khi giải mã đoạn 15 giây.

Không có đánh giá Astra đầy đủ trước khi tính năng chạy thật và được kiểm chứng.
