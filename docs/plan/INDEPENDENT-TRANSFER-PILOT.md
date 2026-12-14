# Pilot kiểm tra tự vận dụng

## Luồng MTB tại bản gốc

Bản gốc `25436f05f56fb6564dd16bcc9882bfd8013122b3` có một nhóm tình huống QC giả lập được cố định trong `lib/ai-jobs/error-revisit-cases.ts`. Nhóm này dạy cách đọc riêng độ sâu, kiểm mã mẫu và đối chứng. Điều kiện gồm đúng phạm vi sổ `MTB QC`, lỗi đã xác nhận từ hai ngày Berlin, cùng kỹ năng, lượt đầu tự làm và sổ đủ điều kiện nhận bài chính. Một câu ở cuối phần tự làm có thể đổi dữ kiện từ tình huống đã chuẩn bị. Câu mới phải khác câu cũ, dùng đúng bộ tiêu chí, không có gợi ý hay tệp đính kèm. Câu bị trùng, mẫu hết hoặc bằng chứng thay đổi có thể quay về bài luyện. Biên nhận và bài được ghi cùng giao dịch. API giữ lời giải và khóa tutor trong toàn bài đến khi câu độc lập có điểm. Sau một câu đúng tự làm, lịch hiện có còn chờ tối thiểu năm ngày trước một lần kiểm tra tiếp theo. Chỉ mục có biên nhận mới tính duy trì trong bài MTB đã nhắm lỗi.

Đây là kiểm tra mã nguồn và dữ liệu giả lập tại SHA đã giao. Bằng chứng trên không xác nhận ai đã làm bài hoặc đạt kỹ năng ở môi trường thật.

## Phạm vi thử

| Nhóm | Kỹ năng và cách đổi dữ kiện | Đáp án có kết quả đúng nhưng căn cứ sai |
| --- | --- | --- |
| Kiểm chứng đầu ra agent | Đối chiếu mã lượt và đầu ra đọc lại được. Đổi mã có khớp hay không, hoặc đổi số mục đã lưu. Các tác vụ đều là báo cáo giả lập. | “Có, vì hệ thống báo đã chạy xong” ở ca có đủ sáu dòng. Cho điểm kết luận và 0 điểm căn cứ. |
| So sánh phân số lớp 7 | So sánh phân số dương khác mẫu. Đổi số liệu để bên có tử lớn hơn có thể thắng hoặc thua. | “Nam đi xa hơn vì 7 lớn hơn 5” khi so 7/10 với 5/8. Cho điểm thứ tự và 0 điểm lập luận. |

Hai nhóm yêu cầu đúng phạm vi `custom`, đúng trình độ, nội dung thường, và đúng mẫu lỗi đã xác nhận. Mỗi kết luận gắn cùng ID kỹ năng của bằng chứng cũ. Hub đợi ít nhất năm ngày Berlin sau lỗi mới nhất trước khi giao câu thử. Câu thử giữ dạng tự viết, có hai tiêu chí một điểm. Writer tính lại kết quả từ điểm tiêu chí, nên một điểm vẫn là `partial` ngay cả khi payload báo `correct`. Phiếu học chỉ dẫn quy tắc chung. Tiêu chí có căn cứ cụ thể, gợi ý cho câu thử, lời giải và trợ giúp từ tutor không xuất hiện trước khi câu có điểm.

Từ lượt đầu đúng và tự làm, phải quan sát lượt đúng tự làm trên câu khác trong cùng nhóm sau ít nhất năm ngày mới ghi nhận duy trì mức 2 từ nhóm đó. Bài luyện thay thế và các câu luyện cùng bài vẫn có thể nhận điểm. Chúng không thêm bằng chứng vào trạng thái kỹ năng, mẫu lỗi hoặc duy trì của pilot. Hub bỏ đề xuất AI về thành thạo, lịch ôn và giải quyết mẫu lỗi từ những bài này. Kết quả giao có tên nhóm khi có biên nhận thật. Hết câu mới hoặc thiếu câu luyện dự phòng thì planner trở về luồng thường ngay từ lúc chọn đích.

