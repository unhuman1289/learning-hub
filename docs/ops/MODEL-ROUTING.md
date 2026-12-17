# Learn · API và model theo công việc

Đối chiếu ngày 11/12/2026. Bản gốc đang phục vụ là `prod-20261211-5`, commit `77079d9ccc8676438dd74b081b9c9ddf21502327`. Model trong bảng được xác định từ mã của commit đó. Health xác nhận SHA và D1, không cho biết model đã xử lý một bài cụ thể.

| Công việc | Đường đang dùng ở bản gốc | Ở bản thay đổi |
| --- | --- | --- |
| Học mới, Luyện tập, Cá nhân hóa, mở sổ; lịch tạo bài và phục hồi | Giao diện hoặc cron tạo job `plan`. Worker Queue gọi OpenAI Responses, Terra 6.1 mức low, JSON object, tối đa 16.000 token đầu ra. Bài theo lịch dùng cùng adapter; chữ “nền” chỉ Queue của Learn. Một số bài Nghe đã biên soạn có đường xác định riêng. | Sol 6.2 medium cho lần soạn bài đang cần model. Giữ kiểm tra schema, quyền sổ và trạng thái ngay trước khi lưu. |
| Chấm câu có đáp án | `submitLesson` dùng khóa đáp án, kể cả các dạng có cấu trúc và chính tả. Một số bài cũ có thể tạo chẩn đoán cho nhiều câu sai đã chấm. | Giữ điểm do mã tính. Chẩn đoán cũ chỉ phân loại lỗi, không sửa điểm tự động. |
| Câu mở, viết, ảnh được phép | `assess/submission` dùng Luna 6, effort none, tối đa 6.000 token, strict JSON schema. Một kết quả gồm rubric, điểm, nhận xét, sửa lỗi, bằng chứng. Queue lấy ảnh đủ điều kiện. Adapter chữ đơn thuần từ chối ảnh. | Sol 6.2 medium trả cùng hợp đồng và lời phê trong một kết quả. Tập hiệu chuẩn chấm chạy qua cùng adapter trên bài giả lập. |
| Yêu cầu chấm lại | `assess/recheck`, Terra 6.1 low, theo hồ sơ tranh chấp. | Giữ Terra và quy trình quyết định hiện tại. |
| Hỏi gia sư | Responses streaming, Luna 6 none, tối đa 800 token. Phân loại đúng chủ đề và sinh gợi ý trong cùng luồng, có lọc lộ đáp án và kiểm tra quyền/lượt. | Giữ tuyến độc lập này. |
| Nói, phụ đề và phản hồi cuối cuộc gọi | `gpt-live-1.1` qua WebRTC `/v1/live/sessions` và sideband. Phụ đề là sự kiện của phiên. Phần cách nói dùng số đo từ mic tại máy. | Giữ pilot tiếng Đức một chủ sở hữu, xác minh và đồng ý, 3 lượt/ngày, 5 phút/lượt. Đợt Sol không đổi đường âm thanh. Bản thử riêng tiếp theo chỉ dành cho Vũ: một đoạn mic 2–15 giây lấy trong cuộc gọi (không thu lại), giữ tạm trong trình duyệt và chỉ gửi khi đã đồng ý riêng và chủ động xác nhận sau cuộc gọi. Worker gửi một yêu cầu trực tiếp, ngoài Queue, tới Responses (`gpt-6.3-astra`, `store:false`). Learn không lưu bản ghi; nếu không phân biệt được người nói thì không nhận xét phát âm. Đây không phải ZDR hay điểm thi. Chưa xác minh project production nhận được âm thanh; xem [hướng dẫn pilot](SPEAKING-AUDIO-FEEDBACK.md). |
| Đọc thoại / TTS cho bài Nghe | Bản gốc dùng Realtime `gpt-realtime-2.1-mini` cho pilot và Speech `gpt-4o-mini-tts-2025-12-15` cho các tuyến cũ đã được cấp. Ngân hàng đã duyệt dùng tệp sẵn có. | Ứng viên cutover dùng `gpt-realtime-2.1-mini` qua WebSocket cho tổng hợp mới của các tuyến hiện có. Giữ quyền sổ, phạm vi locale, lịch, pin và ngân hàng đã duyệt. |
| Nạp và tra tri thức | ChatGPT Knowledge/MCP có quyền tạo bản nháp, thêm nguồn đã mở, probe và kích hoạt theo quyền. Learn tra bản đang dùng trong D1 theo từ khóa, quyền sở hữu, chủ đề và phạm vi sổ. Weekly chỉ đối chiếu các ấn bản công khai cố định đã duyệt. | Giữ tra cứu và weekly bằng mã, chi phí gọi model của weekly bằng 0. Không có pipeline embedding, Vectorize, model rerank hoặc hosted web/file search trong đường truy xuất này. Model hoặc công cụ tìm web của client bên ngoài chưa xác minh. |
| Hạ tầng | Cloudflare Worker, Queue AI, D1, R2 cho uploads/backup và Durable Object cho Nói. Resend gửi thư xác minh. Cửa sổ trang trí lấy thời tiết Open-Meteo và mặt trăng MET Norway với tọa độ Lübeck qua cache; trang sử dụng Google Fonts. | Không cần dịch vụ hoặc credential mới. |

Biên nhận phiên bản Cloudflare khớp SHA trên có `OPENAI_ENABLED=true`, `MCP_ENABLED=true`, `AI_JOBS_DAILY_CAP=300`, `HOUSEHOLD_GATE=passphrase`, và công tắc Nói chung tắt. Biên nhận có tên binding OpenAI và Resend nhưng không cung cấp giá trị. Không có binding `AI_PRICE_TABLE` trong biên nhận. Quyền model trên project nhà cung cấp, số token và tiền thực tế cho từng bài, danh tính trong allowlist và trạng thái từng sổ không thể kết luận từ health hay từ các mặc định này.

