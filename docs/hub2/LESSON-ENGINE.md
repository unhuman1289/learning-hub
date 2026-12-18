# Phiên bản chấm bài 2

Đặt `LEARN_ENGINE_REV2_ENABLED=true` để cấp phiên bản 2 cho bài chính
văn bản mới đủ điều kiện. Mặc định tắt. Luồng thường và Goal dùng cùng
quy tắc chọn dạng câu theo khung học, giới hạn và nội dung của sổ. Luồng
theo kỹ năng ngôn ngữ hợp đồng 1 có thể cấp phiên bản 2 cho
Đọc và Viết khi không có câu ôn đến hạn trong kỹ năng đó. Kiểm thời
điểm Berlin, quyền sổ, nguồn đã mở, chọn kỹ năng và luyện từ lỗi tiếp
tục dùng quy trình Learn hiện có.

Bật riêng `LEARN_ENGINE_REV2_EXTRA_ENABLED=true` để cấp bài văn bản
qua Luyện thêm trong sổ đủ điều kiện xử lý phiên bản 2.
Cờ này mặc định tắt. Quyền cấp gắn với đúng lượt soạn, yêu cầu, sổ và phiên
bản của sổ. Hạn mức và lịch bài chính dùng quy trình sẵn có.

Speaking, Khám phá, hành trình ngôn ngữ có tình huống chung
(hợp đồng 2), sổ nhạy cảm, bài mở sổ và lượt sửa lỗi riêng vẫn dùng hợp
đồng cũ. Hành trình ngôn ngữ cần chốt thêm tình huống chung trước khi hỗ
trợ phiên bản này.

Learn dùng chung giao diện sổ, làm bài và xem điểm cho mọi hồ sơ. Trình
độ và cách soạn dựa trên mục tiêu, khung học, kỹ năng và dạng bài được cấp.
Quyền đọc bài và lưu nháp độc lập với quyền gửi ngữ cảnh hoặc câu trả lời
cho dịch vụ chấm. Cổng xử lý phiên bản 2 hiện dùng điều kiện đang có trong
máy chủ cho hồ sơ hoạt động với metadata nội bộ `adult`. Chủ dự án cần xác
minh thẩm quyền và phạm vi xử lý trước khi mở rộng ra ngoài điều kiện đó,
bao gồm dữ liệu được gửi, nơi xử lý, việc lưu và hiển thị trích dẫn nguyên
văn, thời hạn lưu và cách rút quyền. Liên kết giám hộ chỉ xác định quyền
truy cập trong Hub. Các hồ sơ ngoài phạm vi dùng hợp đồng hiện có và cùng
giao diện Learn.

Bật riêng `LEARN_ENGINE_REV2_LISTEN_ENABLED=true` để chốt phiên bản Nghe
cho bài đủ điều kiện đã chọn câu nghe qua quy tắc hiện hành. Cờ mặc định
tắt. Phạm vi gồm bài chính và bài thêm có quyền nghe, Goal với ngữ liệu
đã duyệt, và Nghe theo kỹ năng ngôn ngữ hợp đồng 1. Sổ thường và hồ sơ
người lớn đang hoạt động là điều kiện áp dụng. Số câu nghe, lịch, hạn mức
và lựa chọn ngữ liệu tiếp tục theo chính sách cấp bài đang dùng. Bài có
chính tả hoặc dạng câu chưa được hỗ trợ dùng bộ chấm tương thích.

Gói Nghe chốt lời thoại, ngôn ngữ, tốc độ, hai mã bản thu và tiêu chí của
câu đã giao. Bản chép mở sau khi đã nộp câu, hoặc theo lựa chọn thay âm
thanh bằng chữ. Mỗi lần nộp giữ số lượt nghe đã ghi cùng mức trợ giúp.
Câu chọn được so đáp án tại chỗ. Câu mở được đối chiếu bằng văn bản với
lời thoại đã chốt. Tiến bộ Nghe chỉ dùng câu có lượt phát hoàn tất do
trình duyệt ghi nhận và không dùng trợ giúp. Điểm và lịch sử làm bài vẫn
được lưu khi người học dùng bản chép hoặc trợ giúp.

