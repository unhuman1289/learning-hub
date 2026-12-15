import type { rubricCriterion } from '../contracts/lesson-items.ts';
import type { PlanContext } from '../contracts/ai-common.ts';
import { normalizeErrorLabel } from '../learner-model/rules.ts';
import type { LessonPackageV3 } from '../contracts/lesson-package-v3.ts';
import { isTransferPilot, transferPilotCases, transferPilotIds, type Practice } from './transfer-pilot-cases.ts';

// Each family keeps the full grading requirements fixed across its cases.
// The concrete facts and model answer travel together.
const families = {
  write: {
    level: 'B1',
    maxRevisitItems: 3,
    title: 'Viết lời nhắn về lịch hẹn',
    objective: 'Viết lời nhắn ngắn, lịch sự cho các tình huống đặt hẹn.',
    practice: [
      ['Begrüße eine neue Kursleiterin in einer kurzen Nachricht.', 'Guten Tag, Frau Berger!'],
      ['Bedanke dich für die schnelle Rückmeldung zu deiner Anfrage.', 'Vielen Dank für Ihre schnelle Rückmeldung.'],
      ['Bestätige deiner Kursleiterin kurz, dass du zum vereinbarten Gespräch kommen kannst.', 'Vielen Dank für die Einladung. Ich komme gern zum vereinbarten Gespräch.'],
      ['Bitte um einen Gesprächstermin und nenne zwei selbst gewählte Zeiten.', 'Hätten Sie am Montagvormittag oder am Mittwochnachmittag Zeit für ein Gespräch?'],
    ] satisfies Practice[],
    extraPractice: [
      ['Frage schriftlich nach der Adresse für ein vereinbartes Gespräch.', 'Könnten Sie mir bitte die Adresse für unser Gespräch schicken?'],
      ['Frage, wie lange ein vereinbartes Gespräch ungefähr dauert.', 'Wie viel Zeit soll ich für unser Gespräch einplanen?'],
      ['Bitte um eine kurze Bestätigung für einen vereinbarten Termin.', 'Könnten Sie mir den Termin bitte kurz bestätigen?'],
      ['Frage vor einem Beratungsgespräch, welche Unterlagen du mitbringen sollst.', 'Welche Unterlagen soll ich bitte zum Beratungsgespräch mitbringen?'],
      ['Frage, ob du zum vereinbarten Gespräch etwas vorbereiten sollst.', 'Soll ich für unser Gespräch etwas vorbereiten?'],
      ['Verabschiede dich höflich am Ende einer Nachricht zu einem vereinbarten Gespräch.', 'Ich freue mich auf unser Gespräch. Mit freundlichen Grüßen'],
    ] satisfies Practice[],
    label: 'Hủy hẹn mà không đề xuất giờ thay thế',
    category: 'application',
    criteria: [
      { criterion: 'Bitte um Terminänderung', description: 'Bewertet, ob die Antwort höflich um eine Verschiebung bittet.' },
      { criterion: 'Ersatztermin', description: 'Bewertet, ob die Antwort Freitag als Ersatz vorschlägt.' },
    ],
    sheet: {
      rules: ['Formuliere die Bitte höflich und nenne einen Ersatztermin.'],
      explanation: 'Eine höfliche Frage mit „könnten wir“ eignet sich für eine Terminänderung.',
      examples: [],
      mistakes: [], tips: [], checklist: [],
    },
    cases: [
      {
        prompt: 'Dein Termin in der Stadtbibliothek am Donnerstag fällt aus. Bitte höflich um eine Verschiebung und schlage Freitag vor.',
        solution: 'Guten Tag, könnten wir den Termin in der Stadtbibliothek bitte auf Freitag verschieben?',
      },
      {
        prompt: 'Am Mittwoch kannst du nicht zur Chorprobe kommen. Schreibe dem Chorleiter eine höfliche Bitte um Verschiebung und biete Freitag als Ersatz an.',
        solution: 'Hallo, könnten wir die Chorprobe bitte auf Freitag verschieben?',
      },
    ],
  },
  domain: {
    level: 'Nhập môn',
    maxRevisitItems: 5,
    title: 'Đọc phiếu kiểm tra mẫu giả lập',
    objective: 'Ghi rõ căn cứ và giới hạn của từng nhận xét trên phiếu QC.',
    practice: [
      ['Trên phiếu giả lập, hai mã kiểm danh tính trùng nhau. Viết một câu ghi nhận dữ kiện này.', 'Hai mã kiểm danh tính trên phiếu trùng nhau.'],
      ['Một mẫu đối chứng cho kết quả ngoài khoảng dự kiến. Ghi rõ dữ kiện cần kiểm tra lại.', 'Kiểm tra lại kết quả của mẫu đối chứng nằm ngoài khoảng dự kiến.'],
      ['Vị trí A có 80 lượt đọc và vị trí B có 90 lượt đọc. So sánh hai số liệu.', 'Vị trí B có nhiều hơn vị trí A 10 lượt đọc.'],
      ['Đặt một câu hỏi để làm rõ cách lưu kết quả kiểm tra trên phiếu giả lập.', 'Phiếu lưu kết quả đối chứng ở mục nào?'],
      ['Tự đặt một ví dụ về một dữ kiện QC và viết nhận xét có căn cứ từ dữ kiện đó.', 'Ví dụ: mẫu đối chứng nằm trong khoảng dự kiến. Phiếu ghi nhận đối chứng phù hợp với khoảng này.'],
    ] satisfies Practice[],
    extraPractice: null,
    transferPractice: [
      ['Một phiếu có ngưỡng tối thiểu 100 lượt đọc. Hai vị trí có 95 và 105 lượt. Vị trí nào đạt ngưỡng?', 'Vị trí có 105 lượt đọc đạt ngưỡng.'],
      ['Kết quả đối chứng được ghi ở phiếu riêng. Viết một câu đề nghị đối chiếu hai phiếu trước khi ký báo cáo.', 'Đề nghị đối chiếu với phiếu đối chứng trước khi ký báo cáo.'],
      ['Hai phiếu dùng hai mã khác nhau cho cùng vị trí trên khay. Cần xác nhận thông tin gì trước khi ghép dữ liệu?', 'Cần xác nhận hai mã thực sự chỉ cùng một mẫu.'],
      ['Một kết quả kiểm tra được ghi là chưa có. Viết cách báo cáo chính xác về kết quả đó.', 'Kết quả kiểm tra chưa có và đang chờ cập nhật.'],
      ['Nêu một ví dụ về việc ghi rõ ngưỡng tối thiểu khi báo cáo số lượt đọc trên phiếu giả lập.', 'Ví dụ: vị trí B có 90 lượt đọc, thấp hơn ngưỡng 100 lượt.'],
    ] satisfies Practice[],
    label: 'Suy từ độ sâu sang đã xác minh danh tính và đạt toàn bộ QC',
    category: 'knowledge',
    criteria: [
      { criterion: 'Độ sâu đọc', description: 'Xác định riêng độ sâu đạt ngưỡng.' },
      { criterion: 'Danh tính mẫu', description: 'Xác định riêng danh tính mẫu chưa được xác minh.' },
      { criterion: 'QC toàn bộ', description: 'Kết luận chưa đủ căn cứ xác nhận đạt QC toàn bộ.' },
    ],
    sheet: {
      rules: ['Đánh giá riêng độ sâu, danh tính mẫu và QC toàn bộ theo dữ kiện của từng tình huống.'],
      explanation: 'Mỗi kết luận cần căn cứ riêng trong phiếu kiểm tra.',
      examples: [], mistakes: [], tips: [], checklist: [],
    },
    cases: [
      {
        prompt: 'Phiếu QC giả lập ghi 120 lượt đọc ở vị trí cần tối thiểu 100 lượt. Phiếu thiếu kết quả kiểm mã mẫu và đối chứng. Ghi riêng kết luận về độ sâu, danh tính mẫu và QC toàn bộ.',
        solution: 'Độ sâu đạt ngưỡng. Danh tính mẫu chưa được xác minh vì thiếu kết quả kiểm mã. Chưa đủ căn cứ xác nhận đạt QC toàn bộ vì thiếu kiểm mã và đối chứng.',
      },
      {
        prompt: 'Kiểm toán mô phỏng bàn C: độ sâu vượt ngưỡng, hai mã kiểm danh tính không khớp, cột đối chứng để trống. Ghi riêng kết luận về độ sâu, danh tính mẫu và QC toàn bộ.',
        solution: 'Độ sâu đạt ngưỡng. Danh tính chưa xác minh vì mã không khớp. Chưa thể kết luận đạt QC toàn bộ vì còn vướng danh tính và thiếu đối chứng.',
      },
      {
        prompt: 'Trạm mô phỏng D đo được 70 lượt đọc trong khi yêu cầu tối thiểu là 100. Hai mã xác nhận cùng một mẫu và đối chứng nằm trong khoảng cho phép. Ghi riêng kết luận về độ sâu, danh tính mẫu và QC toàn bộ.',
        solution: 'Độ sâu không đạt vì 70 thấp hơn 100. Danh tính mẫu đã được xác minh bằng mã trùng nhau. Phiếu không đạt QC toàn bộ do thiếu độ sâu, dù đối chứng đạt.',
        grading: [
          'Xác định độ sâu không đạt và đối chiếu 70 lượt đọc với ngưỡng 100.',
          'Xác định danh tính mẫu đã được xác minh bằng hai mã trùng nhau.',
          'Kết luận QC toàn bộ không đạt do độ sâu, dù đối chứng đạt.',
        ],
      },
    ],
  },
  ...transferPilotCases,
};

