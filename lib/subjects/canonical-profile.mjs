export const privateAssessmentHeading='Đánh giá gần đây:';
export const privateNotesHeading='Lưu ý riêng:';
const purposeHeading='Mục tiêu học:';
const currentLevelHeading='Trình độ hiện tại:';
const emptyAssessment='Chưa có kết quả đã xác minh.';
const profileMax=2000;
const privateBoundary=/^(?:[ \t]*#{1,6}[ \t]+)?[ \t]*(?:Đánh giá gần đây|Ghi chú riêng|Lưu ý riêng)[ \t]*:/im;
const privateNotesBoundary=/^(?:[ \t]*#{1,6}[ \t]+)?[ \t]*(?:Ghi chú riêng|Lưu ý riêng)[ \t]*:/im;

/** One bound external-facing projection. Never include assessment or private
 * notes; both stay in the canonical document, not a second editable field. */
export function profileLearningGuidance(text,privateLayout=false) {
  const match=privateBoundary.exec(text);
  let value=(match?text.slice(0,match.index):text).trim();
  const explicitPurpose=value.startsWith(purposeHeading+'\n');
  const level=value.indexOf('\n\n'+currentLevelHeading+'\n');
  // A formerly private layout without an explicit purpose and an unambiguous end
  // is local-only, even if an editor removed every heading on two successive saves.
  if(privateLayout&&(!explicitPurpose||(!match&&level<0)))return '';
  if(level>=0)value=value.slice(0,level).trim(); // Existing level ABI is separate.
  if(explicitPurpose)value=value.slice(purposeHeading.length+1).trim();
  return value;
}
const recentBlock=value=>privateAssessmentHeading+'\n'+value;

export function makeInitialNotebookProfile(goal,level) {
  const guidance=profileLearningGuidance(goal.trim());
  if(!guidance)return null;
  const autoAssessment=recentBlock(emptyAssessment);
  const label=level?.trim();
  const text=[purposeHeading+'\n'+guidance, currentLevelHeading+'\n'+
    (label ? 'AI đề xuất, chưa xác minh: '+label:'Chưa xác định.'), autoAssessment,privateNotesHeading].join('\n\n');
  return text.length<=profileMax?{text,guidance,autoAssessment}:null;
}
function autoAssessmentStart(text,block) {
  if(!block||!block.startsWith(privateAssessmentHeading+'\n'))return null;
  const markers=[...text.matchAll(/^(?:[ \t]*#{1,6}[ \t]+)?[ \t]*Đánh giá gần đây[ \t]*:/gim)];
  if(markers.length!==1)return null;
  const index=markers[0].index;
  const end=index+block.length;
  return text.slice(index,end)===block && (end===text.length||text.slice(end,end+2)==='\n\n') ? index : null;
}
export function editCanonicalNotebookProfile(text, previousBlock,previousPrivateLayout) {
  const unchangedOwnedAssessment=autoAssessmentStart(text,previousBlock)!==null;
  const privateLayout=previousPrivateLayout||text.startsWith(purposeHeading+'\n')||privateNotesBoundary.test(text)||
    privateBoundary.test(text)&&!unchangedOwnedAssessment;
  return {text,privateLayout,guidance:profileLearningGuidance(text,privateLayout),
    autoAssessment:previousBlock===null?null:unchangedOwnedAssessment?previousBlock:''};
}

/** Bounded weekly update owns only its exact unchanged line block. Existing
 * ordinary plain goals can gain the first dated line by append, never replace.
 * Empty or structured owner-entered text is not made automatic by guessing. */
export function patchCanonicalAssessment(input,note){
  if(!note || !input.text.trim())return null;
  const next=recentBlock(note);
  if(input.block===next)return null;
  let text;
  const start=autoAssessmentStart(input.text,input.block);
  if(start!==null){
    text=input.text.slice(0,start)+next+input.text.slice(start+input.block.length);
  } else if(input.firstLegacy&&!input.block&&!privateBoundary.test(input.text)) {
    text=input.text+'\n\n'+next;
  } else return null;
  if(text.length>profileMax||profileLearningGuidance(text,input.privateLayout)!==input.guidance)return null;
  return {text,autoAssessment:next};
}

// No API flips this operational gate. Legacy Workers must already be drained.
export const canonicalStorageAdmission="EXISTS(SELECT 1 FROM notebook_profile_storage_gate WHERE id=1 AND enabled=1)";
