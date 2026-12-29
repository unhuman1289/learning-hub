# Kiến trúc Learning Hub

Learning Hub chạy trên Cloudflare Workers với một D1 production cho trạng thái học. Local dùng hồ sơ demo và dữ liệu tổng hợp. Staging đã ngừng hoạt động. Chỉ phát hành production từ checkout riêng có tag. Đối chiếu binding trong `wrangler.jsonc` với đích thật trước mỗi lần deploy.

## Quyền truy cập

Worker chạy kiểm tra standalone trước. Khi `HOUSEHOLD_GATE` được cấu hình, các request vào ứng dụng đi qua cổng gia đình; MCP/OAuth có kiểm tra token và tài khoản riêng. Automation API dùng xác thực client và Access riêng. Bên trong cổng, hồ sơ gia đình và chế độ quản lý xác định quyền đối với dữ liệu học. Không tin các header danh tính do client tự gửi nếu chạy độc lập. Chi tiết bảo mật và quyền vận hành xem [AGENTS.md](../AGENTS.md) và [hướng dẫn truy cập](ops/ACCESS.md).

## Dữ liệu và AI

D1 lưu sổ, bài, câu trả lời, tiến độ và job. Git quản lý code, migration và cấu hình; Docs chứa tài liệu dài, không là database tiến độ. Bản sao lưu cần lưu riêng và kiểm tra khả năng khôi phục; xem [BACKUP](ops/BACKUP.md).

Worker Queue và job API v2 xử lý công việc AI qua OpenAI API. Theo hợp đồng, job chỉ thành công khi outcome ghi các ID đã lưu; nếu kết quả ghi không chắc chắn, đọc lại job thay vì tạo job mới. Quy tắc API và dữ liệu được mô tả trong [AI-API](hub2/AI-API.md) và [DATA-MODEL](hub2/DATA-MODEL.md).

## Lịch và vận hành

Lịch hằng ngày theo 00:00 Europe/Berlin, có DST. Server kiểm tra điều kiện trước khi giao bài; không thay bài chưa hoàn thành hay câu trả lời đã lưu. Sao lưu định kỳ và các bước khôi phục xem [BACKUP](ops/BACKUP.md). Không suy luận thành công từ việc job được xếp hàng: phải xác minh ID bài đã lưu và các track không đổi.

Theo [quy trình phát hành Learn](ops/RELEASE.md), kiểm tra đúng SHA qua CI, app, máy thật và diễn tập phục hồi. Đối chiếu quyền, migration, backup và phương án quay lui trước khi chuyển bản. Sau đó kiểm health, AI Queue và kết quả job đã lưu. Xem [HUB-NEXT](plan/HUB-NEXT.md) và [trạng thái](plan/HUB-NEXT-STATUS.md).

## Môi trường và binding

| Môi trường | Worker | D1 `DB` | Queue `AI_QUEUE` |
| --- | --- | --- | --- |
| Local | `learning-hub-local` | `learning-hub` (local) | Không cấu hình trong `wrangler.jsonc` |
| Production | `learning-hub-prod` | `learning-hub-prod` | `learning-hub-ai-production` |

Production có R2 `BUCKET` cho backup, `UPLOADS` cho tệp, `ASSETS` cho nội dung tĩnh và `HOUSEHOLD_LIMITER`. Cấu hình trong checkout là dự kiến triển khai. Kiểm tra trạng thái thực tế và phiên bản đang chạy trước release. Worker production dùng cron `0 1-5,22,23 * * *` và `*/5 * * * *`. Worker chọn giờ Berlin thích hợp cho từng việc.

`AUTOMATION_CLIENTS` và Cloudflare Access bảo vệ automation client; `OPENAI_API_KEY`, secret cổng gia đình và các credential khác được cấu hình riêng theo môi trường, không lưu trong Git. Xem [hướng dẫn credential](ops/AUTOMATION-CREDENTIALS.md) và [truy cập](ops/ACCESS.md); xác minh lại vì tài liệu lịch sử có thể mô tả client đã nghỉ.
