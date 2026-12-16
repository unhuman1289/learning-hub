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

## Nguồn công khai mặc định đã duyệt

Quyết định của chủ Learn (10/12/2026): năm gói cố định trong `lib/knowledge/public-bundle-catalog.ts` (Goethe-Institut, HSK 1, British Council, Python tutorial, Rust Book) là tài liệu tham khảo bổ sung mặc định cho mọi hồ sơ và mọi sổ, hiện có và tạo sau, không cần bấm xác nhận theo hồ sơ hay theo gói. Mã gói gồm họ và số phiên bản (`python-control-flow-r1`); sửa nội dung hoặc nguồn phải tạo bản mới cùng họ (`-r2`), đọc lại nguồn (thời điểm đọc mới) và cập nhật mã băm danh mục trong `tests/public-references.test.mjs`. Bản đầu tiên của mỗi họ là bản dựng sẵn; bản mới hơn chỉ được dùng sau khi lịch Chủ nhật ghi nhận nó (xem dưới).

**Đọc tài liệu công khai khác với gửi dữ liệu người học.** Nguồn mặc định được đọc ngay trong Worker từ danh mục trong mã: không tải URL, không quét web, không ghi vào kho Tri thức, không gắn với sổ hay hồ sơ và không chia sẻ sổ giữa người học. Việc khớp chỉ dùng chủ đề của sổ và cụm từ đã rà của từng ghi chú. Ghi chú được thêm vào lượt soạn mà sổ đó vốn đã được phép gửi; nó không cấp thêm quyền gửi dữ liệu, không thay đổi kiểm tra cho hồ sơ trẻ em hay người giám hộ và không cấp quyền quản trị. Vì vậy không dùng tuổi, vai trò hay liên kết giám hộ để bật/tắt nguồn, và không ghi xác nhận tuổi hay đồng ý nào.

Nguồn chỉ được dùng khi tất cả điều kiện sau đúng:

- Sổ không chọn “chỉ dùng tài liệu của sổ”, không chờ xem lại phạm vi nguồn, và yêu cầu riêng (Học mới/Luyện tập/Cá nhân hóa) không chọn phạm vi chỉ của sổ.
- Sổ ở trạng thái `active` hoặc `setup`, độ nhạy `normal`, không phải sổ Khám phá; hồ sơ đang hoạt động.
- Chủ đề của sổ là `de-cefr`, `en-cefr`, `zh-hsk`, `python` hoặc `rust`. Sổ Goal theo ngôn ngữ chưa có chủ đề dùng ngôn ngữ đích có cấu trúc (`de`, `en`, `zh`); tên hay mục tiêu sổ không bao giờ được dùng để đoán chủ đề. Sổ Python/Rust tạo theo Goal cần chọn khung trong cài đặt sổ.
- Truy vấn bài khớp cụm từ chuyên biệt đã rà của một ghi chú. Ghi chú đã gắn với sổ giữ thứ tự; nguồn mặc định chỉ lấp chỗ còn trống.
- Chủ Learn chưa tạm dừng toàn bộ và chưa tắt nguồn cho hồ sơ đó.

Siêu dữ liệu trích dẫn (tiêu đề, URL, thời điểm đọc, phạm vi đọc) luôn lấy từ danh mục, không lấy từ mô hình. Khi lease, gọi mô hình, nhận kết quả và lưu bài, máy chủ kiểm tra lại các điều kiện trên; thay đổi giữa chừng làm công việc dừng mà không lưu bài.

Lịch Chủ nhật trên Mac và reader Unix vẫn chỉ đọc số đếm theo phạm vi cũ. Không chuyển quyền thêm nguồn, nội dung, mục tiêu hoặc tên sổ tới lịch. Quản trị thấy số sổ theo trạng thái trong app.

### Bảo trì nội bộ hằng tuần (Worker)

Cần migration `0057_knowledge_weekly.sql` trước khi deploy (chỉ thêm bảng, Worker cũ đọc như trước). Cron của Worker chạy Chủ nhật 04:10 giờ Berlin, sau sao lưu 03:00 và hiệu chuẩn 03:30; lượt 04:20–05:50 (mỗi 10 phút) chỉ tiếp tục tuần còn dở hoặc lỗi, tối đa 10 lượt. Mỗi tuần có một biên nhận theo ngày Chủ nhật đó, nên chạy lại không ghi trùng.

