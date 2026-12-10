# Bảo trì tri thức

## Nghiệm thu staging

Sau khi bản thay đổi được duyệt, sao lưu D1 staging và áp migration `0023_knowledge.sql` lên staging. Deploy Hub và MCP staging cùng bản mã. Xác nhận health, migration và kết nối OAuth trước khi thử lịch.

Tạo kết nối MCP mới trong ChatGPT với URL Worker MCP staging đã được kiểm chứng. Đăng nhập tài khoản quản trị Hub và chọn scope `hub:knowledge`. Dùng kết nối riêng cho Knowledge để dễ thu hồi. Kiểm tra danh sách công cụ có 11 thao tác Knowledge và thử từ chối bằng một tài khoản thường.

Tạo tác vụ thử một lần trong ChatGPT Work. Trong cùng lượt chạy, yêu cầu gọi inventory, mở một trang nguồn công khai và mở bản nháp cho sổ kiểm thử. Xác minh bản nháp trong lịch sử D1. Ghi thời gian bắt đầu, số công cụ chạy được, yêu cầu duyệt ghi, và thử lại sau khi access token hết hạn. Xác minh giờ theo Europe/Berlin. Tác vụ định kỳ chỉ bật sau khi chạy thật đến lúc probe đạt và một câu hỏi được đóng trên staging.

Nếu K0 đạt, dùng prompt trong `integrations/runner-prompts/knowledge-maintainer.md` cho lịch hằng tuần vào Chủ nhật lúc 02:00 Europe/Berlin. Kiểm tra R1 trong Scheduled và tắt nếu còn chạy. Nếu K0 trượt, ghi nguyên nhân và dùng hướng runner REST theo plan trước khi cấu hình lịch production.

## Production

Thực hiện riêng từng bước đã được duyệt trong plan. Endpoint production là `https://learn.unhuman.cc/mcp`. Cấu hình OAuth production chỉ công bố scope tác vụ `hub:knowledge`. Dùng một kết nối ChatGPT Work riêng cho production và kiểm tra đủ 11 công cụ Knowledge trước khi tạo lịch.

## Thứ tự triển khai pilot chỉ đọc

Triển khai Worker hỗ trợ reader riêng lên staging rồi kiểm tra bằng tài khoản demo. Sau khi staging đạt và bản phát hành production được duyệt, triển khai từ tag trước khi đặt secret riêng `KNOWLEDGE_READER_CLIENT` qua lời nhắc ẩn của Wrangler. Tạo ứng dụng Access riêng cho đúng đường dẫn preview, chỉ cho token được chỉ định; dùng audience của chính ứng dụng đó trong `KNOWLEDGE_READER_ACCESS_AUD`. Không thêm token vào luật chung `/api/automation/*` và giữ nguyên `AUTOMATION_CLIENTS`. Kiểm tra reader chỉ nhận bản tổng hợp qua GET preview, không truy cập tuyến khác. Kiểm tra xem có caller cũ dùng preview trước khi đổi chính sách ở Cloudflare; ứng dụng chính xác hơn ưu tiên ở đường dẫn đó.