type Case = { prompt: string; solution: string; grading?: readonly string[] };
function sameCase(a: Case, b: Case) {
  return a.prompt === b.prompt && a.solution === b.solution;
}

type CaseId = keyof typeof families;
type Target = NonNullable<PlanContext['errorRevisitTarget']>;
export type RevisitScope = {
  sensitivity: PlanContext['subjects'][number]['sensitivity'];
  learning_purpose: string | null;
  target_language: string | null;
  framework: string | null;
  instructions: string | null;
  level: string;
  curriculum: string;
};

export function reviewedRevisitScope(scope: RevisitScope, modality: Target['modality']) {
  if (scope.instructions?.trim()) return;
  let framework: {key?: string; custom?: string} | null = null;
  try {
    if (scope.framework) framework = JSON.parse(scope.framework);
  } catch {
    return;
  }
  if (modality === 'write') {
    if (scope.level.trim() === families.write.level && scope.learning_purpose === 'language' &&
        ['de', 'de-DE'].includes(scope.target_language ?? '') &&
        (!framework || framework.key === 'de-cefr' || framework.key === 'milestones') &&
        ['', 'CEFR'].includes(scope.curriculum.trim())) return modality;
    return;
  }
  if (scope.learning_purpose !== 'knowledge' || scope.target_language !== null || framework?.key !== 'custom') return;
  if (scope.level.trim() === families.domain.level && framework.custom === 'MTB QC' &&
      ['', 'MTB QC'].includes(scope.curriculum.trim())) return modality;
  if (scope.sensitivity === 'normal') return transferPilotIds.find(id => {
    const family = families[id];
    return framework.custom === family.framework && scope.level.trim() === family.level &&
      ['', family.framework].includes(scope.curriculum.trim());
  });
}