`INDEPENDENT_TRANSFER_PILOT` mặc định tắt. Điều kiện của Goal Assignment, phạm vi sổ, bằng chứng và giới hạn hiện có vẫn được kiểm tra. Nếu công tắc tắt giữa lúc soạn và lúc ghi, writer hủy lượt giao và không lưu bài mới. Lượt có bằng chứng tutor `verified` hoặc `uncertain` không được tính là tự làm, kể cả khi mức trợ giúp vẫn là `none`. Hai nhóm dùng ví dụ tự soạn trong bài kỹ năng cho phép nguồn bổ sung. Không dùng cho sổ chỉ cho phép tài liệu đã gắn. Bản này không kèm thay đổi cấu hình, danh sách học viên hoặc migration.

## Bằng chứng cần có cho cả bốn phạm vi

| Phạm vi | Hiện có | Cần xác minh trước khi mở rộng |
| --- | --- | --- |
| MTB QC giả lập đã có | Bộ cố định chấm riêng độ sâu, danh tính mẫu và QC toàn bộ. Test writer có ca đổi đối chứng hoặc độ sâu, trùng, bằng chứng cũ, trợ giúp, đúng một phần và hết câu. | Dùng bài giả lập để xác nhận một kết luận QC đúng tình cờ vẫn mất điểm căn cứ. Đối chiếu hai biên nhận khác câu với lần nộp đầu tự làm cách nhau đủ ngày. Giữ nguyên phạm vi đã có. |
| Kiểm chứng đầu ra agent | Test SQLite đi qua xếp hàng, lease, ghi bài, đọc lại, nộp bài và chấm bằng fixture. Có ca đổi kết luận, mất điểm căn cứ, công tắc tắt trước ghi và bài luyện thay thế. | Sau khi có phê duyệt riêng, kiểm thử ẩn đáp án với bản trả lời đúng, đúng tình cờ, thiếu căn cứ và sai kết luận. Chỉ thử với sổ đã được chọn rõ và giữ nguyên điều kiện quan sát hai ngày. |
| So sánh phân số lớp 7 | Cùng đường ghi và kiểm thử với dữ liệu giả lập. Các ca thay đổi quan hệ giữa tử số và giá trị phân số. | Kiểm tra nhất quán các cách quy đồng, tích chéo và lập luận hợp lệ khác trước khi dùng. Hồ sơ trẻ em cần áp dụng cổng dữ liệu và giám hộ hiện hành. Pilot này chỉ bao phủ phép so sánh phân số dương khác mẫu. |
| ECG lâm sàng | Chưa có bộ câu được duyệt trong phạm vi này. | Cần tài liệu, tình huống giả lập, tiêu chí sai nguy hiểm và duyệt của người có chuyên môn riêng trước khi thêm nhóm hay thử triển khai. |

Khi có phép thử giới hạn, đọc lại job đã hoàn tất, đối chiếu biên nhận với lesson/item và hash đề, rồi kiểm tra ngày, lượt nộp, mức trợ giúp và điểm hiện hành. Chỉ báo tiến bộ khi có các lượt đáp ứng điều kiện. Job đã giao, một lượt đúng, hoặc bài thường không đủ để kết luận thành thạo. Thiếu lượt nộp giữ nguyên kết luận chưa đủ bằng chứng. Dùng công tắc để dừng giao mới nếu chất lượng chấm lệch. Sau khi đã có dữ liệu pilot, cần giữ bộ lọc bằng chứng nếu quay lại bản ứng dụng cũ.

Các fixture kiểm tra việc writer xử lý điểm tiêu chí và dữ liệu đã lưu. Chúng chưa đo được grader thật có nhận ra mọi cách diễn đạt đúng hoặc lập luận sai. Không có kết quả ngoại suy cho nghiệp vụ agent khác, chương trình Toán lớp 7 nói chung hoặc tình huống lâm sàng.
