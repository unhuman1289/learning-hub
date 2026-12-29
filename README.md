# Learning Hub

Phòng học gia đình: mỗi người có tủ sách và các sổ học riêng. Người học xem bài hiện tại, làm bài, lưu câu trả lời và theo dõi tiến độ; người giám hộ và quản trị có quyền xem theo chính sách hồ sơ.

## Tài liệu

- [Kiến trúc](docs/ARCHITECTURE.md): Worker, dữ liệu, hàng đợi và vận hành.
- [Thiết kế giao diện](DESIGN.md) và [thiết kế bài học](docs/hub2/LESSON-DESIGN.md).
- [Quyết định Hub 2](docs/hub2/README.md), [mô hình dữ liệu](docs/hub2/DATA-MODEL.md) và [AI API](docs/hub2/AI-API.md).
- [Kế hoạch HUB-NEXT](docs/plan/HUB-NEXT.md) và [trạng thái](docs/plan/HUB-NEXT-STATUS.md).
- [Phát triển local](docs/DEVELOPMENT.md), [vận hành](docs/ops/) và [quy tắc cho agent](AGENTS.md).
- [Phát hành Learn](docs/ops/RELEASE.md) và [kiểm tra trên điện thoại](docs/ops/PHONE-CHECK.md).

## Chạy trên máy

Cần Node 24 trở lên cho các test SQLite. Cài dependencies bằng `npm ci`; làm theo [hướng dẫn local](docs/DEVELOPMENT.md) và chỉ dùng hồ sơ demo khi phát triển hoặc tạo tunnel. Không đưa dữ liệu thật, thông tin đăng nhập hoặc backup vào Git.

Các kiểm tra chính: `npm run test`, `npm run contracts:check`, `npm run typecheck`, `npm run lint`, `npm run build`.

## Học và dữ liệu

Bài chưa hoàn thành, bài cũ và câu trả lời được giữ lại; người học tự đánh dấu hoàn thành. Lịch giao bài theo ngày Berlin và kiểm tra điều kiện phía server. Bài hoặc kết quả chỉ được báo đã lưu sau khi server xác nhận.

Git quản lý source và cấu hình; D1 giữ trạng thái học; Docs dành cho tài liệu dài có thể chỉnh sửa. Worker Queue và job API v2 xử lý công việc AI qua OpenAI API. Xem [quy tắc bài học](docs/hub2/LESSON-DESIGN.md) và [quy trình backup](docs/ops/BACKUP.md) trước khi thay đổi hoặc vận hành dữ liệu.
