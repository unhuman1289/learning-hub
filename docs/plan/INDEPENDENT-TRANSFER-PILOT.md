# Pilot kiểm tra tự vận dụng

## Luồng MTB tại bản gốc

Bản gốc `25436f05f56fb6564dd16bcc9882bfd8013122b3` có một nhóm tình huống QC giả lập được cố định trong `lib/ai-jobs/error-revisit-cases.ts`. Nhóm này dạy cách đọc riêng độ sâu, kiểm mã mẫu và đối chứng. Điều kiện gồm đúng phạm vi sổ `MTB QC`, lỗi đã xác nhận từ hai ngày Berlin, cùng kỹ năng, lượt đầu tự làm và sổ đủ điều kiện nhận bài chính. Một câu ở cuối phần tự làm có thể đổi dữ kiện từ tình huống đã chuẩn bị. Câu mới phải khác câu cũ, dùng đúng bộ tiêu chí, không có gợi ý hay tệp đính kèm. Câu bị trùng, mẫu hết hoặc bằng chứng thay đổi có thể quay về bài luyện. Biên nhận và bài được ghi cùng giao dịch. API giữ lời giải và khóa tutor trong toàn bài đến khi câu độc lập có điểm. Sau một câu đúng tự làm, lịch hiện có còn chờ tối thiểu năm ngày trước một lần kiểm tra tiếp theo. Chỉ mục có biên nhận mới tính duy trì trong bài MTB đã nhắm lỗi.

Đây là kiểm tra mã nguồn và dữ liệu giả lập tại SHA đã giao. Bằng chứng trên không xác nhận ai đã làm bài hoặc đạt kỹ năng ở môi trường thật.

## Phạm vi thử

| Nhóm | Kỹ năng và cách đổi dữ kiện | Đáp án có kết quả đúng nhưng căn cứ sai |
| --- | --- | --- |
| Kiểm chứng đầu ra agent | Chọn kết luận rồi tự ghi mã của bản đọc lại và, khi có, số mục đọc được và số mục yêu cầu. Ba ca giả lập phân biệt thiếu bản đúng lượt, đủ số mục và lưu thiếu mục. | Chọn đúng kết luận nhưng nhập sai mã hoặc số mục. |
| So sánh phân số lớp 7 | Chọn thứ tự rồi tự tính hai tích chéo. Ba ca dùng phân số dương khác mẫu, với bên có tử lớn hơn có thể thắng hoặc thua. | Chọn đúng thứ tự nhưng nhập hai tử số hoặc đảo thứ tự hai tích. |

Hai nhóm yêu cầu đúng phạm vi `custom`, đúng trình độ, nội dung thường và đúng mẫu lỗi đã xác nhận. Mỗi kết luận gắn cùng ID kỹ năng của bằng chứng cũ. Hub đợi ít nhất năm ngày Berlin sau lỗi mới nhất trước khi giao câu thử. Hai trường được lưu và chấm trong cùng một lượt bằng khóa phía máy chủ. Mỗi tiêu chí có một điểm. Chỉ khi cả kết luận và căn cứ cùng đúng mới có điểm đầy đủ. Câu trả lời tự do, mâu thuẫn trong cùng trường, thiếu trường hoặc sai định dạng ghi nhận là chưa đủ điều kiện chấm và không đi vào bằng chứng kỹ năng. Hai trường đúng định dạng nhưng mâu thuẫn với nhau nhận tối đa một điểm.

Phiếu học chỉ dẫn quy tắc chung. Căn cứ được nhập trực tiếp, không có phương án chứa đáp án. Khi lượt đầu thiếu hoặc sai, Hub đưa chỉ dẫn làm lại mà không tiết lộ giá trị đúng. Lời giải và Tutor của bài được mở sau một lượt đúng hoặc sau khi có hai lượt đủ điều kiện chấm và lượt sau vẫn sai. Điểm của câu thử không dùng model, kể cả khi bài luyện đi kèm được chấm riêng. Phản đối câu thử được chuyển cho người có quyền xem lại.

Từ lượt đầu đúng và tự làm, phải quan sát lượt đúng tự làm trên câu khác trong cùng nhóm sau ít nhất năm ngày mới ghi nhận duy trì mức 2 từ nhóm đó. Bài luyện thay thế và các câu luyện cùng bài vẫn có thể nhận điểm. Chúng không thêm bằng chứng vào trạng thái kỹ năng, mẫu lỗi hoặc duy trì của pilot. Hub bỏ đề xuất AI về thành thạo, lịch ôn và giải quyết mẫu lỗi từ những bài này. Kết quả giao có tên nhóm khi có biên nhận thật. Hết câu mới hoặc thiếu câu luyện dự phòng thì planner trở về luồng thường ngay từ lúc chọn đích.

`INDEPENDENT_TRANSFER_PILOT` mặc định tắt và cần `INDEPENDENT_TRANSFER_SUBJECT_ID` khớp đúng một sổ tại cả lúc lease và ghi. Điều kiện của Goal Assignment, phạm vi sổ, bằng chứng và giới hạn hiện có vẫn được kiểm tra. Nếu công tắc tắt hoặc đổi sổ giữa lúc soạn và lúc ghi, writer hủy lượt giao. Nếu có biên nhận xác nhận gợi ý của Help cho đúng lượt, Hub ghi mức trợ giúp `hint1`. Gợi ý mới chỉ được gửi giữ nguyên mức trợ giúp. Các bản ghi lịch sử có bằng chứng Tutor `verified` hoặc `uncertain` vẫn không được tính là tự làm. Hai nhóm dùng ví dụ tự soạn trong bài kỹ năng cho phép nguồn bổ sung. Chỉ mở thí điểm sau khi có duyệt độc lập trên đúng SHA.