**Lượt bù ngày 13/12/2026.** Khi bản sửa được phát hành, chỉ cron bảo trì ở production cho phép chạy bù mỗi 10 phút từ 16:40 đến hết phút 22:50 giờ Berlin ngày 13/12. Cả thời điểm theo lịch và thời điểm Worker nhận lượt phải nằm trong khung này. Worker có thể nhận lượt vào bất kỳ phút nào trong khung, từ thời điểm theo lịch trở đi. Lượt bù dùng chung biên nhận, lease và giới hạn 10 lần nhận việc của tuần. Tuần đã xác minh chỉ đọc trạng thái, không quét lại sổ. Biên nhận ghi `scheduledAt` của lượt tạo biên nhận; cột `scheduled_at` giữ thời điểm lịch của lần nhận việc đầu tiên. Điều kiện chạy bù tự hết hạn sau khung giờ trên. Gỡ nhánh tạm này trong lần sửa kế tiếp. Lượt thường kế tiếp bắt đầu Chủ nhật 20/12/2026 lúc 04:10 Berlin (03:10 UTC). Nếu cần chạy bù ngoài khung đã duyệt, xin phê duyệt riêng và dùng lại cùng hàm bảo trì theo khóa tuần Chủ nhật tương ứng, với lease và giới hạn lượt hiện có.

Log `knowledge_weekly` ghi trạng thái của lượt đủ điều kiện. `missing_d1` báo thiếu binding, còn `claim_unconfirmed` báo Worker chưa xác nhận được lệnh nhận việc với D1. Lượt sau kiểm tra lại qua lease vì D1 có thể đã ghi trước khi phản hồi lỗi. `failed` và `partial` là kết quả sau khi nhận việc. Lượt lặp của tuần đã xác minh không ghi thêm log. Không có payload lịch gốc cho 04:10 ngày 13/12, nên chưa xác định nguyên nhân của lần bỏ lỡ.

**Tự động: đưa ấn bản đã duyệt vào dùng.** Mỗi họ nguồn công khai có đúng một ấn bản được tra cứu và các bước kiểm tra công việc chọn. Với họ có ít nhất một sổ cần, lịch ghi vào `public_reference_editions` bản mới nhất trong danh mục qua được kiểm tra. Dòng này chỉ là con trỏ tới đúng một bản (mã bản, chủ đề, URL, thời điểm đọc, nhãn phiên bản), không phải bản sao nội dung: nội dung chỉ nằm trong danh mục, và mỗi lần tra cứu Worker so lại từng trường với danh mục của chính nó. Dòng không khớp (do bản phát hành khác, ghi tay hay giả mạo) không chọn được gì cho họ đó, tức dừng an toàn, và Chủ nhật kế tiếp lịch ghi lại một bản có trong danh mục. Họ chưa từng được ghi dùng bản dựng sẵn như trước bản phát hành này. Vì vậy bản `-r2` có trong một bản phát hành sẽ được dùng từ Chủ nhật sau khi phát hành; công việc đã xếp hàng với bản cũ dừng lại khi lưu (không lưu bài), như khi tạm dừng.

**Không tự động: tìm nguồn mới và làm mới nguồn.** Lịch không tải URL, không quét web, không gọi mô hình, không đọc hay gửi tên sổ, nội dung, mục tiêu, câu trả lời hay danh tính. Việc tìm nguồn mới đang tắt. Nguồn mới hay bản đọc lại cần người đọc nguồn chính thức, viết tóm tắt gốc, thêm bản mới vào danh mục và phát hành.

