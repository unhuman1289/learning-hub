# Giao bài theo mục tiêu

Job mới dùng chung gói bài, bản nháp, lượt nộp và điểm hiện có. Đường dẫn và hợp đồng của các bài đã giao tiếp tục hoạt động. Sổ mới chỉ mở sau khi job đầu tiên lưu bài xếp chỗ và lộ trình. Khi để trống `GOAL_ASSIGNMENT_WRITER`, sổ ngôn ngữ cũ vẫn xếp job v1. Các job và bài v2 đã lưu tiếp tục dùng hợp đồng v2.

## Kiểm tra local

- Chạy `npm run contracts:check`, `npm run test`, `npm run typecheck`, `npm run lint` và `npm run build` tại cùng một SHA.
- Chạy `node --experimental-strip-types --test tests/local/unified-transition.test.mjs` với Git object `a2cac898e5ecc8ad6be31b46d4eec13a3f9169d4` có sẵn. Test chỉ giải nén mã nguồn ở thư mục tạm, rồi chạy lịch cũ và hiển thị trạng thái bằng thành phần của trình duyệt cũ với phản hồi API mới.
- Chạy `npm run test:e2e -- --config playwright.goal.config.mjs` trên WebKit iPhone 13 và Chromium Pixel 7. Bộ test dùng hồ sơ demo và gửi kết quả giả lập qua job API v2 trên loopback.
- `tests/unified-assignment.test.mjs` kiểm tra snapshot từ `0049` và `0050`, khôi phục D1 hỗn hợp với bản nháp, điểm, phản đối và bước nói đã hoãn, rồi tiếp tục nộp bài. Các ca kiểm tra sai lệch bao gồm thiếu job hoặc biên nhận, sai tập câu, sai tham chiếu âm thanh và sửa kết quả đã soạn.

## Chuyển bản đọc và xử lý tương thích

1. Xác nhận đích, quyền truy cập và D1 từ checkout phát hành. Ghi mốc sao lưu riêng rồi khôi phục thử trên D1 cô lập. Đối chiếu trạng thái job, ID bài, thứ tự câu, băm biên nhận và các tham chiếu âm thanh. R2 cần có bản sao riêng. Đối chiếu khóa và dung lượng thực tế của từng tệp được tham chiếu.
2. Để trống `GOAL_ASSIGNMENT_WRITER`. Từ schema live 0049, áp dụng lần lượt `0050_language_journeys.sql` → `0051_goal_assignment.sql` → `0052_goal_writer_boundaries.sql` → `0053_speaking_self_declarations.sql` → `0054_source_scope.sql` trước khi thay Worker. `0051` dùng cột `journey_version` do `0050` thêm. `0054` thêm phạm vi tài liệu, được đọc ngay cả khi chưa bật writer; nếu chưa có 0054, không chuyển Worker. Áp dụng schema không tự bật Nói, Nghe hay giao bài mới. Kiểm tra sổ migration của đúng D1 trước khi chuyển Worker. `0052` khóa danh tính của lượt mở sổ theo hợp đồng đã lưu. Nó giữ nguyên ID và chuyển sang `cancelled` đối với lượt đặt chỗ sai hợp đồng còn nguyên trạng. Dừng chuyển đổi nếu phát hiện lượt sai hợp đồng đã thuê, đã gọi mô hình, hoặc đã ghi bài. Đọc trạng thái và biên nhận để xác định dữ liệu cần giữ.
3. Thay bản Worker phục vụ API, lịch đêm, lượt quét hồi phục và Queue bằng cùng một bản tương thích. Chờ hết lượt chạy của lịch và Queue cũ rồi xác nhận bằng số đếm theo hợp đồng và trạng thái, kể cả `prepared_daily_plans`. Nếu lịch cũ chạy trùng thời điểm, hàng rào D1 chặn việc giành lượt mở sổ. Lịch cũ có thể kết thúc lượt quét sớm khi gặp chỗ đã bị chặn. Lịch tương thích sẽ phục hồi những sổ còn chờ.
4. Xác nhận đường dẫn cũ, trạng thái với client đã lưu đệm, job v1 khi tắt cấu hình, và bản Worker tương thích dùng để quay lại. Hoàn tất QA trên thiết bị thật và trình duyệt trong Zalo hoặc Messenger. Điểm kiểm tra này giữ công tắc tạo bài mới tắt.

