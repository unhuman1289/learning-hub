# Bài Nói: kiểm tra UI/UX và đơn giản hoá (11/12/2026)

Base: `bba77c905b93b5978319c927014b885dd51b240a` (prod-20261211-3). Ứng viên local, chưa push, chưa deploy. Chỉ dùng hồ sơ demo và kết nối giả: không mic thật, không thư thật, không cuộc gọi OpenAI.

Phạm vi giữ nguyên: chỉ hồ sơ người lớn Vũ trên đúng sổ tiếng Đức của pilot; công tắc tắt toàn cục (`SPEAKING_OWNER_PILOT`, `OPENAI_ENABLED`) vẫn chặn trước mọi thứ; đường cả nhà (đang tắt ở production) giữ nguyên hành vi, kể cả ô đồng ý trước cuộc gọi và nút xem lại phụ đề.

## Trước và sau

| Chủ đề | Trước (base) | Sau (ứng viên) |
| --- | --- | --- |
| Chỗ cài đặt | Mục "Xác minh bài Nói" riêng trong menu hồ sơ, cộng mã email ngay trong bài Nói | Một chỗ: Hồ sơ → Cài đặt cá nhân → Bài Nói (điện thoại và máy tính). Bỏ mục menu riêng |
| Đồng ý | Hai ô phải tick lại trước **mỗi** cuộc gọi; server chỉ kiểm cờ trong request | Người dùng tự tick và bấm "Bật Bài Nói" một lần trong Cài đặt. Lưu thành dòng chỉ thêm (`speaking_owner_consents`, 0063) với tài khoản, hồ sơ, sổ, project, mục đích, phiên bản, hash văn bản. Văn bản hay phạm vi đổi thì phải đồng ý lại. "Tắt Bài Nói" lúc nào cũng được, không bị giới hạn tần suất, và kết thúc cuộc gọi đang mở |
| Bài chưa cài đặt | Form mã email trong bài | Một câu và một nút "Mở Cài đặt Bài Nói" (mở hộp Hồ sơ ở đúng mục, tiêu đề được focus) |
| Màn sẵn sàng | Vai trò và tiêu chí trong phần gập, hai ô đồng ý, "Lượt gọi hôm nay: x/y" | Chủ đề, mục tiêu, gợi ý (server viết, không lộ tiêu chí chấm), "Bắt đầu gọi" và một dòng nhỏ "Còn x/y lượt hôm nay · tối đa 5 phút" |
| Hết lượt | Câu báo theo giờ Berlin | Như cũ, kèm giờ của máy khi máy không ở giờ Berlin; nút bị khoá trước khi xin mic |
| Sau cuộc gọi | "Xong bài" và "Lưu nhận xét" cạnh nhau; lưu cũng hoàn thành bài | Câu hỏi nghe (nếu có), rồi "Xem kết quả". Kết quả hiện trước; "Xong bài" là lần bấm riêng, không đổi mức |
| Rời trang hoặc hết giờ | Kết quả chỉ có trong bộ nhớ của room | Room giữ bằng chứng tối thiểu (đúng/sai, số lượt; không chữ, không âm thanh) trong `speaking_calls.evidence` tới khi lưu kết quả, nên mở lại bài vẫn xem được kết quả của lượt đó |
| Nhận xét | Chỉ theo chữ | Hai phần tách riêng: "Nội dung" (theo bản chép lời tự động) và "Cách nói" (đo từ âm thanh mic trên máy) |
| Bản chép lời | Không có sau cuộc gọi | Bản chép lời trong bộ nhớ khoảng 2 phút, gập dưới kết quả, nói rõ khi thiếu |

## Âm thanh hay chữ: đường hiện tại chứng minh được gì

**Đường Realtime phía server** (sideband WebSocket trong `build/speaking-call.ts`) chỉ nhận:

- chữ chép lời từng đoạn, kèm `start_ms` và `end_ms`;
- mốc thời gian của âm thanh Bột phát ra.

Nó không nhận âm thanh đầu vào hay đặc trưng âm thanh nào. Vì vậy phía server **không** suy ra được phát âm, độ rõ hay ngữ điệu. Muốn có các đánh giá đó thì phải thêm một nơi nhận âm thanh thô mới, mà nhiệm vụ cấm. Cũng không có bản tự đánh giá của model: không kiểm chứng được, và cần cuộc gọi thật.