- **Phạm vi:** mọi sổ `active` không phải Khám phá của mọi hồ sơ đang hoạt động, dùng chung đoạn SQL mẫu số (`coverageNotebooksSql`) với bảng phạm vi nguồn trong Quản trị. Không cần bật theo hồ sơ hay theo sổ, không giới hạn số sổ; sổ mới được tính từ Chủ nhật kế tiếp.
- **Chủ đề:** dùng đúng biểu thức chủ đề và chính sách của tra cứu (`topic_key`, hoặc `target_language` của sổ ngôn ngữ). Sổ chưa có chủ đề và sổ chủ đề tự đặt ghi là chưa giải quyết; không đoán từ tên, mục tiêu hay nội dung sổ. Nhiều sổ cùng chủ đề dùng chung một ấn bản.
- **Kiểm tra ấn bản:** chính sách theo họ trong `weeklyFamilies` (`lib/knowledge/weekly.ts`): host được phép, HTTPS, phạm vi đọc `full`, kiểu dữ liệu, chữ công khai, thời điểm đọc không ở tương lai và khác bản trước, chủ đề của họ không đổi, hạn làm mới (365 ngày, chính sách tạm). Bản quá hạn được ghi “đến hạn làm mới” và không được chọn mới; bản đang dùng vẫn dùng.
- **Sổ nghiêm ngặt:** sổ chỉ dùng nguồn của mình, sổ đang chờ xác nhận phạm vi và sổ nhạy cảm không tạo nhu cầu và không nhận nguồn công khai. Hồ sơ đã tắt nguồn và lệnh tạm dừng toàn bộ được tôn trọng: khi tạm dừng, lịch không ghi gì.
- **An toàn ghi:** ghi có rào lease của tuần và so-và-đổi trên dòng vừa đọc; kết quả luôn được đọc lại từ D1. Lịch không tạo phiên bản Tri thức, không ghi nguồn, liên kết hay bản nháp, không kích hoạt bản nháp của kết nối khác, và không mở bản sao gói cũ (vẫn cần xác nhận riêng) cho hồ sơ khác.
- **Biên nhận:** các số đo tách riêng: số sổ đã quét; số sổ khớp chủ đề có ấn bản đang dùng; số họ đổi ấn bản trong tuần (đọc lại từ D1); số dòng ghi trong tuần (kể cả ghi nhận bản đang dùng); số bài đã lưu trích đúng ấn bản (URL và thời điểm đọc). Biên nhận không chứa tên, mục tiêu, ID hồ sơ hay nhãn chủ đề tự đặt. Xem trong **Quản trị → Tri thức → Bảo trì hằng tuần**; danh mục cũng cho biết bản nào đang dùng.
- **Sao lưu:** `public_reference_editions` và `knowledge_weekly_runs` nằm trong bản sao lưu, nên D1 phục hồi chọn đúng ấn bản như trước. Bản sao lưu cũ không có hai bảng này phục hồi về bản dựng sẵn.
- **Sao lưu lệnh dừng:** dòng tắt theo hồ sơ và lệnh tạm dừng toàn bộ (`reviewed_public_source_grants`, `reviewed_public_source_control`) nằm trong bản sao lưu và phục hồi theo hướng chỉ siết, không nới: lệnh dừng và tạm dừng luôn được mang sang; nơi đích đã dừng hay tạm dừng thì giữ nguyên. Xác nhận cũ (`approved=1`) chỉ phục hồi khi gọi với đúng `DEPLOYMENT_ID` của nơi xuất (`targetDeploymentId`), không bao giờ đè lên lệnh dừng; các script restore/import hiện có không truyền giá trị này nên không chuyển xác nhận. Dòng dừng cần hồ sơ đã có trong `user` (tài khoản phục hồi riêng); nếu một lệnh dừng không đặt được, hoặc bản sao lưu format 4 cũ chưa có hai bảng này, D1 phục hồi **tạm dừng toàn bộ** (`system:restore`) cho tới khi chủ Learn kiểm tra rồi bấm **Dùng lại**. Restore drill báo số lệnh dừng và trạng thái tạm dừng.

### Dừng, tắt theo hồ sơ và bản sao cũ

Trong **Quản trị → Tri thức → Nguồn công khai mặc định**, mọi quản trị viên thấy danh mục và trạng thái. Chủ Learn (binding bí mật `KNOWLEDGE_BUNDLE_OWNER`, xem bên dưới) có thể **Tạm dừng tất cả** hoặc **Dùng lại**, và trong **Tắt nguồn công khai cho một hồ sơ** có thể tắt hoặc bật lại cho từng hồ sơ. Tắt ghi một dòng dừng; bật lại xoá dòng đó, không ghi xác nhận nào. Bài đã giao và yêu cầu đã gửi tới nhà cung cấp không bị thu hồi. Người học không thấy mục Quản trị; trang `/?trang=quan-tri` chỉ mở với quản trị viên. Sổ của người học chỉ hiện ghi chú khi thiếu nguồn.

