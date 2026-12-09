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
    if (!Array.isArray(lesson?.sources) || !lesson.sources.length) return undefined;
    if (subjectId !== citations.subjectId) throw new Error('Nguồn nằm ngoài sổ của lượt soạn.');
    const seen = new Set();
    const sourceIds = [];
    lesson.sources = lesson.sources.map(entry=>{
      const ref = entry?.ref;
      const note = citations.byRef.get(ref);
      if (!note || Object.keys(entry).length!==1 || seen.has(ref)) throw new Error('Mỗi trích dẫn cần một mã nguồn được Hub cấp.');
      seen.add(ref);
      sourceIds.push(note.sourceId);
      // The parallel ID list travels only inside Hub. Apply binds each selected
      // ID to the active excerpt and takes canonical dates from that same row.
      return {title:note.title,url:note.url,readScope:note.read_scope,
        retrievedAt:'1970-01-01T00:00:00Z',publishedAt:null};
    });
    return sourceIds;
  };
  if (Array.isArray(result?.subjects))
    for (const subject of result.subjects) {
      if (!subject) continue;
      subject.primarySourceIds = resolve(subject.subjectId,subject.primaryLesson);
      subject.reviewSourceIds = resolve(subject.subjectId,subject.reviewSet);
    }
  if (Array.isArray(result?.explorations))
    for (const entry of result.explorations) {
      if (entry) entry.sourceIds = resolve(entry.subjectId,entry.lesson);
    }
  return result;
}
