import { openingResult } from './unified-assignment.mjs';
import { solReceipt } from './sol-receipt.mjs';
import { adaptivePrimaryKinds } from '../../lib/ai-jobs/adaptive.ts';

export function goalTimeoutReply(context) {
  const result = openingResult(context, false);
  const target = context.adaptive?.targetSkills[0] ?? context.subjects[0].skills[0].skillId;
  const entry = result.subjects[0];
  const lesson = entry.primaryLesson;
  delete entry.openingSteps;
  entry.skillChanges = [];
  if (context.adaptive?.roadmapTask==='replan') {
    entry.openingSteps = Array.from({length:5}, (_,index) => ({
      title: 'Bước lập bảng '+(index+1), objective: 'So sánh cách ghi '+(index+1),
      situation:'Lập bảng vật dụng cho lớp', skills:[target], requires:[], band:1, kind:'mixed',
    }));
  }
  Object.assign(lesson,{
    kind: context.adaptive ? adaptivePrimaryKinds(context.adaptive.mode)?.[0] ?? 'new' : 'new',
    title:'Đối chiếu bảng vật dụng', objective:'Giải thích cách kiểm tra tổng trong bảng',
    targetSkills:[target],
    sheet:{
      rules:['Cộng theo từng loại trước khi đối chiếu tổng.'],
      explanation:'Đối chiếu tổng theo hàng và theo cột để phát hiện giá trị bỏ sót.',
      examples:[{text:'Ba bút đỏ và hai bút xanh có tổng là năm.',correct:true}],
      mistakes:['Tính lại một loại hai lần làm sai tổng.'],tips:[],checklist:[],
    },
  });
  const prompts = [
    'Viết cách kiểm tra tổng số bút đỏ và xanh.',
    'Giải thích vì sao phải ghi bút chì ở một loại riêng.',
    'Chỉ ra lỗi nếu tính lại hai bút xanh.',
    'Đề xuất cách đối chiếu số hộp với số bút.',
    'Viết cách báo chênh lệch khi thiếu một hộp.',
  ];
  for (const [index,item] of lesson.items.entries()) {
    item.prompt=prompts[index];
    item.skills=[target];
    item.rubric=[{criterion:'Nêu đúng cách đối chiếu với dữ liệu trong bảng',points:2,skill:target},
      {criterion:'Chỉ ra được thông tin cần kiểm tra',points:1,skill:target}];
    item.hints=['Xét riêng mỗi hàng trước khi cộng.'];
    item.solution='Ghi số lượng theo loại, cộng từng hàng và so với tổng đã ghi.';
    item.difficulty=Math.max(1,context.adaptive?.difficulty?.min ?? 1);
  }
  Object.assign(result.goalAssignment.scenario,{
    situation:'Lớp học có ba bút đỏ, hai bút xanh, bốn bút chì và hai hộp.',
    objective:lesson.objective,output:'Một bảng kiểm kê đã đối chiếu',
    steps:[{id:'check',label:'Đối chiếu bảng',reason:'Kiểm tra tổng trước khi bàn giao.',
      items:lesson.items.map(item=>({id:item.id,skill:target,modality:'domain'}))}],
  });
  return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
}