## Bật giao bài theo mục tiêu

Sau khi qua duyệt độc lập và được duyệt phát hành, chọn ngày hiệu lực Berlin và cấu hình đúng các sổ hiện hữu cần chuyển, ví dụ `{"fromDay":"2026-12-11","books":[{"learnerId":"HỒ_SƠ","subjectId":"SỔ"}]}` trong `GOAL_ASSIGNMENT_WRITER`. Dùng ID thật đã đối chiếu quyền sở hữu ở production, không đưa giá trị vào Git. Tối đa 30 sổ, mỗi sổ xuất hiện một lần. Chế độ này không bật sổ mới, sổ khác của cùng hồ sơ, hay Khám phá. Không trộn `books` với `learnerIds`; cấu hình trộn hoặc danh sách sổ lỗi không bật writer. Dạng `learnerIds` cũ vẫn áp dụng cho toàn hồ sơ và sổ mở sau này, không dùng cho phát hành giới hạn.

Với sổ cần Nghe, hoàn tất cấu hình và xác minh gói âm thanh trước khi bật đúng ID sổ. Sau mốc 00:00 Berlin, đối chiếu sổ được chọn, ID bài đã lưu, mục Nghe và hai tham chiếu âm thanh nếu yêu cầu có Nghe. Kiểm tra một sổ ngoài danh sách vẫn dùng luồng cũ; không suy ra giao bài từ báo chạy cron.

Job theo mục tiêu chỉ soạn bằng văn bản. Không bật thêm sổ vào danh sách TTS. Bằng chứng đọc hoặc viết mới yêu cầu mục tiêu luyện ngôn ngữ rõ ràng, tiêu chí chấm khớp kỹ năng và ngữ liệu mở hợp lệ khi đọc. Bài chuyên môn làm bằng tiếng Đức dùng tiêu chí chuyên môn. Dạng chưa từng được giao vẫn được xét theo thứ tự ưu tiên nếu phù hợp mục tiêu và có đủ ngữ liệu.

## Dừng ghi và phục hồi

Bỏ `GOAL_ASSIGNMENT_WRITER` và giữ bản Worker tương thích cùng các migration 0050–0054. Lịch giữ sổ đã dùng hợp đồng mới ở trạng thái chờ giao bài. Người học vẫn có thể mở, sửa, nộp bài và nhận điểm. Job đã xếp hoặc soạn tiếp tục theo hợp đồng đã lưu. Khi trạng thái ghi chưa rõ, đọc `GET /jobs/{id}` rồi đối chiếu ID bài và biên nhận trước khi thử lại.

Sau khi đã tạo sổ hoặc ghi job theo mục tiêu, bản Worker trước migration chỉ được dùng để kiểm tra trong môi trường cô lập. Bản dùng để quay lại phải tiếp tục đọc, chấm và xử lý các hợp đồng cùng dữ liệu đã lưu. Với khôi phục toàn bộ D1, cần chủ dự án phê duyệt và tạm dừng tất cả lượt ghi. Lấy bản sao cứu hộ riêng, khôi phục trên D1 cô lập, rồi đối chiếu và nối lại lượt nộp, điểm, yêu cầu và trạng thái hoãn phát sinh từ sau mốc sao lưu. Chuyển binding sau khi dữ liệu và R2 đã được đối chiếu và có đường quay lại bản cứu hộ.

## Nghe có sẵn cho sổ có mục tiêu kết hợp

`OPENAI_GOAL_LISTEN_BOOK_PINS` là cấu hình Worker riêng, mặc định không đặt. Nó chỉ cho phép nhận diện ngôn ngữ ngân hàng Nghe trong tối đa hai sổ đã được chủ hồ sơ duyệt, ngay cả khi mục tiêu kết hợp Nghe với kỹ năng khác. Không đưa tên, nội dung mục tiêu hay ID thật vào Git. Ví dụ minh họa (không nhúng vào hình thức gọi từ trình duyệt):