**Tín hiệu cục bộ, tạm thời, có thể chứng minh** (`lib/speaking/delivery.ts`):

- Trình duyệt đọc mic của chính người học qua `AnalyserNode` trên cùng `AudioContext`, mỗi khung khoảng 40 ms. Mỗi khung chỉ cho ra:
  - độ lớn (dBFS);
  - cao độ (tự tương quan chuẩn hoá, 70–400 Hz).
- Các khung bị bỏ khi Bột đang phát, mic tắt hoặc trang bị ẩn. Âm của Bột và tiếng vọng không bị tính là người học.
- Một đoạn chỉ được tính là giọng nói khi ít nhất 30% khung của nó có cao độ, nên quạt, xe cộ hay tiếng gõ không tính.
- Từ đó có:
  - thời gian nói;
  - số lượt;
  - thời gian bắt đầu trả lời (trung vị);
  - số chỗ ngừng từ 1 giây trở lên và chỗ ngừng dài nhất;
  - độ rộng cao độ (phân vị 10–90, tính bằng nửa cung);
  - cuối câu đi xuống, đi lên hay ngang;
  - ước lượng số âm tiết mỗi giây.
- Dưới 6 giây giọng nói thì mọi số đo là null và trang ghi "Không đủ âm thanh để đo".
- Không bao giờ có điểm, nhận định ngữ điệu đúng hay sai, hay so với accent.
- Độ rõ khi phát âm được ghi rõ là "chưa được đo".
- Chỉ bản tóm tắt số rời trang. Server kiểm bằng zod: các trường cố định, có giới hạn, và phải nhất quán với `enough`. Mỗi cuộc gọi chỉ nhận một lần, trong lúc gọi hoặc trong 15 giây sau khi đóng. Mẫu âm thanh và khung không được lưu hay gửi đi.

Bằng chứng (`tests/speaking-delivery.test.mjs`, tín hiệu tổng hợp, tất định, cùng một "bản chép lời"):

```
fluent:   speechMs 14560, turns 4, latencyMs 520,  pauses 0, longest null, pitchRangeSt 4.4, ends {fall 4, rise 0}, syll/s 4.9
hesitant: speechMs 14560, turns 4, latencyMs 2040, pauses 4, longest 1480, pitchRangeSt 2.3, ends {fall 0, rise 8}, syll/s 3.0
```

- Im lặng, nhiễu băng rộng lớn, tiếng click, và 3,6 giây giọng thật đều cho `enough:false` và không có số đo nào.
- Âm thanh lớn của Bột trong các khung bị bỏ cho ra đúng cùng bản tóm tắt với khi im lặng.
- Bản tóm tắt bị chèn bản chép lời hay mẫu âm thanh thì bị từ chối.

Giới hạn: đây là số đo mô tả, chưa được kiểm định với người chấm. "Cuối câu đi lên/xuống" là hình dạng cao độ đo được, không phải đánh giá ngữ điệu đúng. Echo cancellation của trình duyệt có thể làm lệch số đo. Trình duyệt không có `getFloatTimeDomainData` trên AudioContext thật thì trang ghi "Không có số đo".

## Đếm lượt

- **Khi nào tính.** Một lượt được tính khi `POST /api/speaking/calls` nhận cuộc gọi sau "Bắt đầu gọi", tức là sau khi xin mic và có SDP offer. Không tính: mở bài, tải lại trang, từ chối mic, hay gửi lại cùng `requestId`. Lỗi nhà cung cấp sau khi đã nhận vẫn tính, như hành vi cũ đã được nói rõ.
- **Cách kết thúc nào cũng chỉ tính một lần.** "Kết thúc", rời trang, ẩn trang, bộ đếm 5 phút trên trang, và alarm hạn 5 phút của room đều chỉ đóng đúng cuộc gọi đó.
- **Tối đa 3 lượt mỗi ngày Berlin.** Lượt thứ 4 bị chặn trước khi xin mic.

## Thay đổi riêng tư và lưu giữ

Thêm mới, đã ghi trong thông báo và trong `docs/ops/SPEAKING-OWNER-PILOT.md`:

- `speaking_owner_consents`: lịch sử đồng ý.
- `speaking_calls.evidence`: bằng chứng tối thiểu, chỉ giữ tới khi lưu kết quả.
- `speaking_history.delivery`: số đo cách nói.

