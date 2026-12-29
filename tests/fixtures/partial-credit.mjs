// Synthetic exercise assignments for the isolated reader, never a production content feed.
import { validateLessonPackage } from '../../lib/lesson-v2/validate.ts';

export const book = 'sub_ae000000000000000001';
export const secondBook = 'sub_ae000000000000000002';
const id = n => 'les_ae' + String(n).padStart(18, '0');
export const demo = {
  ticket: id(1), other: id(2), revision: id(3), classic: id(4), webkit: id(5), chromium: id(6),
  webkitPartial: id(7), chromiumPartial: id(8),
  expired: id(20), current: id(21), sharedExpired: id(22), sharedOpen: id(23),
};
export const skillFor = subject => subject === book ? 'sk_a001travel' : 'sk_a002timetable';

export function ticketLesson(subjectId = book, revision = 1) {
  const skill = skillFor(subjectId);
  const option = (id, text) => ({ id, text });
  const base = {activity:'apply', skills:[skill], difficulty:2, attachment:'none'};
  const changed = revision === 2;
  const place = changed ? 'Kiel' : 'Lübeck';
  const right = [option('x', 'Gleis 3'),option('y', place),option('z', '08:10')];
  if (changed) [right[0].text, right[1].text] = [right[1].text, right[0].text];
  const items = [
    { ...base, id:'i1', input:'match', prompt:'Nối từng mục trên vé với thông tin tương ứng.',
      left:[option('a','Abfahrt'),option('b','Ziel'),option('c','Bahnsteig')], right,
      key:{type:'match',pairs:[['a','z'],['b',changed ? 'x':'y'],['c',changed ? 'y':'x']]},
      hints:['Tìm giờ khởi hành trước.'], solution:'Abfahrt là 08:10. Ziel là '+place+'. Bahnsteig là Gleis 3.'},
    { ...base, id:'i2', input:'order', prompt:'Xếp các việc để lên tàu đúng quy định của chuyến này.',
      steps:[option('board','Lên tàu'),option('check','Kiểm tra sân ga'),option('buy','Mua vé')],
      key:{type:'order',sequence:['buy','check','board'],sequences:[['check','buy','board']]},
      hints:['Có hai việc cần xong trước khi lên tàu.'],solution:'Mua vé và kiểm tra sân ga theo thứ tự nào cũng được, sau đó lên tàu.'},
    { ...base, id:'i3', input:'choice', prompt:'Biển mới ghi “Gleis 5”. Bạn đến đâu?',
      choices:[option('a','Sân ga 3'),option('b','Sân ga 5')], key:{type:'choice',correct:['b']},
      hints:['Gleis đi kèm số sân ga.'], solution:'Đến sân ga 5 theo thông báo mới.'},
  ];
  const checked = validateLessonPackage({
    contract:'lesson-package/3',kind:'new',template:'skill', title:'Chuyến tàu đi '+place,
    objective:'Đọc vé tàu và chọn đúng sân ga.', why:'Luyện đọc bảng thông tin khi đi tàu ở Đức.',
    reasonRefs:[skill],estMinutes:7,level:'A1',targetSkills:[skill], knowledge:[],
    sheet:{rules:['Đọc giờ đi, điểm đến và sân ga.'],explanation:'Vé mẫu ghi 08:10 · '+place+' · Gleis 3. Mua vé và kiểm tra sân ga trước khi lên tàu. Hai việc đầu có thể đổi chỗ.',
      examples:[{text:'Gleis 2 là sân ga 2.',correct:true}], mistakes:[],tips:[],checklist:['Đã xem thông báo đổi sân ga chưa?']},
    sections:[],diagram:null, stages:[{stage:'sheet',itemIds:[]},{stage:'guided',itemIds:['i1']},{stage:'independent',itemIds:['i2','i3']}],
    items,output:'Đọc đúng cả ba thông tin trên vé.',sources:[],nextTopic:'Hỏi đường ra sân ga.',
  });
  if (!checked.lesson) throw Error(JSON.stringify(checked.issues));
  return checked.lesson;
}

export const good = { i1:{answer:'{"a":"z","b":"y","c":"x"}'}, i2:{answer:'["check","buy","board"]'},i3:{answer:'["b"]'} };
export const partial = {i1:{answer:'{"a":"z"}'}};
export const wrong = {i1:{answer:'{"a":"z","b":"x","c":"y"}'}};
