# Gọi với Bột · gợi ý trong bài Nói

Kế hoạch triển khai cục bộ từ `c3a2e2c3a4861d9630eaeb5c4df67f52fa4fce47`. Bản mẫu đã duyệt dùng chân dung tháng 12. Khi gọi thật, ứng dụng tiếp tục chọn tranh theo tháng của phiên.

## Màn hình và thao tác

- Khi mở cuộc gọi, đặt chân dung Bột ở giữa khung cửa sổ gỗ ấm. Tên, đồng hồ và trạng thái kết nối nằm sát mép tranh. Bốn nút cố định theo thứ tự Mic, Phụ đề, Gợi ý, Kết thúc. Vùng bấm gồm cả chữ và biểu tượng, ít nhất 44 × 44 px.
- Trên điện thoại dọc, đặt phụ đề và gợi ý giữa ảnh và thanh nút, ngoài khuôn mặt. Khi màn hình rộng hoặc thấp theo chiều ngang, dùng cột đọc bên cạnh ảnh. Căn giữa khung, giới hạn chiều cao theo vùng nhìn thực, chừa khoảng an toàn cho tai thỏ và thanh Home. Nội dung dài cuộn bên trong từng vùng.
- Khi đang nối, mất mạng hoặc chờ xác nhận kết thúc, giữ vị trí các nút. Cho bật loa hoặc nối lại khi phiên cho phép. Hiển thị rõ mic tắt và trạng thái cuộc gọi. Tôn trọng giảm chuyển động, giảm trong suốt và điều khiển bằng bàn phím.
- Phụ đề và Gợi ý đều tắt lúc bắt đầu. Học viên có thể bật từng nút hoặc cả hai. Phụ đề theo dòng mới nhất, dừng theo khi người học cuộn lên. Mở gợi ý hiện mục tiêu của bài, một ý để nói tiếp và mảnh câu nếu phù hợp. Chỉ mở một khung câu khi nhấn “Xem câu mẫu”. Cho ẩn câu mẫu hoặc đóng cả gợi ý và mở lại ở nấc đầu.

### Bổ sung theo phản hồi của Vũ

Trên iPhone, để ảnh Bột tràn đến mép khung. Đặt thanh nút nổi phía dưới, trong tầm ngón cái. Lớp Liquid Glass lấy màu và độ mờ từ cảnh Bột phía sau, có đường sáng mảnh và nền đặc dự phòng. Khi cả hai bảng mở, dành riêng phần trên cho khuôn mặt và phần dưới cho nội dung đọc. Kiểm tra bằng ảnh WebKit và phép đo vùng bấm khi đổi kích thước.

## Nội dung và bằng chứng

- Dùng mục tiêu công khai đã có trong đề. Với mẫu bài đã nhận diện ở máy chủ, biên soạn riêng ý nói, mảnh câu và một khung câu mở theo tiếng Đức hoặc Trung. Với chủ đề linh hoạt, dùng khung chung cho chính ngôn ngữ đó. Bài cũ chưa nhận diện vẫn có mục tiêu và một ý nói trung tính.
- Chỉ gửi các trường trợ giúp dành cho học viên. Khung câu để trống phần học viên tự chọn. Không lấy giờ hẹn, đáp án nghe, tiêu chí ẩn, lời nhắc hệ thống hay nội dung từ bản chép lời để làm gợi ý.
- Ghi nhận thao tác mở bảng và mở khung câu riêng trong bộ nhớ của giao diện, xóa khi rời phiên. Chưa có bằng chứng tin cậy nối thao tác đọc với một mục tiêu đã nói. Các thao tác này không tham gia chấm điểm, không tạo sự kiện máy chủ và không gửi câu mẫu vào cuộc gọi.

## Kiểm tra nghiệm thu

- Kiểm tra dữ liệu bài nhập vai, thảo luận, chủ đề tự chọn, hai ngôn ngữ và đề cũ. Kiểm tra danh sách trường cho phép và nội dung có thể làm lộ đáp án.
- Đi từ sổ qua bài Nói đến cuộc gọi thật của ứng dụng bằng phiên và âm thanh giả lập cục bộ. Kiểm tra hai nút độc lập, cả hai cùng bật, hiện/ẩn câu mẫu, đọc lại phụ đề, tiêu điểm bàn phím, mic, mất mạng, nối lại, kết thúc và kết quả.
- Kiểm tra bề rộng 320 và 390 px, điện thoại ngang thấp và desktop. Đo vị trí nút, vùng bấm, cuộn, chồng lấp và chừa mép. Chụp và xem ảnh màn hình ở 390 px và desktop khi cả hai bảng đóng/mở. Thử phụ đề Đức dài cùng câu mẫu ở 320 px, phóng trang 200% và kiểm tra tiêu điểm quay về Gợi ý. So sánh cùng tín hiệu giọng nói với hai khoảng chờ đọc khác nhau trước khi đáp. Chạy unit, typecheck, lint, build và các bộ E2E liên quan trước khi commit cục bộ.
