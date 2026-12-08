export const scenario = {
  title:'Đổi lịch hẹn ở thư viện',
  situation:'Bạn có lịch ở Stadtbibliothek và cần chuyển lịch từ thứ Năm sang thứ Sáu.',
  goal:'Viết lời đề nghị đổi lịch và xác nhận lại ngày hẹn.',
};
export const anchor = 'Stadtbibliothek';
export const journeyBook = 'sub_67676767676767676767';
export const journeyId = 'jour_67676767676767676767';
export const readId = 'les_67676767676767676761';
export const writeId = 'les_67676767676767676762';
export const skillId = 'sk_syntheticappointment';

export function appointmentStep(mode, {detail='', label, skill=skillId} = {}) {
  const reading = mode==='read';
  const base = reading ? 'Xác nhận ngày thư viện làm việc' : 'Viết yêu cầu đổi hẹn';
  const example = 'Kann ich meinen Termin in der Stadtbibliothek auf Freitag verschieben?';
  const prompt = reading ? 'Stadtbibliothek nhận hẹn ngày nào?' : 'Viết một tin nhắn xin dời lịch hẹn ở Stadtbibliothek sang thứ Sáu.';
  const item = {
    id:'i1', activity:reading ? 'recall' : 'create', input:reading ? 'choice' : 'short',
    skills:[skill],difficulty:1,prompt:prompt+(detail ? ' '+detail : ''),
    ...(reading ? {
      choices:[{id:'a',text:'Thứ Sáu'},{id:'b',text:'Thứ Bảy'}],key:{type:'choice',correct:['a']},
    } : {rubric:[{criterion:'Nêu yêu cầu đổi giờ lịch sự',points:1,skill},{criterion:'Nêu rõ thứ Sáu',points:1,skill}]}),
    hints:[reading ? 'Tìm từ Freitag.' : 'Mở đầu bằng Kann ich …?'],
    solution:reading ? 'Freitag là thứ Sáu.' : example,attachment:'none',estMinutes:5,
  };
  return {
    type:'reader',skill:mode,label:label ?? base,anchor,
    ...(reading && {sourceIds:['fixture-library']}),
    lesson:{
      contract:'lesson-package/3',kind:'new',template:reading ? 'reading' : 'skill',title:base,
      objective:scenario.goal,why:'Chuẩn bị cho cuộc hẹn ở thư viện.',reasonRefs:[skill],estMinutes:5,
      level:'A1',targetSkills:[skill],knowledge:[],diagram:null,output:reading ? "Chọn ngày có thể đặt lịch." : null,sources:[],nextTopic:"Xác nhận lịch hẹn",
      sections:reading ? [{heading:'Giờ hẹn',text:'Stadtbibliothek: Termine am Donnerstag oder Freitag. Diese Woche nur am Freitag.'}] : [],
      sheet:reading ? null : {rules:['Dùng Kann ich …? để hỏi lịch sự.'],explanation:'Đặt động từ nguyên mẫu verschieben ở cuối câu.',
        examples:[{text:example,correct:true}],mistakes:[],tips:[],checklist:[]},
      stages:[{stage:reading ? 'read' : 'sheet',itemIds:[]},{stage:reading ? 'analyze' : 'independent',itemIds:['i1']}],
      items:[item],...(!reading && {gradingMode:'whole-lesson'}),
    },
  };
}

export function journeyResult(context, assignments, shared = scenario) {
  return {
    contract:'plan-result/1',contextHash:context.contextHash,summary:'Kế hoạch thử',subjects:[],explorations:[],
    languagePlan:{
      protocol:2,subjectId:context.subjects[0].subjectId,expectedRevision:context.subjects[0].revision,
      assignments,scenario:shared,reason:shared ? 'Tập giao tiếp trong một việc thực tế.' : 'Chưa có đủ thời gian cho một bước.',
    },
    usage:{model:'synthetic-fixture',inputTokens:0,outputTokens:0,ms:0},
  };
}
