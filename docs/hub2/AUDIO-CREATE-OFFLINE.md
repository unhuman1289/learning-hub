# Ghi âm thanh và báo cáo đối chiếu ngoại tuyến

Bản thử trên schema 0108. Giữ HOLD. Chưa có bằng chứng về quyền ghi độc quyền ở cấp kho.

## Ghi trong ứng dụng

`lib/audio/create.ts` nhận chín loại yêu cầu cố định. Queue và API gọi `uploadAudio`. Hai luồng sao lưu gọi `captureListeningExport`. QA có đặt chỗ và WAV. Goal có đặt chỗ tạo gói, gói JSON, đặt chỗ xuất bản và WAV xuất bản. Tệp bài làm và bản xuất D1 trong BUCKET nằm ngoài phạm vi.

Hàm kiểm tra đích trước khi ghi và có thể ném lỗi ngay ở bước này. Khi đích hợp lệ, hàm gọi ghi một lần với điều kiện khóa chưa tồn tại. Kết quả `created` cần phản hồi khác null, đúng khóa, đúng số byte và có mã phiên bản không rỗng. `existing` là phản hồi điều kiện không thỏa, chưa xác minh nội dung. `unconfirmed` là phản hồi thiếu bằng chứng hoặc lỗi trong bước ghi. Hàm `createAudioObject` chuyển kết quả về object, null hoặc lỗi để từng luồng giữ nguyên cách kiểm tra tiếp theo. Chưa thể kết luận đã gắn với bài hay bản xuất chỉ từ kết quả ghi. Đường ghi bài dài vẫn dùng biên nhận gốc 0108 và các bước xác minh sẵn có. Không tự ghi lại khi chưa rõ kết quả.

## Đối chiếu

Chạy từ thư mục gốc với Node 24 và dependencies cục bộ.

```sh
node --experimental-strip-types --test tests/audio-create.test.mjs tests/audio-inventory.test.mjs
```

`audioInventory(reader, asOf)` và `audioObservations(reader, asOf, sources)` trong `scripts/offline/` chỉ nhận bộ đọc SQLite đồng bộ đã bật query_only. Bộ đọc có get và all. asOf là Date. Báo cáo chỉ trả số đếm và null. Không đưa kết quả vào đường phát, ghi hay quyết định xử lý tệp.

- Báo cáo cơ sở đếm liên kết theo hash. Mỗi lượt làm gắn với hai giọng của câu, không suy đoán giọng đã nghe. Mốc 168 giờ tính từ lần nộp đã xác minh mới nhất trong các lượt quan sát được. Khi thiếu ngày hợp lệ, điểm hiện hành hoặc còn lượt chờ thì bài không có mốc tổng hợp. Điểm chấm muộn không dịch ngày nộp.
- Báo cáo bổ sung dùng object_key, object_version và voice_role đã ghi. Đối chiếu digest và kích thước riêng. Liên kết bài theo vai trò và hash là quan sát từ 0108. Schema này không lưu phiên bản riêng tại từng lượt làm. Đếm riêng lượt mới trong 168 giờ, bài mở, giọng dùng chung và lượt chờ, kể cả khi có lượt cũ.
- Mọi nguồn bổ sung đều tùy chọn. `restored` là bộ đọc độc lập, chỉ so sánh liên kết và trạng thái quan sát được. `exports` là danh sách ListeningCustodyReceipt. Đếm riêng số bản WAV và số liên kết bản xuất quan sát được. Tổng ngoài kho dữ liệu vẫn chưa biết.
- `previousWrites` nhận quan sát đã có với state, observation tùy chọn và các trường OriginalListeningVoice nếu biết. `absent` chỉ mô tả quan sát tại một thời điểm. `prepared` và `writing` nhận referenceId và bộ ba định danh phiên bản ở trên. Mỗi nguồn thiếu trả null. Không có nhật ký bền vững mới, không tự truy vấn kho hoặc suy ra liên kết còn thiếu. Nguồn không đầy đủ chỉ cho số đếm quan sát được.
- Không tự tạo biên nhận hay đổi lịch sử. Chưa bao phủ tác vụ ngoài ứng dụng, phiên bản Worker khác, quyền ở kho, dữ liệu thật hoặc độ đầy đủ của nguồn ngoài. Không triển khai hoặc kích hoạt quy trình vận hành.

## Cách đọc số liệu khi thiếu bằng chứng

- Số phiên bản WAV quan sát được dùng archiveKey, archiveVersion và voice_role. Liên kết bản xuất cần thêm environment, deploymentId, backupId và snapshotSha256. Vẫn đếm các định danh này khi thiếu thông tin khác. Nguồn không được cung cấp trả null. Danh sách rỗng cho biết đã quan sát 0 dòng trong mẫu.
- `incompleteExportHeaders` đếm bản thiếu hoặc sai version, canonicalVersion, trường định danh, scope, format, exportedAt hoặc danh sách voices. `incompleteExportRecords` còn tính cả bản có ít nhất một giọng thiếu bằng chứng. `incompleteArchiveRows` kiểm tra từng giọng theo ListeningCustodyVoice, gồm phạm vi, khóa và phiên bản gốc, vai trò, hash, kích thước, digest và hai trường lưu trữ.
- `exportRowsMissingEvidence` đếm mỗi dòng thiếu thông tin bản xuất hoặc giọng một lần. Chỉ dòng đủ cả hai phần mới đi vào số khớp hoặc không khớp với bản ghi gốc nhất quán trong mẫu hiện tại. Các giọng cùng bản xuất được đối chiếu độc lập. `incompletePriorWrites` tách lần ghi thiếu trường OriginalListeningVoice khỏi số không khớp biên nhận và liên kết bài. Đủ trường hoặc khớp dữ liệu không xác nhận quyền sở hữu. Không khớp không chứng minh tệp đã bị xóa.
- Số vị trí giọng và liên kết bài chỉ dùng câu có mã bài và người học khớp với bài. `audioItemsWithoutMatchingLesson` đếm riêng câu không ghép được để tránh làm giảm số vị trí thiếu biên nhận.
