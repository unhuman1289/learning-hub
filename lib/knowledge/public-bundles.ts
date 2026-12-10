import { normalizeSearchText } from './terms.ts';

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
    focus:[
      {anchor:'alltag',phrases:['Alltag Beruf','Alltagsdeutsch','Berufsdeutsch','Deutsch am Arbeitsplatz','Bus fahren','đi xe buýt','tiếng Đức công việc']},
      {anchor:'nacherzahlen',phrases:['nacherzählen','Deutsch hören','Hörverstehen Deutsch','deutschen Podcast','nghe podcast tiếng Đức']},
    ],
    probe:'Deutsch Alltag Beruf',
  },
  'mandarin-hsk-one-r1': {
    topicKey:'zh-hsk',
    source:{url:'https://www.chinesetest.cn/HSK/1',title:'HSK Level 1',publisher:'Chinese Testing International',sourceType:'official_doc',retrievedAt,readScope:'full',language:'zh',versionLabel:'HSK Level 1 format'},
    notes:[
      {heading:'HSK 1 nghe và đọc',body:'Trang mô tả HSK Level 1 gồm phần nghe và phần đọc. Có thể dùng cấu trúc này để cân bằng bài nhận biết chi tiết khi nghe và bài đọc thông tin ngắn. Các bài nói và viết của Learn không được coi là phần thi HSK 1.'},
    ],
    focus:[{anchor:'hsk',phrases:['HSK 1 exam format','HSK1 exam format','HSK nghe đọc','HSK listening','HSK reading',
      'cấu trúc đề HSK 1','HSK 1 đề thi','汉语水平考试一级题型','漢語水平考試一級題型','HSK一级题型','HSK一級題型']}],
    probe:'HSK nghe đọc',
  },
  'english-present-simple-r1': {
    topicKey:'en-cefr',
    source:{url:'https://learnenglish.britishcouncil.org/free-resources/grammar/a1-a2/present-simple',title:'Present simple',publisher:'British Council',sourceType:'official_doc',retrievedAt,readScope:'full',language:'en',versionLabel:'LearnEnglish A1–A2'},
    notes:[
      {heading:'Present simple: routines and general facts',body:'Dùng hiện tại đơn cho thói quen và nhận định chung. Với he, she, it, động từ khẳng định thường thêm s hoặc es; câu hỏi và phủ định dùng trợ động từ do hoặc does phù hợp.'},
    ],
    focus:[{anchor:'present',phrases:['present simple','simple present','thì hiện tại đơn','simple present tense','he she it verb']}],
    probe:'present simple routines',
  },
  'python-control-flow-r1': {
    topicKey: 'python',
    source: {url:'https://docs.python.org/3/tutorial/controlflow.html',title:'More Control Flow Tools',publisher:'Python Software Foundation',sourceType:'official_doc',retrievedAt,readScope:'full',language:'en',versionLabel:'Python 3 tutorial'},
    notes: [
      {heading:'Python: if và elif',body:'Python kiểm tra điều kiện if trước. Một hoặc nhiều nhánh elif cho phép xét điều kiện tiếp theo; nhánh else xử lý trường hợp còn lại.'},
      {heading:'Python: for, range và break',body:'Vòng lặp for đi lần lượt qua các phần tử. Với range, cận kết thúc không được đưa vào dãy. Break dừng vòng lặp gần nhất; continue chuyển sang lượt kế tiếp.'},
    ],
    focus:[
      {anchor:'elif',phrases:['elif','if else','conditional statement','câu điều kiện Python']},
      {anchor:'range',phrases:['for range','for loop','vòng lặp','range','Python break']},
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
    focus:[
      {anchor:'bool',phrases:['bool','if expression','if else','điều kiện Rust']},
      {anchor:'iterator',phrases:['iterator','while loop','loop while','vòng lặp']},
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

// Only verified focus aliases from the fixed source/summary qualify. Latin
// aliases match whole words/phrases; Chinese aliases require a reviewed
// multi-character sequence and can occur inside unsegmented Han text.
function searchable(value:string) {
  return normalizeSearchText(value).replace(/[^\p{L}\p{N}]+/gu,' ').trim();
}
function matchesFocus(query:string,phrase:string) {
  const alias=searchable(phrase);
  if(/^\p{Script=Han}{2,}$/u.test(alias))return query.includes(alias);
  const fragments=alias.match(/\p{Script=Han}{2,}|[^\p{Script=Han}]+/gu)??[];
  if(fragments.length===2 && /^[a-z0-9]+$/u.test(fragments[0]) && /^\p{Script=Han}{2,}$/u.test(fragments[1]))
    return query.split(' ').some(word=>word.startsWith(alias)); // HSK一级 in a longer Chinese sentence.
  return Boolean(alias) && (' '+query+' ').includes(' '+alias+' ');
}

export function publicBundleQueryMatches(value:string) {
  const query=searchable(value);
  return publicBundleIds.flatMap(id=>publicBundles[id].focus.flatMap(({anchor,phrases},index)=>{
    const note=publicBundles[id].notes[index];
    return note && phrases.some(phrase=>matchesFocus(query,phrase)) ?
      [{principal:bundlePrincipal(id), heading:note.heading, anchor}] : [];
  }));
}