```json
{"version":1,"books":[{"learnerId":"synthetic-adult","subjectId":"synthetic-book","locale":"de-DE","revision":1,"goalHash":"d66c0436251b3099ec2e196ee6796ff59f9d1745eb34fdcc73814089fa5c9daaa"}]}
```

Đọc đúng cặp ID, phiên bản và dấu vân tay của mục tiêu hiện tại trong công cụ quản trị đã được phê duyệt. Tạo SHA-256 chữ thường từ UTF-8 của `JSON.stringify(goal.normalize('NFC'))`; không in mục tiêu ra log và không tự sửa mục tiêu hay phiên bản để khớp. Chỉ dùng `de-DE` hoặc `zh-CN`, một bản ghi cho mỗi ID sổ, JSON chuẩn có thể định dạng qua `JSON.stringify`. Nếu quyền duyệt, nội dung hoặc phiên bản thay đổi, bỏ pin cũ. Thiếu pin chỉ giữ ngữ pháp nhận diện cũ; pin sai/cũ/trùng không cấp quyền cho sổ được ghim. JSON sai cấu trúc tắt việc cấp Nghe mới cho mọi sổ cho tới khi sửa hoặc bỏ cấu hình.

Pin không bật writer, không thay thế hai allowlist, không vượt kiểm tra người lớn/giám hộ, TTS, quyền dùng tài liệu ngoài sổ hoặc kiểm tra đủ hai bản âm thanh riêng. Bài cũ không bị sửa. Nghe vẫn là bước tùy chọn: chỉ xác nhận giao Nghe khi bài lưu có mục `listen` và hai tham chiếu âm thanh xác minh; không suy ra từ trạng thái job thành công. Quyết định mở writer và giới hạn phạm vi là bước riêng.

### Explicit fixed Mandarin listening exercise

In an eligible Mandarin notebook use **Tự chọn**, enter exactly `Bài nghe mẫu tiếng Trung`, keep supplemental examples allowed, and submit once. Other wording continues to request ordinary authored lessons. This opt-in uses the already-reviewed `zh-cafe-v1` audio and its own fixed comprehension question/rubric, with no text authoring or speech provider call for lesson creation. Delivery is a new `extra` lesson; it does not edit existing assignments, drafts, or the roadmap. Normal notebook and source authorization, verified private audio pair, difficulty, and duplicate-question limits still apply. If the exercise cannot be saved, it fails rather than returning a text substitute. Verify the request's `resultLessonId`, one matching `listen` step, and both saved audio references in the job receipt; queued/in-job is not a delivery receipt.

Configure `GOAL_MANDARIN_CAFE_SKILL_PIN` privately only after reviewing a real active skill in this exact notebook for spoken Mandarin comprehension in the café exercise. The single JSON object has `version:1`, `learnerId`, `subjectId`, `skillId`, `skillKey`, and the skill row’s exact `updatedAt`. Never choose a writing skill or fall back to the first adaptive skill. If the association does not exist or is ambiguous, leave it off. A changed/retired row or a changed pin cannot save an in-flight exercise. Ordinary requests, Goal book pins, and daily assignments do not use this binding.

### Xin thêm bài nghe mẫu tiếng Đức

Trong sổ tiếng Đức đủ điều kiện, chọn **Tự chọn**, giữ quyền dùng tài liệu bổ sung, nhập đúng `Bài nghe mẫu tiếng Đức` và gửi một lần. Lượt này dùng cặp bản thu `de-bakery-v1` đã duyệt trong kho riêng. Queue giao một bài thêm gồm một câu nghe hiểu, không gọi nhà cung cấp để soạn hoặc tạo âm thanh. Bài chính, bài cũ và lịch giao bài được giữ nguyên. Câu hỏi hỏi số bánh khách lấy và người bán có chấp nhận thanh toán bằng thẻ hay không. Đáp án có trong lời thoại: «wir haben noch zwei», «Ich nehme beide. Kann ich mit Karte zahlen?» và «Ja, das geht.»

