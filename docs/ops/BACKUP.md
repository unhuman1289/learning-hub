# Sao lưu và diễn tập phục hồi

## Phạm vi

- Production dùng bucket riêng `learning-hub-backups-production` qua binding `BUCKET`. Giữ bucket ở chế độ riêng tư.
- Mỗi bản sao chứa bài học, câu trả lời, ghi chú, tiến độ và nhật ký trong D1. Không xuất bảng tài khoản, password hash, session hay token xác minh.
- Worker chạy cron UTC `0 1-5,22,23 * * *`; chỉ lượt ứng với `03:00 Europe/Berlin` mới tạo bản sao, giữ lịch qua DST.
- Bảng journal `daily_cron_runs` từ migration 0043 được đưa vào backup; bản cũ không có bảng này vẫn khôi phục được. Khi khôi phục bản có journal, dùng công cụ restore và schema từ bản hỗ trợ 0043.
- Lệnh tắt nguồn công khai theo hồ sơ và lệnh tạm dừng toàn bộ có trong bản sao. Restore chỉ siết, không nới: thiếu hồ sơ cho một lệnh dừng hoặc bản sao cũ chưa có các bảng này thì D1 mới bị tạm dừng nguồn công khai cho tới khi chủ Learn bấm **Dùng lại** (xem `KNOWLEDGE-MAINTAINER.md`).
- Hồ sơ học cần người học cấp lại quyền sau khi phục hồi. Bản xuất để trống các bảng `notebook_learn_*` và bỏ biên nhận cấp quyền dùng đề xuất của từng yêu cầu. Công cụ phục hồi bỏ qua những quyền này nếu bản xuất cũ chứa chúng. Bài cũ, bài làm, điểm và phạm vi nguồn của sổ vẫn được phục hồi.
- R2 giữ 30 object mới nhất trong prefix của đúng môi trường. Việc dọn bản cũ không chạm object ngoài prefix đó.

## Kiểm kê trước khi phát hành

Người quản lý dữ liệu dùng phiên admin hợp lệ để xem `GET /api/admin/backup?status=nightly`. Kiểm lượt 03:00 Berlin gần nhất, `lastRecordedDay`, `lastIncompleteDay` và `unresolved`. Lỗi đọc, thiếu lượt hoặc cảnh báo chưa giải quyết đều chặn phát hành. Đối chiếu snapshot, bookmark, sự kiện D1, phiên bản và hash nội dung R2, custody và diễn tập theo [quy trình phát hành](RELEASE.md). Bản dành cho giao diện có thể đã ẩn dữ liệu. Kiểm bản đầy đủ trong vùng bảo vệ, gồm nguồn khôi phục riêng cho dữ liệu hệ thống ngoài bản xuất.

## Tạo và tải bản sao

Cần quyền riêng trước mọi thao tác tạo bản sao. Việc này có thể ghi D1, R2 và kích hoạt retention. Không thực hiện khi chỉ được phép kiểm kê.

Admin đăng nhập Learning Hub, vào mục **Hôm nay**, rồi dùng:

1. **Tạo bản sao trên Cloudflare** để ghi snapshot nhất quán từ D1 vào R2.
2. **Tải bản R2 mới nhất** để lấy bản dành cho giao diện. Kiểm loại bản xuất trước khi dùng.
3. **Tải file riêng từ D1** để tạo thêm một file độc lập mà trình duyệt lưu cục bộ.

UI chỉ báo thành công sau phản hồi thành công từ Worker. Endpoint R2 yêu cầu session admin; learner không thể tạo hoặc tải backup.

## Restore drill an toàn

Sau khi tải một file R2 riêng vào thư mục riêng tư, chạy:

```sh
npm run db:restore:drill -- --file /path/to/private-r2-backup.json
```

Lệnh tạo database SQLite mới trong bộ nhớ, áp migrations local, restore bằng SQL chung với D1 và so từng ô. Nó không kết nối hoặc ghi vào D1 staging/production hiện hữu. Kết quả chỉ in tên bảng và số dòng, không in câu trả lời.

Importer cho snapshot Sites thuộc quy trình staging cũ đã ngừng. Không chạy lại hoặc dùng để ghi vào production.

