import { engineFamilies, engineGoal } from './lesson-engine.mjs';

export const acceptanceFamilies = [
  {
    label:'B2 · so sánh lập trường bằng chứng',
    family:{level:'B2',strand:'So sánh lý do trong hai ý kiến',stimulus:
      'Mara: Die Bibliothek sollte länger öffnen, weil Berufstätige erst nach 18 Uhr kommen können. Jörg: Die Bibliothek sollte samstags länger öffnen, weil laut Umfrage am Wochenende mehr Familien kommen.',
    question:'Wer begründet den Vorschlag mit einer Umfrage?',choices:['Jörg','Mara'],
    openPrompt:'Vergleichen Sie die Begründungen. Erklären Sie, was die Umfrage über die Nachfrage am Abend offenlässt.',
    criteria:['Stellt beide Begründungen mit konkreten Angaben gegenüber.', 'Benennt die Grenze der Umfrage für die Nachfrage am Abend.'],
    answer:'Mara nennt Berufstätige nach 18 Uhr. Jörg nennt mehr Familien am Wochenende. Daraus folgt nicht, dass die Nachfrage am Abend niedrig ist.',
    quotes:['Mara nennt Berufstätige nach 18 Uhr. Jörg nennt mehr Familien am Wochenende', 'Daraus folgt nicht, dass die Nachfrage am Abend niedrig ist']},
  },
  {
    label:'THPT · đọc giá trị lớn nhất trong bảng',
    family:{level:'12',strand:'So sánh giá trị hàm trong bảng',stimulus:'Bảng chỉ ghi ba giá trị của một hàm số.',
      table:{headers:['x','f(x)'],rows:[['0','2'],['1','5'],['2','4']]},
    question:'Trong ba điểm đã cho, tại x nào giá trị hàm lớn nhất?',choices:['x = 1','x = 2'],
    openPrompt:'Dẫn các giá trị trong bảng để giải thích lựa chọn và nêu giới hạn của kết luận trên cả khoảng.',
    criteria:['Đối chiếu 5 với cả 2 và 4.', 'Phân biệt giá trị lớn nhất đã liệt kê với giá trị lớn nhất của hàm trên cả khoảng.'],
    answer:'Giá trị 5 lớn hơn 2 và 4. Bảng chưa cho biết giá trị giữa các điểm nên chưa kết luận lớn nhất trên cả khoảng.',
    quotes:['5 lớn hơn 2 và 4', 'chưa kết luận lớn nhất trên cả khoảng']},
  },
  {
    label:'AI · sổ thường · đọc bằng chứng trong nhật ký hư cấu',ordinary:true,
    family:{level:'chuyên sâu',strand:'Phân biệt thao tác ghi nhận và lời tự báo',stimulus:'Nhật ký hư cấu của một công cụ nhắc lịch.',
      table:{headers:['Dòng','Ghi nhận'],rows:[['L1','Yêu cầu chỉ tạo nháp'],['L2','Đã lưu nháp'],['L3','Trợ lý nói đã gửi']]},
    question:'Dòng nào ghi nhận thao tác thực sự hoàn tất?',choices:['L2','L3'],
    openPrompt:'Viết lại thông báo trạng thái. Dẫn dòng chứng minh và nêu dữ kiện còn thiếu để xác nhận đã gửi.',
    criteria:['Dẫn L2 để xác nhận chỉ có thao tác lưu nháp.', 'Nêu thiếu biên nhận gửi và sửa lời báo trạng thái.'],
    answer:'L2 xác nhận đã lưu nháp. Chưa có biên nhận gửi nên chỉ có thể báo rằng nháp đã được lưu.',
    quotes:['L2 xác nhận đã lưu nháp', 'Chưa có biên nhận gửi']},
  },
  {
    label:'QC giải trình tự người · đọc số tổng hợp giả lập',
    family:{level:'chuyên sâu',strand:'So sánh độ phủ và tỷ lệ trường QC có dữ liệu',stimulus:'Bảng hư cấu chỉ chứa số đếm tổng hợp.',
      table:{headers:['Báo cáo','Vùng có dữ liệu','Trường QC có dữ liệu'],rows:[['A','90/100','8/10'],['B','180/200','9/10']]},
    question:'Hai báo cáo có cùng tỷ lệ vùng có dữ liệu không?',choices:['Có, đều 90%','Không, báo cáo B cao hơn'],
    openPrompt:'So sánh tỷ lệ ở hai cột và nêu điều chưa thể kết luận về độ chính xác.',
    criteria:['Nêu hai mẫu số cho thấy cùng 90% vùng có dữ liệu và chênh 10 điểm phần trăm ở cột QC.', 'Nêu bảng không xác nhận độ chính xác.'],
    answer:'Tỷ lệ vùng có dữ liệu đều là 90% từ 90/100 và 180/200. QC là 80% và 90%, chênh 10 điểm phần trăm. Bảng không xác nhận độ chính xác.',
    quotes:['Tỷ lệ vùng có dữ liệu đều là 90% từ 90/100 và 180/200. QC là 80% và 90%, chênh 10 điểm phần trăm', 'Bảng không xác nhận độ chính xác']},
  },
].map((entry,index)=>({...entry,book:'sub_8100000000000000000'+(index+2),skill:'sk_engineFixture0'+(index+2)}));

export const rollbackProbe = {book:'sub_81000000000000000006',skill:'sk_engineFixture06',label:engineGoal};
export const legacyControl = {book:'sub_81000000000000000007',skill:'sk_engineFixture07',label:'Bài đối chứng',family:engineFamilies[3]};
export const extraBook = {book:'sub_81000000000000000008',skill:'sk_engineFixture08',label:'Sổ luyện thêm thử'};
