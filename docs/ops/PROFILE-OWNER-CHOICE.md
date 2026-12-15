# Hồ sơ học cho một sổ do chủ sổ chọn

Tắt mặc định. Chỉ áp dụng cho một hồ sơ người lớn được duyệt, sau cổng gia đình bằng mật khẩu. Không đổi vai trò. Không cấp quyền cho người quản lý xem hộ. Không cần bật Bài Nói, không dùng sự đồng ý ghi âm để cho phép rà soát và không gửi đề xuất sang mô hình. Đợt thử chỉ có rà soát thủ công.

## Điều kiện trước khi mở

- Làm theo quy trình sao lưu và kiểm tra D1 trong BACKUP.md. Giữ 0080, chỉ áp dụng 0088 rồi 0089 nếu chưa có. Đối chiếu SHA, HTTP và Queue. Kiểm tra khi mọi cờ Hồ sơ học đều tắt.
- Xác nhận riêng liên kết speaking_profile_verifications đã xác minh giữa đúng hồ sơ và tài khoản, generation hiện hành, speaking_adult_accounts và speaking_verified_accounts còn hợp lệ. Không dùng vai trò admin làm bằng chứng. Không suy ra danh tính từ tiêu đề sổ hoặc email hiển thị. Không ghi định danh hoặc giá trị thật vào Git.
- Xác minh đường đăng nhập cá nhân bằng mã email đang khả dụng trên trình duyệt của chủ sổ. Ứng dụng dùng phiên cá nhân đã xác minh của hồ sơ, ràng buộc với phiên gia đình và lần chọn hồ sơ. Chỉ có cookie chọn hồ sơ, quyền quản lý, xác nhận email trong cơ sở dữ liệu hoặc giấy phép Nói cũ đều chưa đủ. Không tự gửi mã hoặc đăng nhập hộ. Nếu chưa có phiên, người học có thể đăng nhập trong Cài đặt Bài Nói mà không bật tính năng nói. Nếu không có đường xác minh, dừng mở thử.
- Kiểm tra danh sách sổ được duyệt. Mỗi sổ phải do chính chủ tạo, active, normal, không phải sổ hệ thống hoặc legacy, không giới hạn nguồn trong sổ và không chờ xét nguồn. Chỉ chuẩn bị sổ được duyệt. Không chọn một sổ thay người học.

## Chuẩn bị và chọn

1. Trong lúc tắt cờ và sau khi các tác vụ cũ đã dừng, ghi và đọc lại một đầu inactive mới theo BACKUP.md. Giữ mã đầu này làm previous. Tạo riêng một epoch ngẫu nhiên mới và một activation ID mới, mỗi giá trị 32 chữ số hex thường. Với từng sổ đã duyệt, dùng câu INSERT epoch trong BACKUP.md với cùng epoch, generation kế tiếp của từng sổ và form_nonce ngẫu nhiên khác nhau. Xác minh từng dòng. Không ghi active, hồ sơ, lựa chọn hay đồng ý.
2. Chỉ cấu hình NOTEBOOK_LEARN_PROFILE_ACTIVATION bằng mã mới chưa sử dụng và NOTEBOOK_LEARN_PROFILE_CHOICE theo mẫu `<deployment>:<sha>:<profile>:<account>:<verification-generation>:<previous>:<epoch>`. Để trống bằng cách bỏ hẳn MANUAL, AUTHOR, WEEKLY và cờ khám phá local. Không áp dụng bước ghi active thủ công của quy trình ghim sổ. Xác minh lại đích triển khai và đầu inactive.
3. Chính chủ vào Tủ sách, mở sổ muốn chọn, vào Đường học → Cài đặt sổ → Hồ sơ học. Ban đầu ô chưa chọn và nút cập nhật bị khóa. Chỉ khi người học đánh dấu cho phép, D1 mới ghi đầu active cho đúng sổ cùng với đồng ý trong một batch. Cửa sổ khác không thể chọn sổ thứ hai. Đọc lại biên nhận khi mất phản hồi. Chủ sổ có thể tắt rồi bật lại trên cùng sổ. Muốn đổi sổ cần đợt mới.
4. Khi rollback, đổi đích, mất liên kết hoặc kết thúc đợt, tắt các cờ, chờ hết lượt, ghi và xác minh đầu inactive mới theo BACKUP.md. Giữ nguyên schema và lịch sử. Ghi nhận cả trường hợp chưa ai chọn sổ. Không dùng lại mã, epoch hoặc quyền cũ. Kiểm tra lại Queue và bài đã lưu. Khi phục hồi dùng D1 mới với quy trình loại quyền cũ.
