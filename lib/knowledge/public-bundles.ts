/** Reviewed public material only. Keys are stable; an updated bundle needs a new revision. */
const retrievedAt = '2026-12-10T12:08:03Z';
export const publicBundles = {
  'german-daily-practice-r1': {
    topicKey:'de-cefr',
    source:{url:'https://www.goethe.de/de/spr/mig/vuu/ueb/inh/due.html',title:'Deutsch üben',publisher:'Goethe-Institut',sourceType:'official_doc',retrievedAt,readScope:'full',language:'de',versionLabel:'Mein Weg nach Deutschland'},
    notes:[
      {heading:'Deutsch für Alltag und Beruf',body:'Goethe-Institut tập hợp hoạt động từ A1 đến B2 cho đời sống và công việc. Có thể dùng tình huống đi xe buýt hoặc bắt đầu công việc để luyện hiểu bối cảnh và kể lại bằng từ của mình.'},
      {heading:'Deutsch hören und nacherzählen',body:'Trang giới thiệu video, bài tương tác và podcast. Khi tham khảo video, xác định bối cảnh trước rồi chọn một chi tiết nghe được để tóm tắt; đây là gợi ý luyện tập, không phải đề thi.'},
    ],
    probe:'Deutsch Alltag Beruf',
  },
  'mandarin-hsk-one-r1': {
    topicKey:'zh-hsk',
    source:{url:'https://www.chinesetest.cn/HSK/1',title:'HSK Level 1',publisher:'Chinese Testing International',sourceType:'official_doc',retrievedAt,readScope:'full',language:'zh',versionLabel:'HSK Level 1 format'},
    notes:[
      {heading:'HSK 1 nghe và đọc',body:'Trang mô tả HSK Level 1 gồm phần nghe và phần đọc. Có thể dùng cấu trúc này để cân bằng bài nhận biết chi tiết khi nghe và bài đọc thông tin ngắn. Các bài nói và viết của Learn không được coi là phần thi HSK 1.'},
    ],
    probe:'HSK nghe đọc',
  },
  'english-present-simple-r1': {
    topicKey:'en-cefr',
    source:{url:'https://learnenglish.britishcouncil.org/free-resources/grammar/a1-a2/present-simple',title:'Present simple',publisher:'British Council',sourceType:'official_doc',retrievedAt,readScope:'full',language:'en',versionLabel:'LearnEnglish A1–A2'},
    notes:[
      {heading:'Present simple: routines and general facts',body:'Dùng hiện tại đơn cho thói quen và nhận định chung. Với he, she, it, động từ khẳng định thường thêm s hoặc es; câu hỏi và phủ định dùng trợ động từ do hoặc does phù hợp.'},
    ],
    probe:'present simple routines',
  },
  'python-control-flow-r1': {
    topicKey: 'python',
    source: {url:'https://docs.python.org/3/tutorial/controlflow.html',title:'More Control Flow Tools',publisher:'Python Software Foundation',sourceType:'official_doc',retrievedAt,readScope:'full',language:'en',versionLabel:'Python 3 tutorial'},
    notes: [
      {heading:'Python: if và elif',body:'Python kiểm tra điều kiện if trước. Một hoặc nhiều nhánh elif cho phép xét điều kiện tiếp theo; nhánh else xử lý trường hợp còn lại.'},
      {heading:'Python: for, range và break',body:'Vòng lặp for đi lần lượt qua các phần tử. Với range, cận kết thúc không được đưa vào dãy. Break dừng vòng lặp gần nhất; continue chuyển sang lượt kế tiếp.'},
    ],
    probe:'Python for range break',
  },
  'rust-control-flow-r1': {
    topicKey:'rust',
    source:{url:'https://doc.rust-lang.org/book/ch03-05-control-flow.html',title:'Control Flow',publisher:'The Rust Programming Language',sourceType:'official_doc',retrievedAt,readScope:'full',language:'en',versionLabel:'The Rust Book, ch. 3.5'},
    notes:[
      {heading:'Rust: if và kiểu dữ liệu',body:'Điều kiện của if phải có kiểu bool. Khi dùng if như một biểu thức gán, các nhánh cần trả giá trị có kiểu tương thích.'},
      {heading:'Rust: loop, while và for',body:'Loop lặp cho đến khi bị ngắt. While lặp khi điều kiện đúng; for lấy từng phần tử của iterator. Break có thể trả về giá trị từ biểu thức loop.'},
    ],
    probe:'Rust loop while iterator',
  },
} as const;
export type PublicBundleId = keyof typeof publicBundles;
export const publicBundleIds = Object.keys(publicBundles) as [PublicBundleId, ...PublicBundleId[]];
export const bundlePrincipal = (id: PublicBundleId) => 'reviewed-public:' + id;
export const bundleForPrincipal = (id: string) => publicBundleIds.find(key => bundlePrincipal(key)===id);

/** New reviewed catalog supplements require an explicit choice and adult, unguarded, active ownership. */
export const publicBundleAllowedSql = (s: string) => `EXISTS(SELECT 1 FROM reviewed_public_source_subjects WHERE id=${s}.id)`;

/** Both link targets are NULL on disk: Workers predating this catalog cannot
 * discover managed sources through any ordinary notebook or topic link. */
export const publicBundleTopicSql = (source:string) => `CASE ${source}.created_by ${publicBundleIds.map(id=>
  `WHEN '${bundlePrincipal(id)}' THEN '${publicBundles[id].topicKey}'`).join(' ')} END`;
