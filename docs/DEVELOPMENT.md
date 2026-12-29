# Chạy Learning Hub với hồ sơ mẫu

Dùng Node 24 như CI và một worktree mới. Chạy các lệnh sau trong worktree đó.

```bash
node --version
npm ci
npm run dev:fresh
npm run dev:profiles
```

Mở http://localhost:5174/, chọn **Ếch thử** → **Tủ sách** → **Deutsch** → **Luyện thêm**. Trong ô **Hôm nay bạn muốn luyện gì?**, nhập “Ôn động từ khuyết thiếu trong tiếng Đức.” rồi bấm **Xin bài mới** một lần.

Trong Terminal khác, ở cùng thư mục và cùng phiên bản Node, dùng runner giả của hồ sơ này. Bài tự chọn cần loại `exploration`. Tạo một bản riêng của fixture trong thư mục demo. Chạy mẫu mặc định loại `new` cho yêu cầu này sẽ bị từ chối ngay ở bước kiểm tra với HTTP 422.

```bash
demo_dir="$(mktemp -d .wrangler/learn-demo.XXXXXX)" &&
node -e 'const demo = require("./fixtures/lessons/deutsch-modalverb.json"); demo.kind = "exploration"; require("node:fs").writeFileSync(process.argv[1], JSON.stringify(demo), {flag:"wx"})' "$demo_dir/extra.json" &&
npm run runner:fake -- --fixture "$demo_dir/extra.json"
```

Đợi đúng một job có trạng thái `succeeded` với một ID trong `outcome.extraLessonIds`. Khi **Mở bài** xuất hiện ở phần **Luyện thêm**, bấm vào và so ID trên đường dẫn `bai2` với ID vừa lưu. Bài chính đang học giữ nguyên. Nếu kết quả chưa rõ, kiểm tra lại yêu cầu và job theo ID trước khi thao tác tiếp.

Bản xem thử chỉ nghe trên loopback. Dữ liệu mẫu nằm tại `.wrangler/state-demo`.
Để thử từ dữ liệu mẫu mới, đặt cùng một giá trị `LEARNING_HUB_DEMO_STATE` dưới thư mục `.wrangler/` khi chạy `dev:fresh` và `dev:profiles`.
Cấu hình tự sinh nằm tại `.wrangler/demo-runner.json` và được Git bỏ qua.
Dùng `Ctrl+C` để dừng server. Nếu cổng 5174 đang bận, đặt `LEARNING_HUB_DEMO_PORT=5175` khi chạy cả `dev:profiles` và `runner:fake`.

Dùng runner giả để kiểm hợp đồng Job API v2 ở local. Tắt AI thật và chỉ dùng hồ sơ demo. Các lệnh staging còn trong mã dành cho lịch sử, không chạy lại.

Trước khi đề nghị phát hành, kiểm Worker đã build, luồng cổng gia đình trên origin thử ngoài localhost và [máy thật](ops/PHONE-CHECK.md). Xem [quy trình phát hành](ops/RELEASE.md) để kiểm CI, quyền, backup và khả năng quay lui.