## Khôi phục dữ liệu thật

Quy trình này giữ một D1 production. Khi có sự cố, dừng và trình chủ dự án phương án phục hồi riêng. Không tự tạo đích, đổi binding, đảo migration, dùng SQL `REPLACE`, `DELETE` hoặc import vào D1 đang hoạt động. Các bước với đích dự phòng bên dưới chỉ mô tả điều kiện kỹ thuật khi có phương án riêng được duyệt.

### Sao lưu bài Nghe có lời thoại dài

Bản bảo trì giữ migration 0108, bản đọc bài và kiểm tra phục hồi. Bản này giữ giới hạn soạn 600 ký tự tổng cộng và giữ các lượt đã đánh dấu soạn Nghe dài ở trạng thái chờ. Dùng bản bảo trì này khi quay lui từ bản mở soạn dài, giữ schema và chỉ chuyển sau khi các Queue consumer của bản trước đã dừng nhận việc và các lượt đang ghi đã kết thúc. Kiểm tra job theo ID và đối chiếu outcome trước khi chuyển.

Bản sao trên Cloudflare kiểm tra hai giọng theo biên nhận lúc tạo, rồi lưu WAV và biên nhận bản sao dưới `listening-custody/v1/` trong chính `UPLOADS`. Bản D1 đầy đủ nằm ở prefix `protected-profile-recovery/` trong kho backup hiện hành. Metadata của bản D1 ghi khóa và phiên bản của biên nhận. Tệp tải trong giao diện được đánh dấu đã lược bỏ và chỉ dùng để xem. Các bản WAV dưới prefix sao lưu cùng phụ thuộc vào `UPLOADS`.

Khi diễn tập, người quản lý dữ liệu dùng SQLite mới trong bộ nhớ và bản sao cách ly. Lấy bản D1 đầy đủ và danh tính dự kiến từ biên bản đọc lại của lần sao lưu đã chọn. Chỉ xét đích D1 dự phòng dùng chung `UPLOADS` trong phương án sự cố đã được duyệt riêng. Đối chiếu khóa và phiên bản của biên nhận với metadata bản D1. Tải riêng các WAV của bản sao và WAV ở khóa phát, giữ nguyên đường dẫn theo khóa. Các tệp phiên bản là mảng JSON gồm `{key,version}` lấy cùng lần đọc từng object. Truyền các tham số sau cho `db:restore:drill` hoặc `db:restore:local`.

```text
--file <snapshot>
--expected-listening-export <expected-identity.json>
--listening-custody <receipt.json>
--listening-custody-objects-dir <archive-directory>
--listening-custody-object-versions <archive-versions.json>
--listening-audio-dir <destination-directory>
--listening-destination-object-versions <destination-versions.json>
```

Sau khi phục hồi D1, kiểm tra quyền phát, hai giọng, lịch sử và outcome trên bản bảo trì trước khi đổi binding. Nếu thiếu khóa phát gốc, phiên bản gốc đã đổi hoặc nội dung sai, giữ D1 dự phòng ngoài lưu lượng. WAV trong bản sao cho phép đối chiếu nội dung gốc. Đưa WAV sang một phiên bản R2 mới cần một quy trình chuyển giao riêng để giữ nguyên biên nhận nguồn.

### Chuyển phiên bản, rollback và cấp lại quyền cho Hồ sơ học

