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

`INDEPENDENT_TRANSFER_PILOT` mặc định tắt. Bản dùng một hồ sơ người lớn và một sổ kỹ năng do chính hồ sơ đó tạo, thuộc đúng nhóm đã duyệt. Sổ phải còn hoạt động, có nội dung thường và cho phép nguồn bổ sung. Cấu hình vận hành chỉ làm hiện tùy chọn trong **Cài đặt sổ**. Người học tự bật thì Hub mới dùng tùy chọn khi soạn bài. Hub kiểm tra lại quyền khi trả ngữ cảnh, trước khi ghi nhận lượt gọi API và trong giao dịch lưu bài. Tắt hoặc đổi sổ giữa lúc soạn và lúc ghi sẽ chặn biên nhận mới.

Nếu có biên nhận xác nhận gợi ý của Help cho đúng lượt, Hub ghi mức trợ giúp `hint1`. Gợi ý mới chỉ được gửi giữ nguyên mức trợ giúp. Các bản ghi lịch sử có bằng chứng Tutor `verified` hoặc `uncertain` vẫn không được tính là tự làm. Đề phân số hỏi rõ hai tích chéo theo thứ tự. Một lập luận tự do hợp lý vẫn cần được xem riêng nếu người học muốn nộp theo phương pháp khác. Hub báo chưa đủ dữ liệu để chấm khi căn cứ không đọc được và giữ khóa lời giải cho tới khi đủ lượt chấm hợp lệ.

## Bằng chứng cần có cho cả bốn phạm vi

| Phạm vi | Hiện có | Cần xác minh trước khi mở rộng |
| --- | --- | --- |
| MTB QC giả lập đã có | Bộ cố định chấm riêng độ sâu, danh tính mẫu và QC toàn bộ. Test writer có ca đổi đối chứng hoặc độ sâu, trùng, bằng chứng cũ, trợ giúp, đúng một phần và hết câu. | Dùng bài giả lập để xác nhận một kết luận QC đúng tình cờ vẫn mất điểm căn cứ. Đối chiếu hai biên nhận khác câu với lần nộp đầu tự làm cách nhau đủ ngày. Giữ nguyên phạm vi đã có. |
| Kiểm chứng đầu ra agent | Test SQLite đi qua xếp hàng, lease, ghi và đọc lại bài, nộp, làm lại và chấm cục bộ. | Thí điểm nhỏ nhất là một sổ người lớn giả lập trên staging, chọn nhóm kiểm chứng agent trước và kiểm tra hai câu khác nhau ở hai ngày đủ xa. |
| So sánh phân số lớp 7 | Cùng đường ghi và chấm cục bộ trên ca giả lập. Chấm tích chéo theo thứ tự đã nêu. | Sau khi duyệt riêng, đổi sang một sổ người lớn giả lập khác để thử nhóm phân số. Mọi thử nghiệm với hồ sơ trẻ em phải qua cổng dữ liệu và giám hộ hiện hành. |
| ECG lâm sàng | Chưa có bộ câu được duyệt trong phạm vi này. | Cần tài liệu, tình huống giả lập, tiêu chí sai nguy hiểm và duyệt của người có chuyên môn riêng trước khi thêm nhóm hay thử triển khai. |

Khi có phép thử giới hạn, đọc lại job đã hoàn tất, đối chiếu biên nhận với lesson/item và hash đề, rồi kiểm tra ngày, lượt nộp, mức trợ giúp và điểm hiện hành. Chỉ báo tiến bộ khi có các lượt đáp ứng điều kiện. Job đã giao, một lượt đúng, hoặc bài thường không đủ để kết luận thành thạo. Thiếu lượt nộp giữ nguyên kết luận chưa đủ bằng chứng. Dùng công tắc để dừng giao mới nếu chất lượng chấm lệch. Sau khi đã có dữ liệu pilot, cần giữ bộ lọc bằng chứng nếu quay lại bản ứng dụng cũ.

Bộ 21 câu trả lời tự do đã ghim giữ nguyên nhãn tham chiếu và được kiểm tra để xác nhận không trở thành bằng chứng có cấu trúc. Các ca giữ lại thêm kiểm tra lựa chọn mâu thuẫn, thiếu dữ kiện, đảo tích, chỉ dẫn chèn vào bài làm và đề ngoài bộ đã duyệt. Kết quả chỉ đo được hai thao tác có cấu trúc tại sáu tình huống này. Các lập luận hợp lệ khác, như dùng mốc một nửa hay quy đồng, cần được đọc riêng nếu muốn công nhận khả năng tự trình bày.

## Bật và dừng

1. Sau duyệt độc lập trên đúng SHA, kiểm tra trạng thái Worker, quyền, D1 và cột `tutor_turns.confirmed_at` của schema 0080 hiện có. Bundle này chỉ dùng schema hiện có. Giữ các biến thí điểm vắng mặt và đọc lại một lượt giao bài thường. Trước khi thử, dùng staging cô lập với dữ liệu giả lập và hồ sơ người lớn.
2. Đặt `INDEPENDENT_TRANSFER_OWNER_ID` và `INDEPENDENT_TRANSFER_SUBJECT_ID` đúng cặp đã duyệt. Chọn giá trị `INDEPENDENT_TRANSFER_ACTIVATION` mới gồm 32 ký tự hex thường, rồi đặt `INDEPENDENT_TRANSFER_PILOT=true`. Dùng mã mới sau mỗi lần đổi sổ, đổi môi trường, phục hồi D1 hoặc bật lại. Bản này hỗ trợ cấu hình ở production sau phê duyệt và nghiệm thu riêng. Cấu hình giữ mặc định tắt ở mọi nơi. Qua cổng gia đình, chủ sổ dùng phiên cá nhân đã xác minh trong **Hồ sơ → Cài đặt cá nhân → Bài Nói**. Chỉ cần xác minh, không cấp quyền gọi. Phiên chỉ chọn hồ sơ không hiện hộp chọn và không thể ghi đồng ý. Chủ sổ mở **Cài đặt sổ** và tự chọn **Thử câu ôn tự làm trong sổ này**. Dùng trình soạn giả qua Job API khi kiểm thử.
3. Đọc lại biên nhận sau khi giao và kiểm tra hai câu khác nhau cùng kỹ năng. Điểm 2/2 ở hai lượt đầu không có trợ giúp, cách ít nhất năm ngày Berlin, mới đủ cho duy trì mức 2. So sánh ID kỹ năng, mã băm đề, ngày Berlin, mã lượt nộp, điểm đã lưu và trạng thái Help. Đọc lại sổ đối chứng để kiểm tra lịch và điểm của sổ đó. Tắt công tắc trước khi chuyển sang một sổ phân số giả lập riêng và lặp lại.
4. Khi dừng một sổ, chủ sổ bỏ chọn tùy chọn. Khi dừng cả thí điểm, bỏ cờ và các giá trị ghim, dừng nhận lượt soạn mới và đối chiếu job đã lease. Đọc lại từng job theo ID và kiểm tra mọi bài hoặc biên nhận kịp lưu. Giữ các điểm và bản ghi Help. Nếu D1 đã có biên nhận thí điểm, giữ phiên bản có thể đọc và chấm các câu đó. Phiên bản Help trước thí điểm chỉ dùng được với D1 trước thí điểm hoặc D1 thử nghiệm mới được khôi phục từ bản sao đã xác minh.