1. Sau khi xác minh trên staging và được duyệt phát hành, kiểm tra đúng sổ `de-DE` của chủ hồ sơ người lớn, không có giám hộ, đúng phạm vi Goal cho **bài thêm** và đúng cả hai allowlist Nghe. Quyền Nghe theo lịch chỉ áp dụng cho bài chính. Sổ mục tiêu kết hợp cần quyền Nghe bài thêm theo `OPENAI_GOAL_LISTEN_BOOK_PINS` còn hiệu lực. Nếu cần cấp quyền còn thiếu, dùng quy trình duyệt riêng và xét ảnh hưởng của pin chung tới lịch theo các mục bên trên và bên dưới.
2. Đối chiếu biên bản duyệt hai giọng với `GOAL_LISTEN_AUDIO_MANIFEST` và bản ghi R2/D1 hiện có theo [quy trình xác minh kho Nghe](GOAL-LISTEN-PROVISION.md). Dừng nếu thiếu hoặc lệch một bản thu. Nếu đã có kỹ năng nghe hiểu đang hoạt động và được chủ dự án duyệt, đặt `GOAL_GERMAN_BAKERY_SKILL_PIN` với `version:1`, `learnerId`, `subjectId`, `skillId`, `skillKey` và `updatedAt` của dòng đó.
   - Nếu sổ chưa có kỹ năng phù hợp, chủ dự án có thể cấp riêng `GOAL_GERMAN_BAKERY_SEED_PIN` qua Worker secret. Dùng một cặp ID đã xác minh, ví dụ `{"version":1,"learnerId":"synthetic-adult","subjectId":"synthetic-book"}`. Khi dùng pin này, để `GOAL_GERMAN_BAKERY_SKILL_PIN` chưa được cấu hình. Bất kỳ giá trị nào ở pin kỹ năng có sẵn đều chặn cơ chế gieo.
   - Giữ `OPENAI_ENABLED`, khóa API, binding `UPLOADS`, cả hai allowlist Nghe và quyền writer bài thêm. Sổ phải mặc định cho phép nguồn bổ sung, không chờ duyệt nguồn và đang bật giọng đọc. Với mục tiêu kết hợp, pin sổ Nghe vẫn phải khớp revision và mục tiêu hiện tại. Riêng pin gieo chỉ cấp quyền thêm kỹ năng chuẩn `de-listening-comprehension` cho yêu cầu mẫu này.
   - Queue kiểm tra cặp âm thanh đã duyệt trước khi gieo. Nếu ID hoặc key đã được dùng trong lịch sử, sổ đủ 120 kỹ năng hoặc có kế hoạch đang được xử lý cho sổ, lượt gieo dừng. Việc gieo giữ nguyên revision của sổ. Nếu lần lưu bài sau đó bị chặn, kỹ năng chuẩn đã thêm vẫn được giữ. Pin mới không cần migration thêm.
3. Sau khi gửi, đối chiếu `resultLessonId` với `outcome.extraLessonIds` và `goalAssignment.delivery.lessonId` của đúng job. Mở bài, kiểm tra `slot=extra`, bước `listen`, hai URL phát âm thanh và hai bộ đếm gọi nhà cung cấp bằng 0. So với trạng thái trước khi gửi để xác nhận bài chính và lịch. Nếu chưa rõ đã ghi hay chưa, đọc lại job cũ. Sau khi lượt đã kết thúc, có thể gỡ pin riêng của bài mẫu. Nếu phải quay lại code cũ, xử lý xong mọi yêu cầu mẫu tiếng Đức đã xếp hàng trước khi chuyển Worker.

### Lịch hằng ngày cho tất cả sổ đủ điều kiện