1. Dừng Hồ sơ học trước **mỗi lần** đổi SHA, rollback hoặc đổi D1, kể cả khi bản kế tiếp sẽ để tính năng tắt. Bỏ `NOTEBOOK_LEARN_PROFILE_MANUAL`, `NOTEBOOK_LEARN_PROFILE_AUTHOR` và `NOTEBOOK_LEARN_PROFILE_ACTIVATION` trên HTTP Worker và mọi Queue consumer, tắt `NOTEBOOK_LEARN_PROFILE_WEEKLY`, giữ discovery tắt. Xác minh cấu hình đang phục vụ và dừng phiên bản cũ nhận việc. Chờ các lượt đã được phép gọi nhà cung cấp kết thúc và kiểm tra trạng thái từng job trước khi chuyển. Một yêu cầu đã gửi đến nhà cung cấp không thể thu hồi. Khi rollback về Worker có trước rào chắn này, giữ các công tắc tắt và xác minh cấu hình thực tế của bản rollback trước khi mở lưu lượng.
2. Xác nhận đúng D1 và trạng thái migration, lưu backup riêng và bookmark, rồi diễn tập trên dữ liệu tổng hợp. Migration 0089 của bản này thêm cột và bảng, giữ nguyên các dòng quyền và đề xuất hiện có. Đối chiếu số dòng, dữ liệu nguồn, bài học, bài làm, điểm và `PRAGMA foreign_key_check` trước và sau khi áp dụng. Nếu môi trường đã ghi nhận migration 0089 từ một bản khác, dừng để đối chiếu schema, chuẩn bị migration mới theo số kế tiếp và duyệt lại.
3. Ghi một dòng trạng thái tắt vào D1 đang phục vụ sau khi schema có bảng kích hoạt. Lấy mã mới ngẫu nhiên 128 bit ngoài D1, dùng mã hiện tại làm `previous_id` và dùng `NULL` cho lần ghi đầu. Đối chiếu mã đầu sổ với biên bản phát hành lưu ngoài D1. Lệnh chèn thất bại nếu mã đã dùng hoặc đầu sổ đã đổi. Nếu thao tác không rõ kết quả, đọc lại rồi đối chiếu trước khi làm tiếp.

   ```sql
   INSERT INTO notebook_learn_activations(deployment_id,activation_id,previous_id)
   VALUES(:deployment_id,:new_disabled_id,:expected_head_id);

   SELECT sequence, activation_id, previous_id, app_commit, learner_id, subject_id, epoch
   FROM notebook_learn_activations WHERE deployment_id=:deployment_id
   ORDER BY sequence DESC LIMIT 1;
   ```

   Ghi bằng câu lệnh có tham số trên đúng binding. Xác minh đầu mới là mã vừa ghi và `app_commit` là `NULL`. Kiểm tra cấu hình cũ không đọc hoặc ghi được Hồ sơ học, job đang xử lý có biên nhận cũ không thể gửi đề xuất hoặc lưu bài dùng đề xuất, và Học mới thông thường vẫn lưu được bài. Lưu bằng chứng này trước khi đổi phiên bản. Giữ schema và sổ kích hoạt khi rollback code.
4. Chỉ khi phương án sự cố đã được duyệt riêng cho phép tạo D1 mới, người có quyền mới dùng công cụ restore có rào chắn này trên đích cách ly. Không thực hiện bước đó khi chuẩn bị phát hành. Kiểm tra các bảng `notebook_learn_*` rỗng, `learner_requests.learn_profile_receipt` là `NULL` cho các yêu cầu được phục hồi, và đối chiếu phạm vi nguồn, bài học, bài làm, điểm cùng `PRAGMA foreign_key_check`. Sau đó mới đổi binding khi các công tắc vẫn tắt. D1 Time Travel hoặc bản SQL thô có thể mang cả quyền cũ lẫn sổ kích hoạt cũ. Chỉ mở bản thô ở nơi cách ly để xuất dữ liệu sang quy trình restore này. Ghi trạng thái tắt đầu tiên trên D1 mới, dùng mã mới chưa từng triển khai.
5. Chỉ kích hoạt sau khi đã duyệt đúng parent và SHA, chủ hệ thống cho phép mở lại và mọi kiểm tra tắt đã đạt. Sau khi xác minh health và đúng binding, dùng một mã mới chưa từng triển khai để ghi kích hoạt. Bắt buộc `previous_id` trỏ đến đầu đang tắt. Một lần quay lại SHA cũ vẫn cần mã mới. Nếu dùng lại epoch, epoch đó phải còn là epoch hiện hành của sổ. Một epoch cũ hơn đã bị thay thế vẫn bị từ chối.

   ```sql
   INSERT INTO notebook_learn_activations
     (deployment_id,activation_id,previous_id,app_commit,learner_id,subject_id,epoch)
   VALUES(:deployment_id,:new_activation_id,:verified_disabled_id,:commit,:learner_id,:subject_id,:epoch);
   ```

   Đọc lại đầu sổ và đối chiếu toàn bộ phạm vi. Với bản chỉ rà soát thủ công, làm theo mục bên dưới và dừng trước khi mở quyền soạn bài. Chỉ khi có phê duyệt riêng cho soạn bài mới chuyển sang lượt kích hoạt khác. Đặt `NOTEBOOK_LEARN_PROFILE_ACTIVATION` thành mã vừa xác nhận và `NOTEBOOK_LEARN_PROFILE_AUTHOR` thành `DEPLOYMENT_ID:APP_COMMIT:learnerId:subjectId:epoch` trên đúng HTTP Worker và Queue consumer. Chứng minh biểu mẫu cũ bị từ chối ngay cả khi epoch và số sửa đổi trùng, hướng dẫn cũ không hiện và job chờ không nhận quyền mới. Chủ sổ tự bật rà soát, tự cấp quyền gửi đề xuất cho OpenAI và tạo hướng dẫn mới. Sau đó kiểm tra một yêu cầu mới, Queue và ID bài đã lưu trong outcome. Chỉ mở lịch tuần nếu chủ hệ thống cho phép và chủ sổ chọn lại lịch.

