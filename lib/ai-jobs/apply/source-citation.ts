import type { PlanContext } from '../../contracts/ai-common.ts';
import type { LessonPackage } from '../../contracts/lesson-package-v3.ts';
import type { EvidenceDb } from '../../evidence/submit.ts';
import { bindLessonSources } from '../../knowledge/service.ts';
import type { Job } from '../context/common.ts';

export async function bindPlanLessonSources(
  db:EvidenceDb,
  job:Job,
  context:PlanContext,
  subjectId:string,
  lesson:LessonPackage,
  path:string,
  issue:(path:string,code:string,message:string)=>void,
  sourceIds?: readonly string[],
) {
  const owned = context.subjects.find(subject=>subject.subjectId===subjectId)?.sourceScope==='notebook';
  if (owned && !lesson.sources.length) {
    issue(path+'/sources','notebook_sources','Bài cần trích ít nhất một tài liệu đã gắn với sổ.');
    return null;
  }
  if (sourceIds && sourceIds.length !== lesson.sources.length) {
    issue(path+'/sources','unverified_source','Danh sách mã nguồn phải khớp các trích dẫn của bài.');
    return null;
  }
  if (!lesson.sources.length && lesson.template === 'skill') return lesson;
  // Match the notebook selected by the snapshot and the claim-time knowledge guard.
  const excerptSubject = job.subject_id ?? (context.subjects.length === 1 ? context.subjects[0].subjectId : null);
  const {sources,unmatched} = await bindLessonSources(db,
    subjectId === excerptSubject ? context.knowledge : undefined,subjectId,lesson.sources,owned,sourceIds);
  for (const {index} of unmatched)
    issue(path+'/sources/'+index,'unverified_source','Chỉ ghi nguồn đã mở trong lượt soạn; nếu không có nguồn, hãy soạn bài kỹ năng.');
  if (unmatched.length) return null;
  if (lesson.template === 'reading' && !sources.some(source => source.readScope === 'full' || source.readScope === 'partial')) {
    issue(path+'/sources','unverified_source','Bài đọc cần nguồn đã mở toàn văn hoặc một phần. Nếu không có nguồn, hãy soạn bài kỹ năng.');
    return null;
  }
  return {...lesson,sources};
}
