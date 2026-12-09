/** Provider wire references are local to the visible excerpt and contain no URL. */
export function providerCitations(context, prompt) {
  if (context.subjects.length !== 1 || context.goalAssignment || context.languagePlan) return null;
  const notes = prompt.knowledge?.notes ?? [];
  const ids = [...new Set(notes.map(note=>note.sourceId))].sort();
  const subjectId = context.subjects[0].subjectId;
  const refs = new Map(ids.map((id,index)=>[id,'source-'+(index+1)]));
  for (const note of notes) {
    note.citationRef = refs.get(note.sourceId);
    delete note.sourceId;
    delete note.url;
  }
  const sources = new Map();
  for (const note of context.knowledge?.notes ?? []) {
    const ref = refs.get(note.sourceId);
    if (ref && !sources.has(ref)) sources.set(ref,note);
  }
  return {subjectId,byRef:new Map([...refs.values()].flatMap(ref=>sources.has(ref) ? [[ref,sources.get(ref)]] : []))};
}

export function resolveProviderCitations(result, citations) {
  if (!citations) return result;
  const resolve = (subjectId, lesson) => {
    if (!Array.isArray(lesson?.sources) || !lesson.sources.length) return;
    if (subjectId !== citations.subjectId) throw new Error('Nguồn nằm ngoài sổ của lượt soạn.');
    const seen = new Set();
    lesson.sources = lesson.sources.map(entry=>{
      const ref = entry?.ref;
      const note = citations.byRef.get(ref);
      if (!note || Object.keys(entry).length!==1 || seen.has(ref)) throw new Error('Mỗi trích dẫn cần một mã nguồn được Hub cấp.');
      seen.add(ref);
      // The apply service verifies this identity against the active notebook and
      // fills dates and read scope from the canonical row before saving.
      return {title:note.title,url:note.url,readScope:note.read_scope,
        retrievedAt:'1970-01-01T00:00:00Z',publishedAt:null};
    });
  };
  if (Array.isArray(result?.subjects))
    for (const subject of result.subjects) {
      resolve(subject?.subjectId,subject?.primaryLesson);
      resolve(subject?.subjectId,subject?.reviewSet);
    }
  if (Array.isArray(result?.explorations))
    for (const entry of result.explorations) resolve(entry?.subjectId,entry?.lesson);
  return result;
}
