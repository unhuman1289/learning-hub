// Fixed synthetic cases. The evidence and the decision are graded separately.
export const transferPilotIds = ['agent-verification', 'fraction-comparison'] as const;
export type TransferPilotId = typeof transferPilotIds[number];
export type Practice = readonly [prompt: string, solution: string];

export function isTransferPilot(id: string | undefined): id is TransferPilotId {
  return id === 'agent-verification' || id === 'fraction-comparison';
}

export const transferPilotCases = {
  'agent-verification': {
    framework: 'Kiểm chứng đầu ra agent',
    level: 'Nhập môn',
    maxRevisitItems: 5,
    title: 'Kiểm chứng đầu ra agent',
    objective: 'Đối chiếu trạng thái chạy với bằng chứng rằng đầu ra yêu cầu đã được lưu.',
    label: 'Suy từ trạng thái chạy sang đã lưu đúng đầu ra',
    category: 'application',
    criteria: [
      {criterion:'Kết luận kiểm chứng', description:'Cho điểm khi kết luận đúng với hồ sơ.'},
      {criterion:'Căn cứ từ hồ sơ', description:'Cho điểm riêng khi chỉ đúng dữ kiện quyết định. Trạng thái chạy hoặc lời agent tự báo không chứng minh đầu ra đã lưu.'},
    ],
    sheet: {
      rules:['Đối chiếu yêu cầu với bản ghi đầu ra đọc lại được.'],
      explanation:'Trạng thái của lượt chạy cho biết quá trình đã đi đến đâu. Kiểm tra đầu ra bằng mã lượt và dữ liệu mà tác vụ yêu cầu.',
      examples:[],mistakes:[],tips:[],checklist:[],
    },
    practice: [
      ['Một tác vụ yêu cầu lưu danh sách đồ dùng. Tên tệp và số mục, dữ kiện nào mô tả nội dung cần kiểm?', 'Số mục mô tả nội dung trong tệp.'],
      ['Biên nhận có mã lượt và giờ tạo. Nếu cần đối chiếu lượt đã yêu cầu, hãy ghi tên trường cần đọc.', 'Đọc mã lượt.'],
      ['Tách hai loại dữ kiện trong nhật ký giả lập: “đã chạy lúc 9 giờ” và “tệp chứa 4 dòng”.', 'Giờ chạy mô tả quá trình. Số dòng mô tả đầu ra.'],
      ['Một công việc tạo danh mục sách. Hãy nêu một trường dữ liệu có thể rà lại trong danh mục.', 'Ví dụ, mã của từng cuốn sách trong danh mục.'],
      ['Viết một câu đề nghị đồng nghiệp cho xem bản ghi có thể dùng để đối chiếu kết quả.', 'Bạn gửi bản ghi đầu ra đọc lại được cùng mã lượt giúp mình nhé.'],
    ] satisfies Practice[],
    extraPractice: [
      ['Đầu ra được yêu cầu ở dạng bảng. Hãy đặt tên hai cột để kiểm tra mã lượt và số dòng.', 'Mã lượt, số dòng.'],
      ['Có hai phiên bản báo cáo trong thư mục. Nêu một trường giúp xác định báo cáo thuộc đúng lượt đã yêu cầu.', 'Mã lượt ghi trong bản báo cáo.'],
      ['Ghi một điều kiện có thể kiểm tra cho tác vụ xuất danh sách ba cuốn sách.', 'Mở được đầu ra và đếm được đúng ba mục sách.'],
      ['Một lượt xử lý xong lúc 11 giờ. Viết một câu chỉ mô tả thời gian mà nhật ký cung cấp.', 'Nhật ký ghi lượt xử lý kết thúc lúc 11 giờ.'],
      ['Trong bảng theo dõi tác vụ, hãy nêu một cách ghi nhận trường chưa có dữ liệu.', 'Ghi “chưa có dữ liệu” ở trường đó.'],
    ] satisfies Practice[],
    cases: [
      {
        prompt:'Tác vụ tổng hợp R17 phải lưu danh mục đủ 4 mục. Nhật ký ghi “đã chạy xong”, nhưng khi đọc lại chỉ tìm thấy bản của R16. Đã xác minh được đầu ra của R17 chưa? Nêu căn cứ quyết định.',
        solution:'Chưa. Bản đọc lại thuộc R16, nên chưa có bản ghi khớp R17 để kiểm tra đủ 4 mục.',
        grading:['Kết luận chưa xác minh được đầu ra R17.', 'Nêu bản đọc lại mang mã R16, khác mã R17. Chỉ nhắc trạng thái hoặc suy đoán đầu ra hỏng không đạt tiêu chí.'],
      },
      {
        prompt:'Bảng theo dõi hiển thị “đã chạy xong” cho lượt xuất phiếu K8. Yêu cầu là lưu đủ 6 dòng. Bản đọc lại mang mã K8 và có đúng 6 dòng. Có đủ căn cứ xác minh đầu ra không? Dựa vào dữ kiện nào?',
        solution:'Có. Bản lưu đọc lại được thuộc đúng K8 và chứa đủ 6 dòng theo yêu cầu.',
        grading:['Kết luận đủ căn cứ xác minh đầu ra K8.', 'Nêu cả mã K8 khớp và bản đọc lại có đủ 6 dòng. Kết luận có chỉ vì trạng thái “đã chạy xong” được 0 điểm ở tiêu chí này.'],
      },
      {
        prompt:'Một tác vụ đóng gói phải lưu 3 mục cho lượt G21. Báo cáo tự động đánh dấu hoàn tất. Bản lưu mở được có mã G21 nhưng chỉ có 2 mục. Hãy kết luận đầu ra có đạt yêu cầu và chỉ ra dữ kiện quyết định.',
        solution:'Đầu ra chưa đạt yêu cầu. Bản G21 đọc lại được có 2 mục, thiếu 1 mục so với yêu cầu.',
        grading:['Kết luận đầu ra chưa đạt yêu cầu.', 'Đối chiếu đúng bản G21 và 2 mục thực tế với 3 mục yêu cầu. Chỉ nhắc trạng thái hoặc đoán sai mã lượt không đạt tiêu chí.'],
      },
    ],
  },
  'fraction-comparison': {
    framework: 'So sánh phân số lớp 7',
    level: 'Lớp 7',
    maxRevisitItems: 5,
    title: 'So sánh hai phân số',
    objective: 'So sánh hai phân số dương khác mẫu và giải thích bằng phép tính hoặc lập luận tương đương.',
    label: 'So sánh phân số chỉ theo tử số',
    category: 'application',
    criteria: [
      {criterion:'Thứ tự hai phân số', description:'Cho điểm khi xác định đúng thứ tự.'},
      {criterion:'Lập luận so sánh', description:'Cho điểm riêng khi phép tính hoặc lập luận phù hợp và đủ để suy ra thứ tự. So riêng tử hoặc mẫu được 0 điểm ở tiêu chí này.'},
    ],
    sheet: {
      rules:['Khi đã quy về cùng mẫu dương, so sánh hai tử số mới.'],
      explanation:'Nhân cả tử và mẫu với cùng một số dương giữ nguyên giá trị phân số.',
      examples:[],mistakes:[],tips:[],checklist:[],
    },
    practice: [
      ['Viết một phân số bằng 2/5 mà mẫu bằng 15.', '2/5 = 6/15.'],
      ['Tìm một mẫu chung cho 1/4 và 2/9.', '36 là một mẫu chung.'],
      ['Trong 4/13 và 5/13, phân số nào lớn hơn? Nêu lý do.', '5/13 lớn hơn vì hai mẫu bằng nhau và 5 lớn hơn 4.'],
      ['Rút gọn 9/24 bằng cách chia cả tử và mẫu cho 3.', '9/24 = 3/8.'],
      ['Viết hai phân số khác cách viết có giá trị bằng 3/10.', 'Ví dụ 6/20 và 9/30.'],
    ] satisfies Practice[],
    extraPractice: [
      ['Đổi 5/9 thành phân số có mẫu 27.', '5/9 = 15/27.'],
      ['Chọn một mẫu chung cho 3/5 và 1/6.', '30 là một mẫu chung.'],
      ['Rút gọn 12/28.', '12/28 = 3/7.'],
      ['Cho 8/19 và 7/19. Phân số nào nhỏ hơn? Vì sao?', '7/19 nhỏ hơn vì cùng mẫu 19 và 7 nhỏ hơn 8.'],
      ['Điền tử số còn thiếu để 7/12 bằng một phân số có mẫu 48.', '28, vì nhân cả tử và mẫu của 7/12 với 4.'],
    ] satisfies Practice[],
    cases: [
      {
        prompt:'Hai bình giống nhau chứa lần lượt 3/5 và 4/9 dung tích. Bình nào chứa nhiều hơn? Hãy viết phép tính hoặc lập luận chứng minh.',
        solution:'Bình thứ nhất nhiều hơn: 3/5 = 27/45 và 4/9 = 20/45.',
        grading:['Chọn 3/5 lớn hơn 4/9.', 'Chứng minh bằng mẫu chung, tích chéo 27 > 20 hoặc cách tương đương. So riêng tử hoặc mẫu không đạt.'],
      },
      {
        prompt:'Lan và Nam đi trên hai đường dài bằng nhau. Lan đã đi 5/8 đường, Nam đã đi 7/10 đường. Ai đi xa hơn? Giải thích bằng phép tính hoặc lập luận.',
        solution:'Nam đi xa hơn: 5/8 = 25/40, còn 7/10 = 28/40.',
        grading:['Chọn Nam vì 7/10 lớn hơn 5/8.', 'Có phép so sánh hợp lệ, ví dụ 25/40 < 28/40 hoặc tích chéo 50 < 56. Chỉ nói Nam vì 7 > 5 được 0 điểm ở tiêu chí này.'],
      },
      {
        prompt:'Hai thanh gỗ ban đầu dài bằng nhau. Sau khi cắt, thanh X còn 5/6 và thanh Y còn 6/11 độ dài ban đầu. Thanh nào còn dài hơn? Cho biết vì sao.',
        solution:'Thanh X dài hơn: 5 × 11 = 55 lớn hơn 6 × 6 = 36 khi quy về mẫu 66.',
        grading:['Chọn thanh X, tức 5/6 lớn hơn 6/11.', 'Dùng một phép so sánh hợp lệ, ví dụ 55/66 > 36/66. So riêng tử hoặc mẫu không đạt.'],
      },
    ],
  },
};
