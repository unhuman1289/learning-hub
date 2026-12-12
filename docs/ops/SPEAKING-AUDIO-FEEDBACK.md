# Nhận xét phát âm (thử nghiệm) — pilot riêng của Vũ

## Gửi tự động theo đồng ý của hồ sơ, từ migration 0065

Người học đọc một thông báo trong Cài đặt Bài Nói. Khi cuộc gọi được xác nhận đã đóng, trang tự gửi tối đa một đoạn WAV 15 giây từ chính mic của lượt đó, nếu có đủ tiếng nói. Máy chủ xác nhận lại quyền gửi trong phản hồi kết thúc hoặc kiểm tra trạng thái. Khi đã rút quyền, phản hồi này yêu cầu trình duyệt xóa đoạn. Mỗi lượt có tối đa một lần xử lý. Đoạn âm thanh ở trong bộ nhớ của trang và request, rồi được bỏ. D1 chỉ giữ kết quả dẫn xuất, số liệu và trạng thái. Quyền của phiên mở cuộc gọi và revision đồng ý được kiểm tra trong cả lệnh giữ lượt và lệnh lưu nhận xét. Nội dung nhận xét chỉ đọc được sau khi đã ghi kết quả chính. Nếu phản hồi cho phép gửi và thao tác rút quyền xảy ra đồng thời, Hub kiểm tra lại trước khi đọc nội dung, trước khi chuyển tiếp và khi lưu. Yêu cầu đã đến OpenAI không thể thu hồi.

Bật bằng `SPEAKING_AUDIO_FEEDBACK=true` khi project và chế độ lưu giữ của cả hai API đã được xác nhận. Giá trị ID hồ sơ của pilot cũ không bật gửi tự động. Tắt riêng cờ này để dừng nhận đoạn mới. Kiểm tra mở rộng hồ sơ và hướng dẫn quay lui trong [runbook Bài Nói](SPEAKING-OWNER-PILOT.md).

Kiểm tra hồi quy với dữ liệu tổng hợp bằng `node --experimental-strip-types --test tests/speaking-profile.test.mjs`. Kết quả giả xác nhận luồng quyền và xử lý, còn chất lượng âm thanh và hành vi nhà cung cấp cần kiểm tra riêng khi được phê duyệt.

## Lịch sử gửi thủ công của pilot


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

1. **Đồng ý riêng.** Hồ sơ → Cài đặt cá nhân → Bài Nói → "Nhận xét phát âm (thử nghiệm)". Mục này chỉ hiện khi công tắc bật và Bài Nói đang bật. Nội dung thông báo nằm ở `lib/speaking/audio-feedback-notice.ts`, phiên bản `speaking-audio-feedback-v2`, gồm: gửi riêng tới OpenAI sau cuộc gọi, kèm thời điểm từng câu (chỉ là con số); không bảo đảm tách hết tiếng vọng của Bột hay tiếng người khác, nên hãy gọi ở nơi yên tĩnh, riêng tư; lưu 30 ngày, không phải ZDR, Learning Hub không lưu bản ghi, là nhận xét thử nghiệm chứ không phải điểm thi, và mỗi cuộc gọi gửi một lần. Đồng ý cần permit của chính trình duyệt này; chọn hồ sơ thôi thì chưa đủ. Bản ghi đồng ý (`speaking_audio_consents`, chỉ thêm dòng) gắn với số revision đồng ý Bài Nói, nên bất kỳ thay đổi nào về Bài Nói đều làm nó hết hiệu lực: tắt, đồng ý lại, hoặc email/vai trò/người giám hộ thay đổi qua trigger của 0063. Đồng ý cũ của Bài Nói không bao giờ được dùng lại cho mục này.
2. **Trong cuộc gọi** (chỉ khi đồng ý đang hiệu lực lúc bấm Bắt đầu): trình duyệt đưa mic vào `ClipRecorder` (`lib/speaking/audio-clip.ts`), chỉ trong bộ nhớ trang:
   - Bỏ mọi khối âm thanh khi Bột đang nói hoặc vừa nói xong chưa tới 300 ms, khi mic tắt và khi trang bị ẩn.
   - Khối ngay trước lúc Bột bắt đầu nói cũng bị bỏ.
   - Sau mỗi lượt Bột, không giữ gì cho tới khi mic yên được một khối (khoảng 85 ms). Tiếng vọng trễ của Bột nối liền với tiếng Bột, không có khoảng lặng, nên không bao giờ mở đầu một câu được giữ. Người học nói sau một chút ngắt vẫn được giữ, kể cả khi lặp đúng lời Bột.
   - Với mỗi câu được giữ, trang ghi hai con số: câu bắt đầu ở đâu trong đoạn ghi, và bắt đầu bao lâu sau khi Bột ngừng nói (`null` nếu Bột chưa nói trong cuộc gọi). Không có âm thanh hay lời của Bột trong đó.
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

   Sau đó máy chủ **giữ chỗ** một dòng `speaking_audio_feedback` (khoá chính là `call_id`) bằng đúng câu lệnh kiểm tra đồng ý, rồi mới gọi `gpt-6.3-astra` (`store:false`, JSON schema strict, timeout 40 giây). Thời điểm từng câu được gửi kèm trong **cùng** request, dưới dạng văn bản; không có request hay bản ghi thứ hai.

   Mô hình phải trả lời trường `speaker`:
   - `learner`: nhận xét như thường.
   - `learner_and_partner_echo`: nhận xét chỉ về phần chắc là giọng người học. Kết quả có cờ `partnerEcho`, và màn hình ghi rõ điều đó.
   - `partner_only`: lưu thành `abstained/no_learner_speech`.
   - `unclear`: lưu thành `abstained/unclear_speaker`.

   Máy chủ áp quy tắc này dù mô hình có viết nhận xét hay không. Chỉ dẫn yêu cầu nhận ra người nói **từ giọng, không từ lời**, vì người học có thể lặp đúng lời Bột, và yêu cầu không nhận xét khi còn nghi ngờ. Mô hình cũng không nhận xét khi gặp im lặng, âm kém, chồng giọng, sai ngôn ngữ hoặc không rõ người nói. Lỗi hoặc câu trả lời sai dạng được ghi là `failed`. Không có điểm số trong bất kỳ trường hợp nào.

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
- nội dung request gửi nhà cung cấp, gồm thời điểm từng câu dạng số và đúng một phần âm thanh;
- thời điểm sai dạng bị từ chối, và `speaker` khác `learner` trở thành không nhận xét;
- không có âm thanh, key hay nội dung nhận xét trong D1 hay log.