`GOAL_ASSIGNMENT_DAILY_FROM_DAY=YYYY-MM-DD` bật riêng writer theo mục tiêu cho lượt hằng ngày kể từ ngày Berlin đã chọn. Không thay `GOAL_ASSIGNMENT_WRITER` hiện hữu: lượt mở sổ, Khám phá và bài thêm vẫn giữ chính sách của chúng. Sổ mới được xét tự động sau khi mở; sổ lưu trữ, tạm dừng, chưa mở, hồ sơ không hoạt động và sổ cũ đang tắt lịch không được xếp. Sổ đã có bài chưa đủ điều kiện kết thúc sẽ tiếp tục bài cũ. Giữ nguyên lựa chọn nguồn riêng trong từng sổ, giới hạn công việc, và quyền Nghe/Nói đã cấu hình riêng.

Triển khai cùng bản đọc/ghi tương thích trước mốc 00:00 Berlin. Đọc biên nhận lịch ngày đầu, đếm theo sổ đủ điều kiện, chờ bài cũ, thiếu nguồn, đã lưu hoặc thất bại; không suy ra số bài từ việc cron đã chạy. Tắt lại bằng cách chỉ xóa `GOAL_ASSIGNMENT_DAILY_FROM_DAY` trên bản tương thích, giữ nguyên các cờ cũ và dữ liệu. Lượt đã xếp tiếp tục theo hợp đồng đã lưu; sổ đã có lịch Goal sẽ không tự sinh bài theo writer cũ. Bài thêm chỉ dùng chính sách writer riêng; tắt lịch không xóa hoặc sửa bất kỳ bài nào.

## Theo lịch: quyền Nghe không đổi sau một lần cập nhật tiến độ

`OPENAI_GOAL_LISTEN_DAILY_PINS` là quyền riêng chỉ cho lượt tự giao chính theo lịch, mặc định tắt. Sau khi áp dụng migration `0055_goal_listening_authority.sql` ở đúng D1 và phát hành bản code tương thích, quản trị viên có thể cấp chính xác tối đa hai sổ đã duyệt, tính gộp với danh sách ngoại lệ cũ (một sổ có ở cả hai danh sách vẫn chỉ tính một), ví dụ minh họa:

```json
{"version":1,"books":[{"learnerId":"synthetic-adult","subjectId":"synthetic-book","locale":"de-DE","goalHash":"d66c0436251b3099ec2e196ee6796ff59f9d1745eb34fdcc73814089fa5c9daaa","basis":{"epoch":0,"skillId":"sk_fixtureskill","skillKey":"listen-a2","skillUpdatedAt":"2026-12-10T00:00:00.000Z"}}]}
```

Dùng mã và dấu vân tay mục tiêu riêng đã được kiểm tra, thu hẹp đúng phạm vi người lớn đã duyệt; không lấy tên sổ thay ngôn ngữ khai báo. Đọc `subjects.goal_listen_epoch` và kiểm tra kỹ năng nghe hiểu đang hoạt động trong đúng sổ (ID, key, thời điểm cập nhật) trước khi ghi cấu hình. Không dùng kỹ năng Đọc/Viết làm đại diện. Không đưa dữ liệu thật vào Git. Không sửa sổ để vượt kiểm tra. Thông tin trong bảng kỹ năng, thời điểm cập nhật và kiểm tra liên kết đóng lại cơ hội nếu kỹ năng đã sửa, xóa hoặc ghép sổ.

Tăng revision khi soạn bài hoặc cập nhật tiến độ vẫn giữ epoch. Đổi nội dung/quyền nguồn, ngôn ngữ, chủ sổ hay điều kiện được SQL ghi nhận sẽ vô hiệu pin; đổi lại giá trị cũ không tự cấp lại. Từng job đã lease vẫn ràng buộc revision riêng, epoch và kỹ năng, không nâng quyền trong phiên đang chạy. Quyền này không tạo hoặc thúc một lượt trước khi sổ đến hạn, không cấp cho `:r1`, không dùng để gọi OpenAI tạo giọng, và không thay đổi luồng xin bài Nghe đã có. Không có bước nghe trong biên nhận thì không báo là đã giao Nghe. Quy tắc gỡ cấp quyền khẩn: bỏ pin mới và gỡ đúng sổ khỏi các allowlist hiện có nếu cũng cần tắt chế độ cũ; sau đó đối chiếu không còn lượt nhận cấp mới, không xóa bài cũ.

