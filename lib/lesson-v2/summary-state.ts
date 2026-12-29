export type SummaryAttempt = { result: string | null } | undefined;
export function summaryState(attempts: SummaryAttempt[], waiting: boolean) {
  const corrections = attempts.flatMap((a, index) => a?.result === 'incorrect' || a?.result === 'partial' ? [index] : []);
  const correct = attempts.filter(a => a?.result === 'correct').length;
  const graded = !waiting && !attempts.some(a => a && !a.result) && attempts.some(a => !!a?.result);
  return { graded, corrections, correct };
}

export function summaryScore(correct: number, graded: number, total: number, blank: number, ungradable = 0, partial = 0) {
  if (partial) {
    // Describe outcomes from the latest receipt. These counts are not a new score.
    const incorrect = graded - correct - partial;
    return [
      correct ? `${correct} câu đúng hoàn toàn` : '',
      `${partial} câu đúng một phần`,
      incorrect > 0 ? `${incorrect} câu chưa đúng` : '',
      ungradable ? `${ungradable} câu chưa đủ điều kiện chấm` : '',
      blank ? `${blank} câu chưa làm` : '',
    ].filter(Boolean).join(' · ');
  }
  if (ungradable) {
    const parts = [graded ? `${correct}/${graded} câu chấm được trả lời đúng` : '', `${ungradable} câu chưa đủ điều kiện chấm`,
      blank ? `${blank} câu chưa làm` : ''];
    return parts.filter(Boolean).join(' · ');
  }
  return blank ? `${correct}/${graded} câu đã làm đúng · ${blank} câu chưa làm` : `${correct}/${total} câu đúng`;
}
