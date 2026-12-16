# Cho phép ôn phân số ở đúng một sổ

Tính năng mặc định không mở. Không tạo liên kết giám hộ toàn hồ sơ và không cấp
quyền đọc bài làm, sửa hồ sơ, gửi bài, xử lý tranh chấp hay xem sổ khác. Không có
nhà cung cấp bên ngoài. Chấm câu ôn tại trình duyệt; không ghi điểm hoặc gửi đáp án.

1. Người vận hành xác minh riêng người lớn có thực quyền quyết định với đúng
   trẻ và sổ này; nếu không xác minh được thì **không đặt cấu hình**. Quyền
   quản trị hoặc PIN gia đình không chứng minh quan hệ giám hộ.
2. Đặt biến Worker LEARN_LOCAL_FRACTION_GRANT (không đưa giá trị thật vào Git)
   với đúng bốn trường JSON: adult, learner, subject, activation. Dùng ID tài
   khoản/sổ được xác nhận và mã mới 32 ký tự hex thường. Chỉ một sổ cho một lần
   được duyệt. Nếu biến mới tồn tại nhưng sai, chặn (không rơi về pilot cũ).
3. Người lớn chọn đúng hồ sơ của mình ở chế độ bình thường, mở Hồ sơ → Cài đặt
   cá nhân. Xác minh chính tài khoản theo luồng sẵn có ở Bài Nói nếu được nhắc;
   không cần cấp quyền gọi. Quyền yêu cầu đồng thời tài khoản quản trị đang hoạt
   động, hồ sơ người lớn, và phiên cá nhân đã xác minh. Chế độ quản lý gia đình
   không thay thế phiên đó. Bấm Cho phép ôn phân số trong sổ này sau khi đọc
   tên sổ và phạm vi.
4. Không tự sửa mục tiêu, nguồn hoặc loại sổ. Một sổ cũ chưa phân loại hoặc chưa
   đặt nguồn có thể nhận câu chấm cục bộ nếu đã được duyệt đúng sổ và không có
   yêu cầu chỉ dùng tài liệu sổ. Nguồn giới hạn/đang rà soát vẫn chặn. Chỉ khi có
   hai ngày làm sai cùng lỗi, đã chấm, tự làm, cùng kỹ năng và qua thời gian
   nghỉ, Learn mới hiện câu ôn. Không tạo dữ liệu giả hoặc ép làm sai để kích hoạt.
5. Người lớn có thể tắt ở cùng chỗ. Khi cần dừng ngay, gỡ biến Worker; trước
   khi đổi cặp hoặc phục hồi bản sao, tắt ở bản hiện tại rồi dùng mã mới,
   xin lại cho phép. Không khôi phục cấu hình cũ chỉ vì dữ liệu đồng ý cũ còn tồn tại.

Nút chỉ thay đúng một bản đồng ý riêng trong thiết lập của người lớn, được che
khỏi API thiết lập chung và ngữ cảnh soạn bài. Không thay bất kỳ gói quyền nào,
không cần liên kết bảng gia đình.

Quyền đồng ý ôn phân số không đi theo bản tải xuống hay bản sao mới. Trình
phục hồi bỏ bản đồng ý cũ dù đầu vào là bản phục hồi nội bộ cũ; sau khi phục hồi
giữ tính năng tắt, cấp mã mới và xin lại sự đồng ý trước khi mở.