### Phát hành Hồ sơ học với nút cập nhật thủ công

- **Đưa mã lên** khi toàn bộ công tắc Hồ sơ học đều tắt. Bản này chỉ thêm 0088 rồi 0089 trên nền 0080_tutor_confirmation đã có cột tutor_turns.confirmed_at cho phép NULL. Không chạy lại 0080 hoặc suy đoán xác nhận cho dữ liệu cũ. So sánh tên, mã băm, bảng, trigger, cột và lịch sử migration thực tế trước khi chạy. Dừng nếu trùng số khác nội dung, schema dở dang, có migration ngoài danh sách hoặc bản đang phục vụ thay đổi. Không áp dụng kèm nhánh 0080 khác. Khi quay lui giữ nguyên cả hai migration và sổ kích hoạt.
- **Hiện điều khiển** sau khi kiểm tra bản đang phục vụ và được phép mở đúng một sổ. Chỉ chủ sổ trưởng thành, tài khoản người học đang hoạt động, tự tạo sổ thường đang hoạt động, không thuộc hệ thống hay lộ trình cũ. Giữ AUTHOR, WEEKLY và cấu hình thử cục bộ tắt. Từ đầu sổ kích hoạt đang tắt ở bước 3, dùng epoch mới chưa từng dùng và cấp mã biểu mẫu trước khi ghi dòng bước 5. Thực hiện hai câu trong cùng batch có ràng buộc tham số. Câu thứ hai phải trỏ đúng đầu đang tắt. Đọc lại cả hai dòng trước khi mở điều khiển.

  ```sql
  INSERT INTO notebook_learn_epochs(subject_id,epoch,generation,form_nonce)
  SELECT :subject_id,:epoch,1+coalesce(max(generation),0),lower(hex(randomblob(16)))
  FROM notebook_learn_epochs WHERE subject_id=:subject_id;
  ```

  Đặt `NOTEBOOK_LEARN_PROFILE_MANUAL=DEPLOYMENT_ID:APP_COMMIT:learnerId:subjectId:epoch` và `NOTEBOOK_LEARN_PROFILE_ACTIVATION` bằng mã kích hoạt đã đối chiếu. Không đưa định danh vào Git. Không sửa quyền hiện có, không ghi vào bảng đăng ký hay đề xuất. Khi đổi phiên bản hoặc chế độ, làm lại từ bước 1. Mã cũ không cấp quyền cho phiên mới.
- **Chủ sổ tự chọn** Tủ sách → mở sổ → Cài đặt → Hồ sơ học → Cho phép rà soát cách luyện. Chỉ sau khi bật mới tính kết quả tự làm. Nút “Cập nhật giáo án ngay” lưu gợi ý cho bước chưa giao tiếp theo nếu đủ dữ liệu. Nếu thiếu kết quả hoặc bước mới, giao diện giải thích lý do. Không giao bài, sửa điểm, bật lịch hay gửi đề xuất đến OpenAI. Không thao tác thay người học.