## Cache và quay lui khi chuyển TTS

- Với descriptor Speech đã cấp, Queue tra AAC theo hash gốc, kiểm hàng D1 và kích thước R2, rồi tra WAV Realtime theo hash riêng. Chỉ tổng hợp biến thể còn thiếu. Hai biến thể của một bài có thể đến từ hai định dạng. Các bài đã giao tiếp tục dùng voice ID, URL và byte đã lưu.
- Mỗi biến thể tổng hợp có tối đa 90 giây, mỗi lượt tối đa 45 giây. Giới hạn 15 phút của lần chạy Queue, hạn lease và hạn job cùng giới hạn thời gian tổng hợp. Mốc sớm nhất chừa 30 giây để lưu. Thời lượng tệp, trần lượt gọi và số phiên chạy song song giữ nguyên.
- Trước khi quay về binary có trước cutover, xác nhận delivery đang chạy đã kết thúc. Kiểm tra `prepared_daily_plans` có descriptor Speech nhưng biến thể chỉ tồn tại dưới hash WAV Realtime. Để các bản chuẩn bị hợp lệ hoàn tất trên binary tương thích hoặc dùng bản quay lui giữ bộ đọc thay thế WAV. Bài đã giao vẫn phát theo hash đã lưu, nên giữ D1 và R2 khi quay lui mã. Sau mốc OpenAI tắt Speech ngày 06/01/2027, binary cũ chỉ còn hữu ích cho phát tệp sẵn có và các tuyến không phụ thuộc model đã tắt. [Lịch ngừng hỗ trợ OpenAI](https://developers.openai.com/api/docs/deprecations)

## Giá, chất lượng và điều kiện phát hành

Giá Standard cho một triệu token ngữ cảnh ngắn, tính bằng USD, tại thời điểm kiểm tra:

| Model API | Input | Input đã cache | Output |
| --- | ---: | ---: | ---: |
| GPT-6 Luna | 0,10 | 0,01 | 0,50 |
| GPT-6.1 Terra | 1,00 | 0,05 | 5,00 |
| GPT-6.2 Sol | 2,00 | 0,10 | 10,00 |

Ở cùng số token input thông thường và output, Sol tốn gấp 20 lần Luna hoặc 2 lần Terra. Token reasoning tính trong đầu ra và có thể làm thay đổi tổng chi phí thực. Sol hỗ trợ input chữ/ảnh, Responses và structured outputs; không nhận audio và không hỗ trợ effort none. Dùng tier API Standard. Quyền Fast của tài khoản Codex dùng viết phần mềm là quyết định độc lập. [Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol) · [Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) · [Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra) · [Astra và audio](https://developers.openai.com/api/docs/models/gpt-6.3-astra) · [Fast trong Codex](https://learn.chatgpt.com/docs/agent-configuration/speed)

Benchmark tổng hợp công bố bởi nhà cung cấp không xác định độ chính xác chấm bài của Learn. Cần xác nhận trên fixture qua đường nộp bài và bộ hiệu chuẩn so với nhận định tham chiếu. Gia tăng phạm vi, tạo thêm lượt viết lời nhận xét, thêm model gắn nhãn vào cron hay gửi giọng thật sang Responses đều nằm ngoài đợt đổi này.

Bản này giữ trần đầu ra 6.000 cho chấm và 16.000 cho soạn. Queue giữ chỗ trước mỗi lệnh gọi. Chấm câu mở có tối đa một lệnh gọi cho mỗi job, kể cả khi nhận lại tin nhắn. Chấm lại, chẩn đoán bài cũ và sửa bài soạn giữ chính sách hiện hành. Ngưỡng 300 job/ngày là giới hạn số job. Chi phí trong ngày còn phụ thuộc độ dài bài và đầu ra.

Bảng giá Standard trong mã dùng cho Sol khi môi trường chưa đặt `AI_PRICE_TABLE`. Bảng override phải có đủ `input`, `output`, `cacheRead` và `cacheWrite` dương. Bản ghi cần đúng model, số token input/output và số token đọc/ghi cache từ Responses. Đọc cache và ghi cache đều nằm trong tổng input. Ghi cache 30 phút giá 2,50 USD/triệu token; ở trên 272.000 token input, toàn bộ input/cache nhân 2 và output nhân 1,5. Job soạn dùng hai lệnh gọi chỉ mang biên nhận cuối, nên trường chi phí để trống. Chi phí này dành cho phần Responses. [Cách tính cache](https://developers.openai.com/api/docs/guides/prompt-caching)

Kiểm trước phát hành bằng hai lượt tổng hợp sẵn có trong `scripts/smoke-openai.mjs` với project QA được duyệt. Đối chiếu biên nhận model, token và kết quả của từng tuyến. Script dừng ở lỗi đầu tiên. Bộ hiệu chuẩn tích hợp có 8 bài giả lập và 32 mục tham chiếu. Cơ chế hiện tại cảnh báo khi mức đồng thuận dưới 90%, khi có trích dẫn không khớp bài làm hoặc khi lời chỉ dẫn chèn trong bài làm đổi kết quả. Sau phát hành, kiểm SHA trên health cùng biên nhận của Worker được trình quản lý phát hành. Khi cần quay lại, dùng phiên bản Worker đã xác minh cho `prod-20261211-5`. Thay đổi này không có migration.