export function reviewedRevisitCase(target: Target, caseId: CaseId | undefined = target.reviewedCase) {
  if (!caseId || (isTransferPilot(caseId) ? target.modality !== 'domain' : caseId !== target.modality)) return;
  const family = families[caseId];
  if (target.category === family.category && normalizeErrorLabel(target.label) === normalizeErrorLabel(family.label))
    return family;
}

export function compatibleRevisitCase(target: Target, lesson: LessonPackageV3, item: LessonPackageV3['items'][number],
  variant: Case, matchesSkill: (ref: string) => boolean) {
  const family = reviewedRevisitCase(target);
  if (!family || lesson.template !== 'skill' || lesson.knowledge.length || lesson.sections.length ||
      lesson.output || lesson.diagram || !lesson.sheet ||
      Object.entries(family.sheet).some(([field, value]) =>
        field !== 'examples' && JSON.stringify(lesson.sheet![field as keyof typeof family.sheet]) !== JSON.stringify(value))) return;
  const rubric = 'rubric' in item ? item.rubric : undefined;
  if (item.instructions || item.explanation || !rubric || rubric.length !== family.criteria.length ||
      !family.criteria.every(({criterion}) => rubric.some(row => row.criterion === criterion &&
        !row.description && (!row.skill || matchesSkill(row.skill))))) return;
  const cases: readonly Case[] = family.cases;
  const baseline = cases.find(entry => sameCase(entry, item));
  const changed = cases.find(entry => entry !== baseline && sameCase(entry, variant));
  if (!baseline || !changed) return;
  return rubric.map(row => {
    const index = family.criteria.findIndex(rule => rule.criterion === row.criterion);
    return {...row, ...('framework' in family ? {points:1} : {}),
      description:changed.grading?.[index] ?? family.criteria[index].description};
  });
}

