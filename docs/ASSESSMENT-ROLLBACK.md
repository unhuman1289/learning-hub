# Rollback sau migration 0044

Diễn tập toàn bộ quy trình trên bản sao D1 demo trước khi phát hành. Giữ D1 đã migrate khi lùi Worker. Chỉ chủ phát hành thực hiện thao tác trên môi trường từ xa theo quy trình release.

1. Khi Worker 0044 còn phục vụ, bật chốt nhận bài bằng `INSERT OR IGNORE INTO assessment_rollback_fence(id) VALUES(1)`. POST mới trả 503 và giữ bản nháp để thử lại. Đọc và xác nhận lượt đã lưu vẫn hoạt động. Chốt và lệnh ghi lượt nộp cùng kiểm D1 nên lượt đang chạy hoặc được lưu đầy đủ trước chốt, hoặc chưa được ghi gì.
2. Để Worker 0044 tiếp tục chạy admission, dispatch và cập nhật trạng thái kỹ năng. Cờ tạm dừng admission phải tắt trong lúc dọn hàng. Chạy truy vấn đọc `scripts/assessment-rollback-status.sql` trên đúng binding. Chỉ lùi khi `submissions_frozen=1` và bốn số đếm còn lại đều bằng 0. Job cũ tương thích có thể tiếp tục từ bảng `ai_jobs`; nên để chúng chấm xong khi thời gian cho phép. Nếu có lượt chấm thiếu job tương thích, giữ Worker 0044 để điều tra theo đúng lượt nộp.
3. Dùng quy trình rollback Worker của release. Xác minh đúng phiên bản, Queue và kết quả của lượt demo đã chốt trước khi lùi. Kiểm tra một lượt demo sau khi lùi. Nếu quay lại Worker 0044, chỉ xóa hàng chốt bằng `DELETE FROM assessment_rollback_fence WHERE id=1` sau khi xác minh đúng version và binding.