## Bằng chứng cần có cho cả bốn phạm vi

| Phạm vi | Hiện có | Cần xác minh trước khi mở rộng |
| --- | --- | --- |
| MTB QC giả lập đã có | Bộ cố định chấm riêng độ sâu, danh tính mẫu và QC toàn bộ. Test writer có ca đổi đối chứng hoặc độ sâu, trùng, bằng chứng cũ, trợ giúp, đúng một phần và hết câu. | Dùng bài giả lập để xác nhận một kết luận QC đúng tình cờ vẫn mất điểm căn cứ. Đối chiếu hai biên nhận khác câu với lần nộp đầu tự làm cách nhau đủ ngày. Giữ nguyên phạm vi đã có. |
| Kiểm chứng đầu ra agent | Test SQLite đi qua xếp hàng, lease, ghi và đọc lại bài, nộp, làm lại và chấm cục bộ. | Thí điểm nhỏ nhất là một sổ người lớn giả lập trên staging, chọn nhóm kiểm chứng agent trước và kiểm tra hai câu khác nhau ở hai ngày đủ xa. |
| So sánh phân số lớp 7 | Cùng đường ghi và chấm cục bộ trên ca giả lập. Chấm tích chéo theo thứ tự đã nêu. | Sau khi duyệt riêng, đổi sang một sổ người lớn giả lập khác để thử nhóm phân số. Mọi thử nghiệm với hồ sơ trẻ em phải qua cổng dữ liệu và giám hộ hiện hành. |
| ECG lâm sàng | Chưa có bộ câu được duyệt trong phạm vi này. | Cần tài liệu, tình huống giả lập, tiêu chí sai nguy hiểm và duyệt của người có chuyên môn riêng trước khi thêm nhóm hay thử triển khai. |

Khi có phép thử giới hạn, đọc lại job đã hoàn tất, đối chiếu biên nhận với lesson/item và hash đề, rồi kiểm tra ngày, lượt nộp, mức trợ giúp và điểm hiện hành. Chỉ báo tiến bộ khi có các lượt đáp ứng điều kiện. Job đã giao, một lượt đúng, hoặc bài thường không đủ để kết luận thành thạo. Thiếu lượt nộp giữ nguyên kết luận chưa đủ bằng chứng. Dùng công tắc để dừng giao mới nếu chất lượng chấm lệch. Sau khi đã có dữ liệu pilot, cần giữ bộ lọc bằng chứng nếu quay lại bản ứng dụng cũ.

Bộ 21 câu trả lời tự do đã ghim giữ nguyên nhãn tham chiếu và được kiểm tra để xác nhận không trở thành bằng chứng có cấu trúc. Các ca giữ lại thêm kiểm tra lựa chọn mâu thuẫn, thiếu dữ kiện, đảo tích, chỉ dẫn chèn vào bài làm và đề ngoài bộ đã duyệt. Kết quả chỉ đo được hai thao tác có cấu trúc tại sáu tình huống này. Các lập luận hợp lệ khác, như dùng mốc một nửa hay quy đồng, cần được đọc riêng nếu muốn công nhận khả năng tự trình bày.

## Bật và dừng trong môi trường giả lập

1. Sau duyệt độc lập trên đúng SHA, xác nhận môi trường là `local` hoặc `staging` và D1 chỉ chứa hồ sơ giả lập. Kiểm tra schema 0080 đang có cột `tutor_turns.confirmed_at`. Bản này không thêm migration. Giữ công tắc tắt và xác nhận luồng Help cùng một lượt giao bài thường hoạt động trên môi trường thử.
2. Chọn đúng một sổ người lớn giả lập thuộc nhóm kiểm chứng agent và giữ một sổ đối chứng ở luồng thường. Đặt `INDEPENDENT_TRANSFER_SUBJECT_ID` bằng ID sổ đã chọn rồi đặt `INDEPENDENT_TRANSFER_PILOT=true` trên môi trường đó. Kiểm tra ràng buộc lúc lease và ghi. Nạp lịch sử lỗi giả lập và dùng kết quả soạn giả qua Job API. Luồng chấm hai trường chạy cục bộ.
3. Đọc lại biên nhận sau khi giao và kiểm tra hai câu khác nhau cùng kỹ năng. Điểm 2/2 ở hai lượt đầu không có trợ giúp, cách ít nhất năm ngày Berlin, mới đủ cho duy trì mức 2. So sánh ID kỹ năng, mã băm đề, ngày Berlin, mã lượt nộp, điểm đã lưu và trạng thái Help. Đọc lại sổ đối chứng để kiểm tra lịch và điểm của sổ đó. Tắt công tắc trước khi chuyển sang một sổ phân số giả lập riêng và lặp lại.
4. Khi dừng, bỏ cả hai biến thí điểm. Đọc trạng thái lượt đang lease bằng Job API và đối chiếu ID bài đã lưu trước khi xử lý thêm. Writer hủy lượt thí điểm đang chờ nếu công tắc tắt hoặc đổi sổ. Các bài đã phát hành và biên nhận đã lưu vẫn dùng Reader, chấm và lọc bằng chứng tương thích. Giữ mã tương thích nếu D1 còn biên nhận thí điểm. Chỉ trở về bản Help cũ trên D1 trước thí điểm hoặc D1 thử nghiệm mới được khôi phục từ bản sao đã xác minh. Production luôn chặn bật thí điểm trong bản này.
