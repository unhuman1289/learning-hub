# Phát hành Learn sau khi ngừng staging

- Nhánh `codex/learn-release-policy-1228` tách tài liệu khỏi ứng viên tính năng. Mốc nguồn là `e2c0e197e708fb8ef2c72534254d492d46065665`.
- Chủ dự án duyệt áp dụng ngày 28/12/2026 lúc 15:54 Berlin. [Quy trình phát hành](../../ops/RELEASE.md) giữ yêu cầu CI đúng SHA, kiểm máy thật, backup đã kiểm chứng, khả năng quay lui và quyền phát hành riêng.
- Các thay đổi tài liệu cần người điều phối kế hoạch và reviewer xác nhận qua PR. Khi tích hợp, đối chiếu lại plan, các cổng project và quyền native. Không tự coi nhánh tài liệu là xác nhận của hệ thống cấp quyền.
- Kiểm app, CI cuối, thiết bị và đọc lại sau triển khai được ghi riêng cho từng bản. Trạng thái PR và quyết định phát hành theo biên bản thực tế.