## Nghe mặc định cho sổ tiếng Đức đã được cấp quyền

Không có nút hay mục tiêu mới. Mục tiêu hiện có của sổ là đủ. Hai lớp được tách riêng:

- **Kỹ năng có sẵn.** Hub có một năng lực Nghe hiểu tiếng Đức do chủ dự án viết (`de-listening-comprehension`). Trong luồng hằng ngày, Queue gieo năng lực này khi một lượt Goal hằng ngày của sổ còn `queued` và chưa có kế hoạch nào khác đang chờ. Sổ phải khai báo `de-DE`, đang hoạt động, mức nhạy cảm thường, cho phép tài liệu bổ sung, không chờ duyệt nguồn và đang bật giọng đọc. Hồ sơ phải là người lớn, không có giám hộ. Gói âm thanh đã duyệt cho ngôn ngữ phải được cấu hình. Việc gieo chỉ thêm một dòng kỹ năng mới. Nó không sửa hoặc thay kỹ năng, bài chưa xong, câu trả lời hay điểm đã có. Nó dừng nếu mã hoặc key từng được dùng trong lịch sử, sổ đã đủ 120 kỹ năng, hoặc dòng cùng key đã bị sửa.
- **Quyền gửi dữ liệu và cấp âm thanh.** Quyền này vẫn chỉ đến từ cấu hình chính xác: `OPENAI_ENABLED`, khóa API, bucket và cả hai allowlist `OPENAI_GOAL_LISTEN_LEARNER_IDS`/`OPENAI_GOAL_LISTEN_SUBJECT_IDS`. Mỗi lượt đều kiểm tra lại người lớn/giám hộ, giọng đọc, độ nhạy cảm và phạm vi nguồn. Dòng kỹ năng không cấp quyền cho hồ sơ con, hồ sơ có giám hộ, sổ riêng tư hoặc sổ chỉ dùng tài liệu riêng. Thay đổi này không bật Nói hay micro: Gọi Bột vẫn theo `SPEAKING_ENABLED` và các cờ xác minh riêng.

Khi cả hai lớp đạt, lượt hằng ngày nhận Nghe theo mục tiêu hiện tại. Cơ sở bền (`epoch`, ID, key và thời điểm cập nhật của dòng kỹ năng) được đọc lại cho từng lượt. Lượt đã lease vẫn gắn với cơ sở đã niêm phong: sửa sổ sau khi lease thì lần lưu Nghe đó thất bại. Mục Nghe phải ghi bằng chứng vào đúng năng lực đã gieo.

Mặc định không áp dụng cho sổ đã có quyết định riêng. Sổ có mục tiêu Nghe thuần vẫn đi đường cũ. Sổ có tên trong `OPENAI_GOAL_LISTEN_BOOK_PINS` hoặc `OPENAI_GOAL_LISTEN_DAILY_PINS` dùng pin đó, kể cả khi pin đã cũ: pin cũ đóng Nghe, không chuyển sang mặc định. Pin sai cấu trúc đóng mọi sổ. Muốn dùng mặc định thì chủ dự án gỡ pin. Tiếng Trung và các ngôn ngữ khác chưa có năng lực được gieo, nên vẫn chỉ dùng các đường cũ.

Rà soát (`tests/goal-listen-apply.test.mjs`): với pin bền, những thay đổi sau **không** tăng `goal_listen_epoch`: gắn tài liệu Đọc từ Knowledge, tiến độ bài đọc (chỉ đổi revision), chuyển khuôn bài sang `reading` và đổi ưu tiên. Những thay đổi sau **có** làm pin cũ: đổi dạng câu trong `limits`, đổi tên sổ, trình độ, prompt của sổ hoặc ghi chú chương trình. Không có cơ chế tự gia hạn. Muốn cấp lại thì cần quyết định mới của chủ dự án.