Một giao dịch ghi gói bài, từng câu và dấu chốt. Khi ghi dấu chốt, SQLite
đối chiếu từng câu với gói bài. Sau đó đề, thứ tự, lựa chọn, đáp án, rubric,
phiếu học, bảng văn bản và nguồn đi kèm được giữ theo ID bài. Nháp và các
thao tác trợ giúp vẫn dùng kiểm tra đồng thời hiện có. Bài đã giao tiếp
tục dùng phiên bản ban đầu, kể cả bài còn trống trên máy chủ. Phạm vi này
chốt lúc giao và chưa hỗ trợ thay đề trước khi mở.

Mỗi lần nộp lưu câu trả lời, mức trợ giúp thực tế và lần làm ở `attempts`.
Phiên bản ở `submissions` và dấu chốt nối căn cứ đó với đề và tiêu chí.
Câu chọn so ID, câu đáp số so số hữu hạn trong sai số được giao và yêu cầu
đúng ký hiệu đơn vị nếu đề có đơn vị. Một đáp số dạng phân số được chấp
nhận khi biểu diễn cùng giá trị. Câu mở được chấm theo tiêu chí đã giao.
Mỗi tiêu chí dùng trích dẫn nguyên văn từ câu trả lời. Thiếu trích dẫn hợp
lệ khiến câu không chấm được và không tạo bằng chứng thành thạo. Lời phê
đã lưu đi cùng phiên bản chấm. Phản đối của phiên bản 2 chuyển cho người
duyệt theo luồng sẵn có.

| Phạm vi | Có trong phiên bản 2 | Chưa xác nhận hoặc ngoài phạm vi |
| --- | --- | --- |
| CEFR theo kỹ năng và cấp độ | Bài văn bản dùng mục tiêu và kỹ năng của sổ. Mẫu giả lập có đọc chi tiết A1, tương tác viết A2 và trung gian văn bản B1. Câu chọn dùng cho nhận biết, câu mở dùng cho sản phẩm người học tự viết. | Đối chiếu descriptor theo từng cấp và từng thang, các mức Pre-A1 và B2–C2, nghe, nói, phát âm, đánh giá đủ kỹ năng và chứng nhận CEFR. Các nhãn trong mẫu là mục tiêu minh họa. |
| Toán GDPT THCS và THPT | Mẫu giả lập lớp 7 Số và Đại số, lớp 9 Thống kê và Xác suất, lớp 11 Hình học và Đo lường. Có đáp số với đơn vị và rubric cho lập luận bằng chữ. | Độ phủ từng lớp và mạch, phép đổi đơn vị, tương đương đại số, chấm chứng minh hình thức, ảnh hoặc hình dựng. |
| Môn phổ thông khác | Mẫu KHTN lớp 7 về đo tốc độ và Sinh học lớp 10 về đọc dữ kiện tế bào. Có bảng văn bản và câu giải thích. | Thẩm định chuẩn đầu ra, toàn bộ chương trình THCS/THPT và rubric riêng theo môn. |
| AI chuyên sâu | Mẫu nhật ký tính giờ hư cấu, đọc số liệu và giải thích vì sao chưa đủ dữ kiện để quy nguyên nhân. | Độ phủ chương trình chuyên sâu và đánh giá từ hệ thống thật. |
| Giải trình tự người trong y khoa | Mẫu hoàn toàn giả lập về cách đọc chênh lệch độ phủ và QC, chỉ dùng số liệu tổng hợp. | Bài sổ nhạy cảm, dữ liệu người thật, diễn giải biến thể, khuyến cáo lâm sàng và thẩm định chuyên môn. |

Các dòng trong bảng mô tả phạm vi nội dung của fixture, dùng chung một
hợp đồng và một luồng ghi. Các ví dụ theo khung là mẫu tổng hợp, chưa
được đối chiếu chuẩn đầu ra của từng chương trình. Các bài đọc thật vẫn
phải có nguồn đã mở theo quy tắc hiện hành.

### Các mục tiêu còn cần đối chiếu

| Bậc | Đọc | Viết, tương tác viết và trung gian | Nghe, nói và tương tác nói |
| --- | --- | --- | --- |
| Pre-A1 | Nhận ra biển quen | Ghi tên hoặc số từ chỉ dẫn | Chưa có trong phiên bản này |
| A1 | Có fixture tìm giờ mở cửa | Điền tin nhắn ngắn chưa có fixture riêng | Chưa có trong phiên bản này |
| A2 | Tìm chi tiết trong lời hẹn | Có fixture trả lời lời nhắn giả lập | Chưa có trong phiên bản này |
| B1 | Đọc lý do và kết luận | Có fixture chuyển thông báo cho người đọc khác | Chưa có trong phiên bản này |
| B2 | Đối chiếu lập trường | Giải thích bảng và bảo vệ lựa chọn | Chưa có trong phiên bản này |
| C1 | Đánh giá sắc thái trong văn bản | Đổi văn phong theo người đọc và giữ ý nguồn | Chưa có trong phiên bản này |
| C2 | Phân biệt hàm ý và châm biếm | Tổng hợp nguồn có ngoại lệ | Chưa có trong phiên bản này |

