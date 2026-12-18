export const engineBook = 'sub_81000000000000000001';
export const engineSkill = 'sk_engineFixture01';
export const engineGoal = 'Đọc số liệu và giải thích phép so sánh';

export const engineFamilies = [
  { framework:'de-cefr', level:'A1', strand:'Đọc tìm chi tiết', stimulus:'Am Montag ist die Bibliothek geschlossen. Am Dienstag öffnet sie um neun Uhr.',
    question:'Wann öffnet die Bibliothek am Dienstag?', choices:['Um neun Uhr','Am Montag'], answer:'Der Satz nennt Dienstag und neun Uhr.' },
  { framework:'de-cefr', level:'A2', strand:'Tương tác viết', stimulus:'Fiktive Nachricht: Dienstag um elf geht nicht. Passt Mittwoch?',
    question:'Welcher Tag wird als Ersatz angeboten?', choices:['Mittwoch','Dienstag'], answer:'Ja, Mittwoch passt. Ist elf Uhr noch möglich?' },
  { framework:'de-cefr', level:'B1', strand:'Trung gian văn bản', stimulus:'Die Bibliothek hat wegen eines Umbaus einen neuen Eingang im Hof und öffnet eine Stunde später.',
    question:'Wo ist der neue Eingang?', choices:['Im Hof','Am alten Haupteingang'], answer:'Lối vào chuyển ra sân. Thư viện mở muộn hơn một giờ.' },
  { framework:'vn-gdpt-2018-toan', level:'7', strand:'Số và Đại số', stimulus:'Ba túi cùng loại có tổng khối lượng 6 kg.',
    question:'Trong giả thiết, các túi có cùng khối lượng hay không?', choices:['Có','Không'], answer:'Chia 6 kg cho 3 để được 2 kg mỗi túi.' },
  { framework:'vn-gdpt-2018-toan', level:'9', strand:'Thống kê và Xác suất', stimulus:'Trong mẫu giả lập, nhóm A có 12 lượt, nhóm B có 7 lượt.',
    question:'Nhóm nào có nhiều lượt hơn trong mẫu?', choices:['Nhóm A','Nhóm B'], answer:'Trong mẫu, 12 lớn hơn 7. Chưa đủ căn cứ suy rộng.' },
  { framework:'vn-gdpt-2018-toan', level:'11', strand:'Hình học và Đo lường', stimulus:'Hai đoạn thẳng trên bản vẽ giả lập có độ dài 12 cm và 7 cm.',
    question:'Đoạn nào dài hơn trong bản vẽ?', choices:['Đoạn 12 cm','Đoạn 7 cm'], answer:'12 cm lớn hơn 7 cm nên đoạn thứ nhất dài hơn.' },
  { framework:'vn-gdpt-2018-khtn', level:'7', strand:'Đo tốc độ', stimulus:'Xe mô hình đi 12 m trong 3 s.',
    question:'Đại lượng nào có đơn vị giây?', choices:['Thời gian','Quãng đường'], answer:'Lấy 12 m chia cho 3 s, được 4 m/s.' },
  { framework:'vn-gdpt-2018-sinh', level:'10', strand:'Quan sát tế bào', stimulus:'Bảng minh họa mô phỏng ghi hai nhóm ảnh đều có màng tế bào, chỉ nhóm A có thành tế bào.',
    question:'Nhóm nào có thành tế bào trong bảng?', choices:['Nhóm A','Nhóm B'], answer:'Bảng ghi cả hai có màng nhưng chỉ nhóm A có thành tế bào.' },
  { framework:'custom', level:'8', strand:'Lịch sử · phân biệt ghi chép hư cấu', stimulus:'Tư liệu hư cấu A là sổ trực ghi ngày mở hội. Tư liệu hư cấu B là hồi ký viết mười năm sau.',
    question:'Tư liệu nào được ghi ngay vào thời điểm sự kiện?', choices:['Sổ trực A','Hồi ký B'],
    answer:'Sổ trực A ghi vào thời điểm đó. Cần đối chiếu thêm người ghi và mục đích ghi chép.' },
  { framework:'custom', level:'12', strand:'GDKT&PL · đọc điều kiện trong tình huống giả lập', stimulus:'Trong bài mô phỏng, phiếu A có bảng phí đầy đủ. Phiếu B chỉ có tổng giá và chưa ghi các khoản phí.',
    question:'Phiếu nào công khai đầy đủ các khoản phí trong tình huống?', choices:['Phiếu A','Phiếu B'],
    answer:'Phiếu A liệt kê các khoản phí. Chưa đủ dữ kiện để kết luận phiếu nào rẻ hơn.' },
  { framework:'custom', level:'chuyên sâu', strand:'Đọc nhật ký tính giờ giả lập', stimulus:'Nhật ký hư cấu: lượt 1 đọc 10 ms và tổng 40 ms; lượt 2 đọc 10 ms và tổng 70 ms.',
    question:'Đại lượng nào giữ nguyên?', choices:['Thời gian đọc','Tổng thời gian'], answer:'Thời gian đọc giữ ở 10 ms. Cần đo từng bước còn lại trước khi quy nguyên nhân.' },
  { framework:'custom', level:'chuyên sâu', strand:'Độ phủ và QC bảng kết quả giải trình tự người giả lập', stimulus:'Bảng số liệu hư cấu chỉ có thống kê tổng hợp. Mẫu A có độ phủ báo cáo 30×, 96% vùng có dữ liệu. Mẫu B có 30×, 74% vùng có dữ liệu.',
    question:'Mẫu nào có tỷ lệ vùng có dữ liệu thấp hơn?', choices:['Mẫu B','Mẫu A'], answer:'Mẫu B chỉ có 74%, dù hai mẫu đều báo cáo 30×. Không kết luận về vùng thiếu dữ liệu.' },
];