export function revisitPracticeOptions(family: NonNullable<ReturnType<typeof reviewedRevisitCase>>, count: number) {
  const practice = family.practice;
  const transfer = 'transferPractice' in family ? family.transferPractice : [];
  const extras = family.extraPractice;
  const fit = (bank: Practice[]) => [
    ...bank.slice(0, Math.min(count - 1, bank.length - 1)),
    ...Array.from({length:Math.max(0,count-bank.length)}, (_, index)=>extras?.[index] ?? ordinaryPractice(index)),
    bank[bank.length - 1],
  ];
  return {
    standard: fit(practice),
    transfer: transfer.length ? fit(transfer) : 'framework' in family && extras ? fit(extras) : undefined,
    reserve: transfer.length ? [...practice,...transfer,...Array.from({length:count+25}, (_, index)=>ordinaryPractice(index))]
      : 'framework' in family && extras ? [...practice,...extras] : [],
  };
}

export function canonicalRevisitLesson(family: NonNullable<ReturnType<typeof reviewedRevisitCase>>,
  lesson: LessonPackageV3, practice: readonly Practice[],
  revisit?: {itemId: string; variant: Case; rubric: typeof rubricCriterion._output[]}): LessonPackageV3 {
  // Only structural fields needed for assignment and evidence may come from
  // the plan. Every field that can carry prose comes from the fixed family.
  const ordinaryRubric = [
    {criterion:'Đáp ứng yêu cầu', points:1, description:'Trả lời đúng nhiệm vụ được giao.'},
    {criterion:'Diễn đạt rõ', points:1, description:'Ghi câu trả lời rõ ràng, có đủ chi tiết cần thiết.'},
  ];
  return {
    contract:'lesson-package/3', kind:lesson.kind, template:'skill', gradingMode:lesson.gradingMode,
    title:family.title, objective:family.objective,
    why:('framework' in family ? 'Ví dụ tự soạn. ' : '') + (revisit ? 'Có một câu tự làm để thử lại kỹ năng từng gặp khó.' : 'Luyện kỹ năng qua các tình huống ngắn.'),
    estMinutes:lesson.estMinutes, level:family.level, reasonRefs:[], targetSkills:lesson.targetSkills,
    sheet:family.sheet, sections:[], diagram:null, knowledge:[], output:null, sources:[],
    nextTopic:family.objective,
    stages:lesson.stages.map(({stage,itemIds})=>({stage,itemIds})),
    items:lesson.items.map((item,index)=>{
      const isRevisit = item.id === revisit?.itemId;
      const [prompt,solution] = practice[index];
      return {
        id:item.id, skills:item.skills, difficulty:item.difficulty, estMinutes:item.estMinutes,
        activity:isRevisit && 'framework' in family ? 'apply' : item.activity,
        input:item.input === 'short' ? 'short' : 'long', attachment:'none',
        prompt:isRevisit ? revisit.variant.prompt : prompt,
        solution:isRevisit ? revisit.variant.solution : solution,
        rubric:isRevisit ? revisit.rubric : ordinaryRubric,
        hints:!isRevisit && index === 0 ? [family.sheet.rules[0]] : [],
      };
    }),
  };
}

function ordinaryPractice(extra: number): Practice {
  // The text exercise compares two observations without drawing a QC conclusion.
  const first = 60 + extra;
  const difference = 4 + extra;
  return [
    `Phiếu giả lập ghi ${first} lượt đọc ở mẫu A và ${first + difference} lượt ở mẫu B. Ghi rõ mẫu nào có nhiều lượt đọc hơn và chênh lệch bao nhiêu.`,
    `Mẫu B có nhiều hơn mẫu A ${difference} lượt đọc.`,
  ];
}

/** Reviewed prompts may arrive from older prepared jobs, whose criterion titles contain answers. */
export function isReviewedRevisitPrompt(prompt: string) {
  return Object.values(families).some(family => family.cases.some(entry => entry.prompt === prompt));
}

export function revisitCaseInstructions(target: Target) {
  const family = reviewedRevisitCase(target);
  if (!family) return '';
  const {cases, criteria, sheet} = family;
  return ' Chỉ gửi errorRevisit nếu tình huống của bài phù hợp với các câu đã kiểm tra dưới đây. '
    + 'Dùng nguyên văn prompt và solution của một câu trong lesson, và một câu khác chưa giao trong errorRevisit. '
    + 'Dùng nguyên văn sheet và đủ tên criterion. Giữ knowledge và sections rỗng, output và diagram là null. Không thêm description hoặc đáp án vào phần người học thấy. '
    + 'Giữ nguyên số câu, thời lượng, phạm vi nguồn và các yêu cầu của bài chính. '
    + 'Nếu không có hai câu phù hợp, soạn bài thường và bỏ errorRevisit. Các câu: '
    + JSON.stringify({cases:cases.map(({prompt,solution})=>({prompt,solution})), criteria:criteria.map(rule=>rule.criterion), sheet});
}
