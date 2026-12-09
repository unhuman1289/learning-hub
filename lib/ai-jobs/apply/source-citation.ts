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
) {
  if (!lesson.sources.length && lesson.template === 'skill') return lesson;
  // Match the notebook selected by the snapshot and the claim-time knowledge guard.
  const excerptSubject = job.subject_id ?? (context.subjects.length === 1 ? context.subjects[0].subjectId : null);
  const {sources,unmatched} = await bindLessonSources(db,
    subjectId === excerptSubject ? context.knowledge : undefined,subjectId,lesson.sources);
  for (const {index} of unmatched)
    issue(path+'/sources/'+index,'unverified_source','Chỉ ghi nguồn đã mở trong lượt soạn; nếu không có nguồn, hãy soạn bài kỹ năng.');
  if (unmatched.length) return null;
  if (lesson.template === 'reading' && !sources.some(source => source.readScope === 'full' || source.readScope === 'partial')) {
    issue(path+'/sources','unverified_source','Bài đọc cần nguồn đã mở toàn văn hoặc một phần. Nếu không có nguồn, hãy soạn bài kỹ năng.');
    return null;
  }
  return {...lesson,sources};
}