### Khi thiếu giọng gốc của bài Nghe dài

Nếu không xác nhận được hai giọng hoặc biên nhận lưu trữ, tác vụ cố ghi toàn bộ bản xuất D1 vào
`protected-profile-recovery/incomplete/` trong kho hiện tại. Cả JSON và metadata mang
`listeningCustodyStatus=incomplete`. Tác vụ đọc lại và so sánh bản ghi, sau đó báo lỗi.
Không có sự kiện sao lưu thành công, tệp tải mới hay lượt dọn bản cũ. Công cụ khôi phục từ chối
bản thiếu xác nhận. Nếu cả kho sao lưu gặp lỗi, chưa thể xác nhận đã giữ được D1.
Kiểm tra lỗi tác vụ hằng đêm và phiên bản đối tượng trực tiếp. Mốc sao lưu thành công cuối
không cho biết lần chạy gần nhất có lỗi hay không. Bản thiếu xác nhận nằm ngoài vòng giữ
30 bản hoàn chỉnh. Theo dõi dung lượng của chúng và của các biên nhận trong UPLOADS.

Trước khi mở soạn dài, kiểm kê cả bài cũ và giọng chưa gắn bài, kiểm tra migration 0108,
quy tắc hết hạn, quyền ghi và diễn tập khôi phục với chính UPLOADS. Chỉ cho phép tạo mới
với điều kiện khóa chưa tồn tại. Không để thao tác ghi đè, xóa hoặc hết hạn tự động tác động
đến `audio/` hay `listening-custody/v1/`. D1 kiểm tra lại biên nhận, tài sản và mã băm
trong giao dịch ghi bài. Kiểm tra phiên bản trên UPLOADS diễn ra riêng, nên thay đổi ngoài
ứng dụng sau lần kiểm tra cuối vẫn có thể làm bài đã lưu mất âm thanh. Không cấp lại biên
nhận cho tệp mồ côi hoặc tải lại cùng nội dung để thay phiên bản đã mất.

Dừng và chờ hết lượt ghi cũ trước khi chuyển bản. Khi quay về bản giới hạn 600 ký tự,
giữ nguyên 0108 và các đối tượng, đối chiếu từng job đã đánh dấu theo ID và kết quả lưu.
Bản giới hạn giữ các lượt dài đang chờ. Khi chạy lại bản hỗ trợ, kiểm tra cả các tin Queue
đã được xác nhận nhận và bản soạn trước chưa có dấu vân tay của hai giọng. Lượt ngôn ngữ
thiếu bằng chứng sẽ soạn lại theo ngân sách còn lại. Làm mới trang bài cũ để lấy URL phát
mới. Máy khách đã giữ URL cũ hoặc dữ liệu đệm có thể tiếp tục phát phần đã tải.

### Kiểm tra sau lượt sao lưu 03:00 Berlin

Trong phiên quản trị, mở `GET /api/admin/backup?status=nightly`. Đối chiếu
`lastRecordedDay` với ngày dự kiến. `lastIncompleteDay` là ngày gần nhất có bản
thiếu bằng chứng âm thanh. Nếu `unresolved` là true, kể cả khi hai ngày trùng
nhau, dừng phát hành và kiểm tra thủ công. Bản xuất tay không xóa cảnh báo.
Nếu truy vấn lỗi hoặc thiếu lượt dự kiến, trạng thái chưa xác định. Ngay cả khi
`unresolved` là false vẫn cần kiểm tra biên nhận và thử khôi phục riêng.

Đối chiếu chỉ đọc từng phiên bản và mã băm gốc với UPLOADS, biên nhận và bản
sao được bảo vệ. Giữ nguyên mọi đối tượng, lịch sử và các bản tốt. Nếu mất
vĩnh viễn một giọng, báo chủ hệ thống, giữ dừng mở rộng bài Nghe và ghi nhận
khoảng trống khôi phục cho đến khi chủ hệ thống duyệt phương án riêng. Không
tạo lại, ghi đè, xóa hoặc cấp lại biên nhận. Không dùng bản trong `incomplete/`
để khôi phục. Bài thay thế đã lưu không khắc phục được mất mát này.
