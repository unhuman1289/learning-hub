# Nhận xét giọng nói

## Nhận xét toàn bộ phần mic dùng được của lượt gọi

Mốc production được bàn giao cho thay đổi này là `prod-20261212-3` tại `ba9f17ac51bb44005f4a863b71384fbea55f3b73`. Tại mốc đó audio 15 giây đã được bật cho Vũ và chưa có kết quả thật được xác minh. Thay đổi này dùng lại schema 0065 và yêu cầu một lần đồng ý mới trong Cài đặt Bài Nói. Xác minh email và phiên cá nhân còn hiệu lực được dùng lại. Cuộc gọi ở phiên bản 15 giây có thể hoàn tất phần chính theo quyền cũ, nhưng không đủ quyền gửi audio qua đường mới. Chỉ hồ sơ khớp với `SPEAKING_OWNER_PROFILE_ID` đã cấu hình được gửi audio hậu kỳ khi `SPEAKING_AUDIO_FEEDBACK=true`. Các điều kiện về người lớn, sổ đủ điều kiện, phiên cá nhân, project, lưu giữ, thu hồi và hạn mức vẫn áp dụng.

Khi máy chủ xác nhận cuộc gọi đã đóng, trang tự gửi một lần toàn bộ phần mic dùng được của lượt gọi tối đa 5 phút. Trang dùng chính mic đang gọi với khả năng khử vọng và giảm ồn của trình duyệt. Trang bỏ phần biết có tiếng Bột, đoạn sát lượt Bột, lúc tắt mic, ngắt mạng và phần im lặng kéo dài. Trang dừng và bỏ bản tạm khi bị ẩn. Các khoảng ngắt tới khoảng một giây trong phần giữ lại được giữ trên WAV. Mỗi đoạn có mốc gốc trong cuộc gọi, mốc trong WAV và độ trễ sau Bột, để khoảng bị bỏ không bị hiểu như nhịp nói thực. Tiếng vọng tách quãng, tiếng người khác và tiếng nền vẫn có thể lọt vào. Khi không xác định đủ rõ giọng người học, hệ thống bỏ nhận xét. Màn hình hiển thị độ dài cửa sổ cuộc gọi, phần đã gửi và phần bị bỏ. Phần gửi có thể gồm khoảng nghỉ và âm thanh lẫn vào.

Máy chủ kiểm tra lại quyền trước khi đọc, giữ lượt, chuyển tiếp và lưu. Âm thanh chỉ ở bộ nhớ của trình duyệt và request, không ghi vào hàng đợi hay kho lưu trữ. D1 lưu số đo tổng, trạng thái và nhận xét dẫn xuất. Nhận xét chỉ hiện sau kết quả chính và không đổi điểm. Dừng gửi bằng cách tắt công tắc audio. Rút quyền sau khi OpenAI đã nhận yêu cầu không thu hồi được dữ liệu đã gửi.

### Ngân sách và kiểm tra trước khi phát hành

- PCM16 mono 16 kHz trong 300 giây tối đa 9.600.044 byte gồm header WAV. Gói nhị phân trình duyệt tối đa 9.840.340 byte kể cả mốc thời gian và header gói. Trình duyệt dùng một buffer WAV và tối đa một bản sao khi đóng gói để gửi, tổng dưới 20 MB cho hai phần đó, chưa tính bộ nhớ của hệ điều hành hoặc mạng. Một yêu cầu Responses chứa tối đa 12.800.060 byte base64 cho audio, cộng metadata và JSON. Không nén, giảm tốc độ phát hay lấy mẫu đầu cuộc gọi.
- Máy chủ cho đọc gói tối đa 180 giây, khoảng 0,44 Mbit/s ở kích thước tối đa trước chi phí giao thức. Sau đó Responses có tối đa 60 giây. Giữ 90 giây cho lượt đã claim bị kẹt và 10 phút kể từ hạn kết thúc của cuộc gọi để nhận yêu cầu. Mỗi cuộc gọi có một lần chuyển tiếp, không thử lại.
- Ước tính từ 1.200 token đầu vào bị tính phí mỗi phút trong tài liệu ở dưới, trần audio khoảng 6.000 token mỗi lượt, khoảng 18.000 trên tối đa ba lượt mỗi ngày Berlin. Cộng chỉ dẫn, mốc thời gian và tối đa 1.500 token đầu ra mỗi lượt. Tính tiền theo giá thực tế của project. Chưa đo phí, độ trễ nhà cung cấp, CPU Worker production hoặc mức RAM thực tế trên điện thoại.
- Dùng fixture tổng hợp cho đường 5 phút, tiếng vọng, xác nhận mới, rút quyền, giới hạn gói và kết quả chính. Trước khi phát hành hoặc bật audio, cần duyệt riêng và xác nhận binding hồ sơ Vũ, quyền/giữ dữ liệu trên project, ngân sách Worker với gói lớn và máy điện thoại thật. Khi được phép gọi thật, kiểm tra một lượt được duyệt đủ dài, đọc lại kết quả chính cùng nhận xét hoặc lý do bỏ nhận xét. Nếu cần quay lui, tắt audio trước và giữ tắt khi chuyển về mã cũ để tránh gửi theo đường 15 giây. Không đổi schema chỉ để quay lui mã.

## Lịch sử gửi thủ công của pilot

> Phần dưới chỉ giải thích pilot 0064 và các kiểm thử của giai đoạn đó. Hướng dẫn cũ dùng ID hồ sơ cho `SPEAKING_AUDIO_FEEDBACK`, áp 0064 và quay về `prod-20261212-1` tại `43d69dc` đã được thay thế. Không chạy lại các bước đó cho 0065.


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

**Bằng chứng ở thời điểm ghi chú pilot:** chưa xác minh nhà cung cấp chấp nhận request với key và project production. Khi đó chưa có lượt gọi trả phí.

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

## Kiểm thử của pilot gửi thủ công (dữ liệu và kết nối giả)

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