Để tắt reader, xoá secret và audience riêng rồi thu hồi service token của nó. Nếu cần trả preview về đường dẫn Access cũ, tắt hoặc gỡ ứng dụng Access chính xác; xoá secret không thay đổi chính sách ở Cloudflare. Có thể quay lại phiên bản Worker trước mà không cần gỡ mục nào của reader này khỏi `AUTOMATION_CLIENTS`. Xem [hướng dẫn cấu hình và xoay vòng reader](AUTOMATION-CREDENTIALS.md#independent-knowledge-preview-reader).

## Gói nguồn nội bộ đã duyệt

Trong mục quản trị Tri thức, xác nhận thêm từng gói từ danh mục cố định trong mã. Learn không tải URL do người học hoặc heartbeat gửi. Gói phải trỏ đến nguồn công khai chính thức đã mở và tóm tắt; phiên bản có sửa nội dung phải có mã gói mới. Hệ thống tạo bản nháp, kiểm tra và kích hoạt qua cùng lịch sử tri thức. Nếu yêu cầu lặp lại sau khi gói đang có hiệu lực, không tạo nguồn mới. Gói có thể chuẩn bị trước khi có sổ phù hợp.

Sổ hiện có và sổ tạo sau dùng nguồn theo chủ đề, không theo danh sách sổ cố định. Gói mới chỉ bổ sung cho sổ thường đang hoạt động theo chính sách sổ cho phép nguồn bổ sung, không có liên kết người giám hộ và đã có hồ sơ người lớn. Sổ chỉ dùng nguồn của mình, sổ có nội dung nhạy cảm, hồ sơ trẻ và hồ sơ có người giám hộ không được tự đưa vào. Chọn chế độ chỉ dùng nguồn của sổ sẽ chặn gói ngay cả khi đã được xếp vào lượt soạn. Nếu chưa có chủ đề khớp hoặc chưa có tài liệu, sổ hiển thị thiếu nguồn thay vì báo đã có tri thức.

Lịch Chủ nhật và reader Unix vẫn chỉ đọc số đếm theo phạm vi cũ. Không chuyển quyền thêm nguồn, nội dung, mục tiêu hoặc tên sổ tới lịch. Quản trị thấy số lượng theo trạng thái trong app. Muốn thu hồi gói, dùng quy trình kiểm tra và lùi phiên bản Tri thức sẵn có; không xóa bài cũ.

### Quyền của chủ Learn và cách tạm dừng

Triển khai mã kể cả migration `0056` không tự bật gói hay xác nhận hồ sơ. Chỉ định đúng tài khoản/hồ sơ của chủ Learn qua binding bí mật `KNOWLEDGE_BUNDLE_OWNER` (JSON đúng hai trường: `ownerId` là ID đang hoạt động, `sha256` là SHA-256 của một mã ngẫu nhiên 32 byte biểu diễn dạng 64 ký tự hex thường). Chủ Learn giữ riêng mã trong trình quản lý mật khẩu; không nhập mã thô vào binding, không dán vào chat, log hay địa chỉ URL. Tài khoản thường phải có quyền quản trị thực. Chế độ gia đình còn phải có PIN quản lý đã cấu hình và phiên quản lý hợp lệ; cookie quản lý/PIN dùng chung không thay thế mã riêng của chủ Learn.

Trong **Tri thức → Ai được dùng gói công khai?**, chỉ xác nhận đúng hồ sơ có người học từ đủ 18 tuổi và đã đồng ý. Vai trò mặc định `adult` không chứng minh tuổi và không tự bật cho ai. Chủ Learn nhập lại mã cho mỗi hành động: cho phép, thu hồi, xác nhận thêm từng gói, tạm dừng và bật lại. Một hồ sơ đã được xác nhận có thể dùng danh mục tự động trong các sổ hiện hữu và sổ mới khi phù hợp với cả quy tắc từng sổ và truy vấn bài học; hồ sơ mới vẫn cần xác nhận. “Có nguồn cùng chủ đề” không khẳng định nguồn thật sự phù hợp với từng bài. Không dùng nguồn khi chưa có ghi chú được truy vấn tìm thấy.

**Tạm dừng tất cả gói** chặn chọn lại và chặn bài đang chờ nếu phụ thuộc vào gói; dùng được kể cả khi gói là phiên bản Tri thức đầu tiên. Quyền đã rút không được cấp lại khi bật lại danh mục. Không thu hồi bài đã giao hoặc yêu cầu đã gửi tới nhà cung cấp. Các gói được lưu với cả khoá sổ và khoá chủ đề cũ để trống; Worker phiên bản cũ không đọc được gói qua các đường ghép sổ/chủ đề, kể cả khi bản Tri thức vẫn hoạt động. Chỉ phiên bản mới dịch từ mã danh mục cố định và kiểm tra quyền hiện tại. Trước khi phục hồi D1 bằng bản cũ, phải xem lại quyết định cấp quyền và tạm dừng, tránh khôi phục nhầm phê duyệt đã rút. Bản sao lưu từng hồ sơ không chuyển quyền xác nhận sang cài đặt khác; sau phục hồi dạng này cần xác nhận lại ở cài đặt đích.

Không có bộ quét URL hay đặt lại lịch. Sau lần xác nhận gói, việc soạn bài sử dụng kho đã duyệt tự động khi tìm thấy ghi chú cần thiết. Khi có ấn bản mới, cần xem nguồn công khai, chốt mã gói mới và xác nhận riêng; không tự đưa bản sửa chưa duyệt lên live.

Trước khi gỡ binding điều khiển, tạm dừng danh mục nếu muốn dừng dùng các gói đang có hiệu lực. Gỡ binding chỉ ngăn hành động quản trị mới, không phải lệnh thu hồi.

Gói đã bỏ bằng khôi phục phiên bản không thể được đưa trở lại qua thao tác khôi phục chung của quản trị/API. Chủ Learn cần xác nhận thêm lại đúng gói; lịch sử vẫn được giữ. Gói chỉ được chọn khi nội dung truy vấn khớp cụm từ chuyên biệt đã rà của ghi chú, không chỉ vì cùng chủ đề hoặc có từ nối phổ biến. Ví dụ, bài gọi món không tự nhận ghi chú cấu trúc đề HSK; bài tìm hiểu cấu trúc đề mới có thể dùng ghi chú đó.
