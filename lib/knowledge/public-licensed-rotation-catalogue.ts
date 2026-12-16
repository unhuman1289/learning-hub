// Reviewed original Learn notes only; no upstream passages, examples or code.
// Source identities/rights are paired with the checked edition receipt under
// docs/ops/source-manifests/. Entries cannot join the shared/default source pool.
const retrievedAt='2026-12-16T13:41:09Z';
const pythonRoot='https://docs.python.org/release/3.14.11';
const rustRoot='https://doc.rust-lang.org/1.98.0/book';
const python={
  publisher:'Python Software Foundation',sourceType:'official_doc',retrievedAt,
  readScope:'full',language:'en',versionLabel:'Python 3.14.11',
} as const;
const rust={
  publisher:'Steve Klabnik, Carol Nichols, Chris Krycho and the Rust community',sourceType:'official_doc',retrievedAt,
  readScope:'full',language:'en',versionLabel:'The Rust Book, Rust 1.98.0, ch. 3.5',
} as const;

export const licensedRotationBundles={
  'python-control-flow-r2':{
    topicKey:'python',rotationOnly:true,
    source:{...python,url:pythonRoot+'/tutorial/controlflow.html',title:'More Control Flow Tools'},
    notes:[{heading:'Python: đọc khoảng range và điểm dừng',body:'Muốn kiểm tra một vòng lặp Python chạy mấy lần, hãy viết ra các giá trị của range trước. Trong một lần đếm từ 2 tới trước 5, vòng lặp gặp 2, 3 rồi 4. Sau đó đánh dấu lần đầu điều kiện break đúng: những lượt còn lại của vòng đó không chạy.'}],
    focus:[{anchor:'range',phrases:['python range','range và break','for range','vòng lặp python','python break']}],
    probe:'Python range và break',
  },
  'rotation-python-data-structures-r1':{
    topicKey:'python',rotationOnly:true,
    source:{...python,url:pythonRoot+'/tutorial/datastructures.html',title:'Data Structures'},
    notes:[{heading:'Python: chọn list, set hay dict',body:'Hãy chọn theo câu hỏi chương trình phải trả lời. Danh sách phát nhạc cần giữ thứ tự nên hợp với list; tập mã vé đã quét cần kiểm tra có hay chưa nên hợp với set. Nếu biết mã sản phẩm và muốn tìm giá tương ứng, dùng dict để biểu diễn cặp khóa–giá trị.'}],
    focus:[{anchor:'dict',phrases:['list set dict','python dict','python set','python data structures','cấu trúc dữ liệu python']}],
    probe:'Python list set dict',
  },
  'rust-control-flow-r2':{
    topicKey:'rust',rotationOnly:true,
    source:{...rust,url:rustRoot+'/ch03-05-control-flow.html',title:'Control Flow'},
    notes:[{heading:'Rust: kiểu giá trị khi gán từ if',body:'Đọc một phép gán từ if bằng cách hỏi biến sẽ nhận kiểu gì ở từng nhánh. Chẳng hạn, nếu nhánh có vé và nhánh không có vé đều cho ra một mức giá dạng số thì biến có một kiểu nhất quán. Nếu một nhánh trả số còn nhánh kia trả một thông báo dạng chữ, hãy giữ riêng thông báo và giá thay vì đưa cả hai vào cùng phép gán.'}],
    focus:[{anchor:'if',phrases:['rust if','if expression','if let assignment rust','rust control flow','điều kiện rust','kiểu nhánh if']}],
    probe:'Rust if expression',
  },
} as const;

const reviewedAt='2026-12-16T13:41:09Z';
const approval={reviewedAt,permission:'link-and-original-summary',decision:'approved'} as const;
const pythonReview={...approval,publisherHost:'docs.python.org',evidenceUrl:pythonRoot+'/license.html'};
export const licensedRotationReviews={
  'python-control-flow-r2':pythonReview,
  'rotation-python-data-structures-r1':pythonReview,
  // Runtime review uses publisher-host evidence; exact upstream copyright and
  // both licence texts from the pinned Rust Book submodule are in the receipt.
  'rust-control-flow-r2':{...approval,publisherHost:'doc.rust-lang.org',evidenceUrl:rustRoot+'/title-page.html'},
} as const;