Không thêm nơi nhận âm thanh thô, bản ghi âm hay bản chép lời lưu trữ. Lưu giữ hiện có không đổi: OpenAI tối đa 30 ngày, không phải ZDR, `store:false`. Kết quả cũ không bị viết lại.

Bản chép lời sau cuộc gọi dùng bộ đệm riêng trong bộ nhớ (`lib/speaking/transcript.ts`):

- Bộ đệm phụ đề cũ chỉ giữ 96 đoạn và cắt mất câu mở đầu. Bộ đệm mới giữ tới 2000 đoạn hoặc 40 000 ký tự, ưu tiên giữ phần đầu.
- Nhận thêm chữ trong 3 giây sau khi gác máy.
- Ghi rõ khi phần cuối bị bỏ, khi nối lại, hoặc khi room khởi động lại giữa chừng.
- Chỉ trả về sau khi kết quả đã lưu, và hết sau khoảng 2 phút.

## Kiểm thử đã chạy (trên bản build cuối của nhánh)

- `npm test`: 1230/1230. Kiểm thử mới:
  - đồng ý: chỉ hồ sơ thì không bật được; hash sai cho 409; bấm hai lần chỉ một dòng; tắt kết thúc cuộc gọi đang mở; văn bản hay sổ đổi thì phải đồng ý lại; người giám hộ, vai trò hay email đổi thì đồng ý kết thúc;
  - tắt giữa cuộc gọi chặn nối lại, phụ đề và bản chép lời;
  - số đo cách nói;
  - bằng chứng được giữ và bị xoá;
  - "Xong bài" phải bấm riêng, và không hoàn thành được khi chưa đủ dữ liệu;
  - đếm lượt: mở bài, gửi lại cùng request, và ngày Berlin mới;
  - hạn 5 phút đóng cuộc gọi chỉ bằng alarm và tính đúng một lần;
  - bản chép lời khi tắt phụ đề, 110 đoạn: giữ câu đầu và đoạn lúc gác máy, không có chữ trong D1.
- `npm run typecheck`: sạch.
- `npm run lint`: không có lỗi; còn hai cảnh báo có sẵn ở file không đổi.
- `npm run build`: thành công.
- Playwright: iPhone 13 (WebKit), Pixel 7 (Chromium), Chrome desktop 1280×800:
  - `speaking-owner` 15/15;
  - `speaking-owner-device` 3/3: Cài đặt, đăng nhập đã ghi nhớ, từ chối mic không tính, ba lượt kết thúc bằng "Kết thúc", rời trang và hết 5 phút trên đồng hồ trang giả lập (mỗi lượt tính một lần), lượt 4 không xin mic, tắt rồi đăng xuất;
  - `speaking-owner-mail` 3/3.
- Playwright đường cả nhà và bài ngôn ngữ, trên bản build cuối: `speaking` 22/22, `speaking-link` 16/16, `speaking-declaration` 6/6, `language` 12/12. Đường cả nhà giữ màn sẵn sàng mới khi mở lại bài; chỉ pilot của chủ tài khoản tự mở kết quả lượt trước.
- Impeccable `detect` trên các file UI đã đổi: 2 phát hiện, đều có sẵn và không thuộc Bài Nói (viền trang đọc, huy hiệu sách); base cho đúng 2 phát hiện này.

## Chưa xác nhận được

- **Chưa chạy trên máy và mạng thật.** Chưa thử mic thật, Safari iPhone thật, Chrome Android thật, trình duyệt trong Zalo/Messenger, thư thật, hay giọng nói thật qua OpenAI. Số đo cách nói chưa được thử với giọng người thật qua echo cancellation.
- **Kiểm thử bỏ qua một lần tải lại trang có sẵn.** Lần vào hub đầu tiên sau khi chọn hồ sơ chỉ qua API (không qua màn chọn hồ sơ) tự tải lại một lần qua `BroadcastChannel`. Các spec đặt `lh-offline-profile` giống màn chọn hồ sơ. Hành vi này có sẵn từ trước và không đổi ở đây.
- **Một permit cho mỗi người học.** Mở lại trên máy B thì cuộc gọi đang chạy trên máy A kết thúc ở alarm kế tiếp, như hành vi cũ.
- **Migration 0063 phải áp tay trước khi phát hành.** Sau khi áp, Vũ phải bật Bài Nói trong Cài đặt một lần, kể cả trên máy đã ghi nhớ.
