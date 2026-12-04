// Local duplicate checks reduce rejected drafts; the Hub's own checks remain authoritative.
const norm = (text) => String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 160);

/** Lessons of a plan result with their JSON path, in the order the Hub reports paths. */
function lessonsOf(plan) {
  const lessons = [];
  plan.subjects?.forEach((subject, i) => {
    if (subject.primaryLesson) lessons.push({ path: `/subjects/${i}/primaryLesson`, lesson: subject.primaryLesson });
    if (subject.reviewSet) lessons.push({ path: `/subjects/${i}/reviewSet`, lesson: subject.reviewSet });
  });
  plan.explorations?.forEach((request, i) => {
    if (request.lesson) lessons.push({ path: `/explorations/${i}/lesson`, lesson: request.lesson });
  });
  return lessons;
}

/** Same shape as the Hub's duplicate_item errors, for prompts repeated in this plan or in the recent lessons. */
export function findDuplicates(plan, context) {
  const seen = new Map(context.subjects.flatMap(subject => (subject.recentLessons ?? [])
    .flatMap(lesson => (lesson.items ?? []).map(item => norm(item.prompt)))).filter(Boolean).map(prompt => [prompt, null]));
  const errors = [];
  for (const { path, lesson } of lessonsOf(plan))
    lesson.items.forEach((item, index) => {
      const key = norm(item.prompt);
      const itemPath = `${path}/items/${index}/prompt`;
      if (seen.has(key)) {
        const earlier = seen.get(key);
        errors.push({ path: itemPath, code: 'duplicate_item', message: earlier
          ? `Câu trùng với ${earlier}. Viết đề mới cho câu ở path bị báo.`
          : 'Câu trùng câu đã dùng gần đây. Viết đề cụ thể khác hẳn, kể cả khi chỉ dẫn chung giống nhau.' });
      } else {
        seen.set(key, itemPath);
      }
    });
  return errors;
}

export const KEY_EXAMPLES = [
  'Ví dụ `key` hợp lệ (không thêm trường khác):',
  '- choice: {"type":"choice","correct":["b"]} (chữ a–f thường, khớp `choices`)',
  '- text: {"type":"text","accepted":["kann"],"caseSensitive":false} (1–10 đáp án)',
  '- numeric: {"type":"numeric","value":"12.5","tolerance":0.1,"unit":null} (value là chuỗi)',
  '- cloze: {"type":"cloze","blanks":[{"type":"text","accepted":["den"],"caseSensitive":false}]} (số chỗ trống = số `fragments` − 1)',
  '- match: {"type":"match","pairs":[["l1","r2"],["l2","r1"]]}; order: {"type":"order","sequence":["s2","s1","s3"]}',
  '- label: {"type":"label","labels":[{"type":"text","accepted":["nhân"],"caseSensitive":false}]} (một nhãn mỗi `marks`)',
  '- table: {"type":"table","cells":[{"type":"text","accepted":["có"],"caseSensitive":false}]} (hàng nhân cột ô, theo hàng)',
].join('\n');