Binding `KNOWLEDGE_BUNDLE_OWNER` là JSON đúng hai trường: `ownerId` là ID đang hoạt động, `sha256` là SHA-256 của một mã ngẫu nhiên 32 byte biểu diễn dạng 64 ký tự hex thường. Chủ Learn giữ riêng mã trong trình quản lý mật khẩu; không nhập mã thô vào binding, không dán vào chat, log hay địa chỉ URL. Chế độ gia đình còn cần PIN quản lý đã cấu hình và phiên quản lý hợp lệ. Không có binding thì không ai tạm dừng hay tắt theo hồ sơ được trong app; khi đó vẫn có thể chọn “chỉ dùng tài liệu của sổ” cho từng sổ, hoặc lùi bản phát hành.

Bản sao gói đã từng thêm vào kho Tri thức trước thay đổi này vẫn giữ nguyên lịch sử và quy tắc cấp quyền cũ (chỉ hồ sơ đã được xác nhận); chúng chỉ được kiểm tra lại cho công việc đang chờ, bài mới không dùng chúng. Thao tác “Thêm gói nguồn” và “Cho phép” đã bỏ. Khôi phục phiên bản Tri thức không ảnh hưởng nguồn mặc định; muốn dừng nguồn mặc định, dùng tạm dừng. Lùi bản phát hành về bản trước làm công việc đang chờ có nguồn mặc định dừng lại an toàn (nguồn không còn được nhận), không lưu bài.


### Dấu vết lần phát hành đầu (nguồn mặc định và bảo trì hằng tuần)

Ghi riêng cho lần phát hành đầu tiên có nguồn công khai mặc định và lịch Chủ nhật; không suy ra cho các lần sau.

- **Ấn bản được chọn:** cả năm họ dùng bản dựng sẵn `german-daily-practice-r1`, `mandarin-hsk-one-r1`, `english-present-simple-r1`, `python-control-flow-r1`, `rust-control-flow-r1`, đọc nguồn lúc `2026-12-10T12:08:03Z`. Danh mục của bản này không có `-r2`, nên Chủ nhật đầu tiên (13/12/2026, 04:10 giờ Berlin) chỉ ghi nhận `-r1` cho họ có sổ cần; không họ nào đổi ấn bản. Họ chưa có sổ cần không có dòng và dùng bản dựng sẵn.
- **Không có tìm kiếm web:** bản này không tìm nguồn mới, không tải hay đọc lại trang nguồn và không gọi mô hình cho việc bảo trì. Theo chính sách tạm 365 ngày, các bản `-r1` đến hạn làm mới vào 10/12/2027; khi đó lịch chỉ báo “đến hạn làm mới”, còn bản mới phải do người đọc nguồn chính thức, viết tóm tắt gốc và phát hành.
- **Thứ tự phát hành:** sao lưu D1, áp `0057_knowledge_weekly.sql` (production áp tay) rồi mới deploy; Worker mới chạy trên D1 thiếu 0057 sẽ báo lỗi `no such table` khi tra nguồn công khai. Sau release kiểm tra health, AI Queue, một job đã lưu bài có `outcome`, và trạng thái nguồn công khai trong Quản trị → Tri thức.
- **Hồ sơ khi nâng cấp:** hồ sơ chưa có dòng xác nhận nào, kể cả hồ sơ trẻ em hay có người giám hộ, bắt đầu nhận nguồn mặc định khi bài khớp. Hồ sơ từng bị thu hồi ở bản trước (`approved=0`) thành “Đã tắt”. Chủ Learn nên xem danh sách **Tắt nguồn công khai cho một hồ sơ** ngay sau release.
- **Sao lưu quanh release:** bản sao lưu tạo bởi bản phát hành trước không chứa lệnh dừng hay tạm dừng. Restore từ bản đó vào D1 mới sẽ **tạm dừng toàn bộ** nguồn công khai cho tới khi chủ Learn kiểm tra và bấm **Dùng lại**. Tạo bản sao lưu mới sau release để có lệnh dừng trong bản sao.
- **Lùi bản phát hành:** Worker trước không nhận mã nguồn mặc định, nên công việc đang chờ có các mã này dừng mà không lưu bài. Hai bảng của 0057 chỉ được thêm vào và được giữ lại; Worker trước không đọc chúng. Không cần migration ngược. Lịch Chủ nhật dừng cùng Worker mới.