Các mục không ghi fixture là ví dụ về đích cần đánh giá thêm. Các mức B2–C2
chưa có rubric theo bậc. Một câu trả lời cho tin nhắn giả lập chưa kiểm
được khả năng duy trì tương tác nhiều lượt.

| Lớp | Toán theo mạch | Môn khác theo mạch |
| --- | --- | --- |
| 6 | Số và Đại số · phân số cần fixture | KHTN · đo và đọc bảng cần fixture |
| 7 | Số và Đại số · có fixture tỉ lệ và đơn vị | KHTN · có fixture về tốc độ |
| 8 | Hình học · lập luận từ giả thiết cần fixture | Sử · có fixture phân biệt hai ghi chép hư cấu |
| 9 | Thống kê · có fixture đọc hai nhóm | Ngữ văn · dẫn chứng cho luận điểm cần fixture |
| 10 | Đại số · đồ thị cần fixture | Sinh học · có fixture về bảng quan sát tế bào |
| 11 | Hình học và Đo lường · có fixture so hai đoạn | Địa lí · so dữ kiện vùng cần fixture |
| 12 | Đại số và Giải tích · nhận xét cực trị cần fixture | GDKT&PL · có fixture phân biệt phương án và bằng chứng trong tình huống giả lập |

## Dừng cấp bài và khôi phục

Tắt `LEARN_ENGINE_REV2_ENABLED` để ngừng cấp bài chính phiên bản 2 và
`LEARN_ENGINE_REV2_EXTRA_ENABLED` để ngừng cấp bài thêm phiên bản 2.
Lượt soạn chưa giao phải lấy ngữ cảnh mới theo cấu hình hiện hành. Quyền
xử lý được kiểm lại khi cấp lease, đọc ngữ cảnh, giữ lượt gọi và ghi kết
quả. Bài đã giao tiếp tục dùng phiên bản đã chốt. Câu có đáp án xác định
vẫn được chấm tại chỗ. Câu mở đợi luồng xử lý hiện có khi quyền xử lý
chưa đủ, và bài đã nộp vẫn được lưu. Giữ migration
`0100` và chỉ đưa lưu lượng HTTP, bản dự phòng, cron và Queue tới Worker
đã xác minh có reader và bộ chấm tương thích. Kiểm tra cấu hình định tuyến
và việc dừng Worker cũ trước khi bật cấp bài. Khi đã giao bài phiên bản 2,
rollback là quay về phiên bản tương thích với chế độ cấp bài đã tắt.
Khi đã cấp cho sổ thường hoặc Đọc/Viết hợp đồng 1, Worker dự phòng phải
hiểu dấu chốt của bài không có Goal. Worker chỉ hỗ trợ dấu chốt Goal
không đủ để khôi phục những bài đó. Nếu phiên bản tương thích chưa sẵn sàng, dừng phục vụ Learn và giữ hàng đợi cho đến
khi khôi phục Worker tương thích. Tạm dừng riêng hàng đợi hoặc thao tác ghi
không bảo vệ đường đọc. Cơ sở dữ liệu từ chối câu lệnh nộp và ghi điểm của
writer cũ đối với bài đã chốt. Không hạ migration khi còn dữ liệu phiên
bản 2. Bản khôi phục phải có dấu chốt, lần nộp và phiên bản trên điểm.

Với Nghe, áp dụng `0101_lesson_engine_listening.sql` và đưa reader,
cron, Queue và grader có hỗ trợ phiên bản Nghe vào phục vụ khi cờ cấp
bài còn tắt. Sau khi xác minh bản sao dữ liệu và khôi phục cả hai bản
thu, mới cân nhắc bật cho phạm vi Nghe hiện có. Runner chấm cần khai
báo `lesson-engine-listening-v1`. Khi dừng cấp, tắt
`LEARN_ENGINE_REV2_LISTEN_ENABLED`, giữ migration và các bản thu đã
chốt. Dùng Worker tương thích để tiếp tục đọc, nộp và chấm các bài đã
giao. SQL từ chối lượt nộp và điểm từ writer cũ thiếu phiên bản Nghe.