E2E chạy Worker local với phòng Live tổng hợp, mic và peer giả, request nhận xét được trả lời ngay trong trình duyệt. Kịch bản: bật trong Cài đặt → gọi → xác nhận → kiểm tra WAV (mono 16 kHz, 2–15 giây). Trong cuộc gọi:
- người học nói trước (âm 200 Hz);
- Bột nói 3,2 giây (âm 1 kHz, mức 0,3);
- tiếng vọng của Bột còn vào mic thêm 700 ms, liền mạch;
- người học im 500 ms, rồi nói **đúng lời Bột** (cùng âm 1 kHz, nhỏ hơn: 0,2).

Đoạn gửi đi phải:
- không có khung nào ở mức của Bột;
- vẫn giữ hơn 30 khung câu lặp lại của người học và hơn 30 khung 200 Hz;
- có thời điểm câu: câu đầu `null`, các câu sau Bột bắt đầu ít nhất 1 giây sau khi Bột ngừng.

Một khung chỉ bị tính là âm 1 kHz khi hơn một phần tư năng lượng của nó là âm đều (`tests/e2e/clip-frames.mjs`). Nhờ vậy vài mẫu bị cắt ở mép khối không bị tính nhầm.

Đối chứng âm tính (12/12/2026, cả ba thiết bị):
- bỏ quy tắc "chờ mic yên" thì 17, 21 và 22 khung vọng lọt vào và test fail;
- bỏ cổng chặn Bột trong hook thì 188, 196 và 196 khung lọt vào và test fail.

`tests/speaking-clip-frames.test.mjs` chạy cùng kịch bản qua `ClipRecorder` thật, với tiếng vọng dài 3–24 khối (0,25–2 giây) và các khoảng ngắt khác nhau. Không giữ khung vọng nào, câu lặp lại luôn được giữ, và nếu chỉ có Bột với tiếng vọng thì không có gì để gửi. Test cũng kiểm tra trường hợp không xác nhận thì không gửi gì.

**Giới hạn đã biết: ai đang nói.** Cách lọc dựa trên thời điểm, không nhận ra giọng. Nó gồm cổng chặn theo mức âm Bột trong trang, 300 ms đuôi, và quy tắc chờ mic yên sau lượt Bột. Trước quy tắc chờ mic yên, đo qua hook thật (mic giả, Chrome desktop):

| Tiếng vọng kéo dài sau khi Bột ngừng | Khung Bột trong đoạn ghi |
|---|---|
| ≤ 250 ms | 0 |
| 400 ms | 5 |
| 700 ms | 17 |

Với quy tắc chờ mic yên, tiếng vọng liền mạch dài tới 2 giây không lọt khung nào (unit test và e2e ở trên). Vẫn có thể lọt trong các trường hợp sau:
- tiếng vọng có khoảng lặng giữa chừng, ví dụ lời cuối của Bột vang lại sau một quãng ngắt;
- tiếng người khác trong phòng;
- người học nói chồng lên tiếng vọng mà không ngắt.

Phòng ồn liên tục, mic không bao giờ yên, thì không giữ được gì: an toàn, nhưng sẽ không có nhận xét. Khử vọng mặc định của trình duyệt không chứng minh được ai đang nói.

Những phần còn lại do mô hình phán đoán từ giọng, có kèm thời điểm từng câu. Phán đoán đó không được bảo đảm: mô hình có thể nhầm tiếng vọng là người học, hoặc ngược lại. Vì vậy:
- thông báo đồng ý (v2) nói rõ không bảo đảm tách hết, và đề nghị gọi ở nơi yên tĩnh, riêng tư;
- `partner_only` và `unclear` luôn thành không nhận xét;
- nhận xét có lẫn tiếng vọng được đánh dấu rõ.

Hiệu quả thật trên giọng thật chỉ biết được sau lần Vũ tự thử.

**Chưa kiểm chứng:**
- nhà cung cấp có thực sự nhận request không;
- chất lượng nhận xét trên giọng thật;
- thu âm qua ScriptProcessor trên thiết bị thật (Safari iPhone, Chrome Android);
- CPU thực tế của Worker khi giải mã đoạn 15 giây.

Không có đánh giá Astra đầy đủ trước khi tính năng chạy thật và được kiểm chứng.