export function enginePackage(skill = engineSkill, family = engineFamilies[3]) {
  const basis = {activity:'apply',skills:[skill],difficulty:1,attachment:'none',hints:[],estMinutes:2};
  const numeric = family === engineFamilies[3];
  return {
    contract:'lesson-package/3', engineRevision:2, gradingMode:'whole-lesson', kind:'new', template:'skill',
    title:'Đọc dữ kiện trong bài thử', objective:family.strand, why:'Tập kiểm tra căn cứ trước khi kết luận.',
    level:family.level, reasonRefs:[], targetSkills:[skill], estMinutes:numeric?6:5, diagram:null, sections:[],
    knowledge:[{kind:'table',...(family.table ?? {headers:['Dữ kiện'],rows:[[family.stimulus]]})}], output:null, nextTopic:'Giải thích bằng dữ kiện', sources:[],
    sheet:{rules:['Đọc kỹ dữ kiện trong bảng.'],explanation:family.stimulus,examples:[],mistakes:[],tips:[],checklist:[]},
    stages:[{stage:'sheet',itemIds:[]},{stage:'independent',itemIds:numeric?['i1','i2','i3']:['i1','i3']}],
    items:[
      {...basis,id:'i1',input:'choice',prompt:family.question,solution:family.choices[0],
        choices:family.choices.map((text,index) => ({id:index===0?'a':'b',text})),key:{type:'choice',correct:['a']}},
      ...(numeric?[{...basis,id:'i2',input:'short',prompt:'Ba túi có tổng khối lượng 6 kg. Ghi khối lượng mỗi túi với ký hiệu kg.',
        solution:'2 kg',key:{type:'numeric',value:'2',tolerance:0,unit:'kg'}}]:[]),
      {...basis,estMinutes:numeric?2:3,id:'i3',input:'long',prompt:family.openPrompt ?? 'Viết phần giải thích dựa trên dữ kiện trong bảng.',
        instructions:'Nêu một chi tiết và giải thích kết luận.',
        rubric:[{criterion:'Chi tiết có căn cứ',description:family.criteria?.[0] ?? 'Chỉ ra một chi tiết thực sự có trong tình huống.',points:2,skill},
          {criterion:'Kết luận có giải thích',description:family.criteria?.[1] ?? 'Nêu kết luận phù hợp và nối với chi tiết. Chấp nhận diễn đạt tương đương.',points:1,skill}],
        solution:family.answer},
    ],
  };
}

export function enginePlan(context, family) {
  const s = context.subjects[0], skill = context.adaptive?.targetSkills[0] ?? s.skills[0].skillId;
  const lesson = enginePackage(skill,family);
  const items = lesson.items.map(item => ({id:item.id,skill,modality:'domain'}));
  return {
    contract:'plan-result/1', contextHash:context.contextHash, summary:'Bài mô phỏng',
    subjects:[{subjectId:s.subjectId,expectedRevision:s.revision,expectedOpenPrimaryLessonId:s.slot.openPrimaryLessonId,
      action:'assign',reason:'Dùng dữ kiện giả lập.',primaryLesson:lesson,reviewSet:null,masteryProposals:[],requestsHandled:[],progressSummary:'',skillChanges:[]}],
    explorations:[],
    goalAssignment:{protocol:1,scenario:{protocol:1,situation:'Bảng dữ kiện thử trong lớp học.',objective:engineGoal,
      output:'Một kết luận có căn cứ.',sourceIds:[],steps:[{id:'explain',label:'Giải thích',reason:'Đọc rồi kiểm tra dữ kiện.',items}]}},
    usage:{model:'gpt-6.2-sol',inputTokens:10,outputTokens:20,ms:1},
  };
}

export function engineAssessment(context, quote) {
  return {
    contract:'assess-result/1', contextHash:context.contextHash, summary:'Đã xem các câu mở.',
    grades:context.attempts.map(a=>({attemptId:a.attemptId,result:'correct',score:1,feedback:'Giải thích có căn cứ.',
      correction:a.solution,errors:[],checkItem:null,
      rubricScores:a.rubric.map(rule=>({criterion:rule.criterion,points:rule.points,max:rule.points,quote}))})),
    diagnosis:[],masteryProposals:[],reviewProposals:[],errorPatternUpdates:[],recheckDecision:null,
    usage:{model:'gpt-6.2-sol',inputTokens:10,outputTokens:20,ms:1},
  };
}

export function extraEnginePlan(context, family, label = '') {
  const result = enginePlan(context, family);
  const subject = result.subjects[0];
  const lesson = subject.primaryLesson;
  const request = context.explorations[0];
  lesson.kind = {learn:'new',practice:'remediation',personal:'exploration'}[context.adaptive?.mode] ?? 'new';
  if (label) {
    lesson.title = label;
    for (const item of lesson.items) item.prompt = label + ' · ' + item.prompt;
  }
  Object.assign(subject,{action:'no_action',primaryLesson:null,reason:context.adaptive?.reason ?? subject.reason});
  result.explorations = [{requestId:request.requestId,subjectId:request.subjectId,action:'assign',reason:'Luyện dữ kiện.',lesson}];
  if (!context.goalAssignment) delete result.goalAssignment;
  return result;
}

export const listeningEngineFixture = {
  book:'sub_81000000000000000071',
  skill:'sk_engineListening01',
  lesson:'les_81000000000000000071',
  hashF:'a'.repeat(64),
  hashM:'b'.repeat(64),
  transcript:'Fixture: Der Bus fährt heute nur bis zum Markt.',
  answer:'Der Bus fährt nur bis zum Markt.',
};