Số lượt phát và loại ngữ liệu đã dùng được lưu để tính tiến bộ trên máy
chủ. Bộ chấm nhận lời thoại trong phạm vi đã được phép của dạng câu đó
cùng câu trả lời, mức trợ giúp và tiêu chí đã giao. Bài nghe xin thêm cần
do chủ sổ gửi và gắn đúng lượt soạn, sổ và chế độ yêu cầu.

Khi khôi phục, đối chiếu mã từng giọng với lời thoại và cấu hình giọng
của lượt soạn. Với Goal, cung cấp bản manifest đã duyệt tương ứng qua
`--goal-listening-manifest` và các bản thu từ kho đích qua
`--listening-audio-dir` khi chạy `restore-drill.mjs` hoặc
`restore-export.mjs`. Có thể truyền nhiều manifest đã duyệt cho các
lượt khác nhau. Mỗi bản thu phải có đúng số byte, thời lượng và SHA-256
trong manifest đã chốt. Kiểm tra kho đích trước khi mở lại đường đọc.

Với bài Nghe không thuộc Goal, migration `0102_audio_content_receipts.sql`
lưu SHA-256 của byte từ lượt tải lên đã được cấp quyền. Trước khi gắn bản
thu vào bài mới, Worker đọc lại tệp từ kho đích và đối chiếu SHA-256.
Khi khôi phục bản sao trước `0102`, dùng `--listening-audio-digests` với
bảng mã bản thu và SHA-256 đã lưu từ nguồn tin cậy, cùng với các tệp lấy
từ kho đích. Bản thu cũ tiếp tục phát theo quyền hiện hành. Chỉ bài mới
cần biên nhận để gắn bản thu vào gói bài đã chốt.

### Thứ tự chuyển phiên bản trên staging

1. Sau khi chủ hệ thống cho phép thao tác staging, xác nhận build theo SHA
   đã kiểm thử, D1 và Worker `learning-hub-staging`, Queue
   `learning-hub-ai-staging`, kho staging và các binding HTTP, cron, Queue,
   automation, runner và phòng Nói. Giữ cả ba cờ Learn ở trên và
   `SPEAKING_RUBRIC_V2_ENABLED` ở trạng thái tắt. Giữ nguyên quyền và
   đồng ý hiện hành.
2. Tạm dừng giao việc mới. Sao lưu D1 và các tệp liên quan, diễn tập khôi
   phục bằng dữ liệu giả lập, rồi áp dụng các migration bổ sung còn thiếu
   trên staging sau khi được duyệt. Giữ các migration khi quay lại bản dự phòng.
3. Cho lượt đang xử lý hoàn tất hoặc đợi lease hết hạn rồi kiểm tra
   token và kết quả chuẩn bị đã bị vô hiệu hóa. Giữ phòng Nói đã bắt đầu đến
   khi có kết quả hoặc xác nhận bản dự phòng có thể tiếp tục từ hồ sơ đang
   lưu. Đưa mọi điểm vào của đường ghi và đọc sang Worker tương thích.
   Xác minh đường ghi cũ đã rời định tuyến trước khi xét cấp bài mới.
4. Khi cờ vẫn tắt, dùng dữ liệu giả lập để kiểm tra bài đã chốt còn đọc,
   nộp và chấm được, yêu cầu lặp giữ đúng kết quả, lượt Nói đã bắt đầu tiếp
   tục được và kho đích có đúng byte. Dùng bản dự phòng đã qua cùng kiểm
   tra. Dừng tại đây để chủ hệ thống duyệt riêng việc kích hoạt. Production
   nằm ngoài quy trình này.

Rubric đầy đủ nằm trong gói bài đã chốt. Bản chiếu câu dùng cho reader
không lưu rubric của bài phiên bản 2. Giải quyết phản đối bằng điểm mới
cùng phiên bản với lần nộp, liên kết điểm cũ sang điểm mới. Xóa câu trả lời,
lần nộp hay điểm của bài đã chốt chỉ được commit trong cùng giao dịch
xóa bài sở hữu và các phụ thuộc. Việc này chỉ dành cho thao tác bảo trì
đã có quyền xóa dữ liệu. Kiểm tra khóa ngoại và giữ cơ sở dữ liệu trong
một giao dịch từ lúc dọn phụ thuộc đến lúc xóa bài.
