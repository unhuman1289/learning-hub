# Giao bài theo mục tiêu

Migration `0051_goal_assignment.sql` thêm phiên bản vào job, giữ nguyên các bài, bản nháp, điểm và hợp đồng đã lưu. Job mới lưu một gói bài với các bước theo thứ tự. Sổ cũ và tình huống đã giao tiếp tục dùng mã bài và đường dẫn đã lưu. Sổ mới chỉ mở sau khi job đầu tiên lưu bài xếp chỗ và lộ trình.

## Kiểm tra local

- Chạy `npm run contracts:check`, `npm run test`, `npm run typecheck`, `npm run lint` và `npm run build` tại cùng một SHA.
- Chạy `npm run test:e2e -- --config playwright.goal.config.mjs` trên WebKit iPhone 13 và Chromium Pixel 7. Bộ test dùng hồ sơ demo và gửi kết quả giả lập qua job API v2 trên loopback.
- `tests/unified-assignment.test.mjs` dùng snapshot từ `0049` và `0050`, kiểm thử khôi phục với D1 local, phát hiện mất biên nhận, kiểm tra bài soạn trước nửa đêm và giữ bản nháp, điểm, ID lịch sử. Các ca thoại dùng dữ liệu giả lập và giữ nguyên trạng thái loa, micro và cuộc gọi theo cấu hình của từng bộ test.

## Bật theo nhóm

Mặc định để trống `GOAL_ASSIGNMENT_WRITER`. Khi được chủ dự án duyệt, giá trị là JSON với `fromDay` theo Berlin và `learnerIds` là nhóm hồ sơ chỉ định. Cả lịch tự động, Xin bài, quản trị và yêu cầu bài thêm đọc cùng cấu hình. Hợp đồng của job được lưu lúc xếp lượt nên thay cấu hình không thay hợp đồng của job đang chờ hoặc đang soạn. Cần áp dụng migration trước khi chạy bản Worker hỗ trợ cả hai thế hệ.

Trước khi bật, xác nhận môi trường và D1, lấy bản sao riêng cùng mốc khôi phục, rồi thử khôi phục sang D1 cô lập. Đối chiếu trạng thái job, ID bài, thứ tự câu, băm biên nhận và kết quả R2 nếu có âm thanh. Kiểm tra kết quả giữa các sổ sau mốc 00:00 Berlin. Kiểm tra thiết bị thật và trình duyệt trong Zalo hoặc Messenger là bước riêng trước phát hành.

## Dừng và quay lại

Để dừng ghi mới, bỏ `GOAL_ASSIGNMENT_WRITER` và giữ bản Worker đã kiểm thử đọc và xử lý cả hai hợp đồng. Các lượt đã xếp hoặc soạn trước hoàn tất theo hợp đồng đã lưu. Cấu hình tắt giữ các sổ đã dùng hợp đồng mới ở trạng thái chờ giao bài, đồng thời tiếp tục cho đọc bài, nộp và sửa bài. Trước khi thử lại một lần ghi chưa rõ kết quả, đọc `GET /jobs/{id}` và đối chiếu ID bài với biên nhận.

Giữ migration `0051` khi quay lại ở tầng ứng dụng. Quay lại Worker trước `0051` sau khi đã ghi dữ liệu mới cần được đánh giá riêng. Khôi phục toàn bộ D1 cần chủ dự án phê duyệt và đối chiếu các lượt nộp, điểm, yêu cầu và trạng thái sau mốc sao lưu. Khôi phục D1 và khôi phục các tệp R2 là hai bước riêng.