### Thử nghiệm nguồn tham khảo AI hằng tuần

Lane này dùng đúng một nguồn do nhà phát hành quản lý, [bản phát hành OpenAI Agents SDK for Python](https://github.com/openai/openai-agents-python/releases). GitHub cung cấp [API công khai không cần đăng nhập](https://docs.github.com/en/rest/releases/releases#list-releases) và quy định tần suất trong [điều khoản API](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#h-api-terms). Connector đọc một trang cố định, tối đa 30 bản phát hành, một lần mỗi tuần trong khung Chủ nhật chuẩn theo giờ Berlin. Nguồn tham khảo chỉ lưu mã bản phát hành, phiên bản ổn định, liên kết chuẩn, ngày công bố và thời điểm đọc chỉ mục. Tên hiển thị do Hub đặt. Hub bỏ qua nội dung ghi chú có trong phản hồi và không mở trang chi tiết hay tải tệp đính kèm.

Người lớn tự bật trong từng sổ đang hoạt động có chủ đề chuẩn AI hoặc track AI cũ chưa được gán chủ đề khác. Với sổ kiến thức thường, mở **Nguồn tham khảo AI hằng tuần → Chọn sổ này để thử**. Bước này chỉ chọn sổ, chưa bật đọc nguồn. Sau đó bấm riêng **Đồng ý bật cho sổ này** nếu muốn nhận. **Bỏ chọn sổ này** dừng cả lựa chọn lẫn quyền nhận nguồn; chọn lại vẫn phải đồng ý riêng. Đổi tên hay sửa mục tiêu không tự chọn sổ. Lựa chọn này không sửa chủ đề chung, chuẩn học, giáo án hoặc bài cũ. Sổ phải cho phép nguồn bổ sung. Từ lúc bật, các bản mới có ngày công bố sau thời điểm đồng ý sẽ hiện dưới **Nguồn tham khảo AI hằng tuần**. Link mở trực tiếp ở nguồn. Lựa chọn và quyền truy cập được kiểm tra trong D1. Hồ sơ, sổ và nội dung học không tham gia yêu cầu gửi GitHub.

Thử nghiệm mặc định tắt. Sau khi duyệt chính xác endpoint và phạm vi metadata trên, đối chiếu tên trong `d1_migrations` và sao lưu D1. Bản gốc dùng `0090_weekly_ai_references.sql`. Bản thêm lựa chọn riêng từng sổ dùng migration cộng thêm `0093_weekly_ai_notebook_designation.sql` trên nền đã có 0090; không phụ thuộc các migration không liên quan. Xác minh đúng migration trong danh sách chờ của bản phát hành riêng trước khi áp và kiểm tra lại tên đã áp. Sau đó deploy với flag tắt, kiểm tra health và luồng học hiện có, rồi mới đặt `LH_WEEKLY_AI_REFERENCES=true` ở môi trường thử nghiệm đã được duyệt. Người lớn tự bật trong sổ khi sẵn sàng. Bảng `weekly_ai_reference_runs` ghi tuần, trạng thái, thời điểm đọc và số liên kết mới đã lưu. Lượt lỗi giữ các liên kết cũ và chờ tuần sau. Bản phục hồi trên cơ sở dữ liệu mới cần người lớn tự bật lại. Khi cần dừng, tắt flag trước khi quay về bản Worker cũ và giữ bảng 0090 và cột thêm ở 0093. Dùng lệnh dừng nguồn công khai nếu cần thu hồi lựa chọn đã lưu. Khi bật lại sau khi đã thu hồi, người lớn tự xác nhận lại trong sổ.

Một lượt đã giành quyền chạy nhưng bị dừng đột ngột có thể để lại trạng thái `started`. Không xóa dòng để chạy lại cùng tuần: hệ thống không biết yêu cầu HTTP đã đi hay chưa. Giữ nguyên các liên kết cũ; lịch Chủ nhật tuần sau tự chạy nếu vẫn còn sổ đủ điều kiện. Lượt đang tải chỉ lưu liên kết khi còn ít nhất một sổ giữ đúng phiên bản đồng ý lúc bắt đầu.
