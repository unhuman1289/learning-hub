import {withoutLocalFractionConsent} from './lesson-v2/local-fraction-consent-key.mjs';
import { profileLearningGuidance } from './subjects/canonical-profile.mjs';
import { createHash } from 'node:crypto';
import { verifyListeningAudio } from './audio/restore-listening.mjs';
import {historyOnlyLongVoice} from './audio/scoped-long-custody.ts';
import {originalListeningVoices,extendedListeningPairs} from './audio/listening-export-custody.ts';
import { verifyListeningExportCustody } from './audio/restore-listening-custody.mjs';
import { AUDIO_HASH } from './audio/hash.mjs';
import { canonical } from './ai-jobs/context/common.ts';
import { planResult } from './contracts/ai-common.ts';
import { goalAssignmentMetadata } from './contracts/goal-assignment.ts';

/** Restore inserts in this order, so parent rows (subjects, lessons) exist before their children. */
export const backupColumns={
 daily_cron_runs:['learning_day','scheduled_at','captured_at','status','snapshot','outcome','finished_at'],
 learning_workspace:['owner','payload','revision','updated'],
 learner_settings:['user_id','daily_target_minutes','updated','role','display_name','explain_language','preferences','ai_budget','personal_prompt','avatar','tutor_enabled','tutor_self','tutor_call'],
 guardians:['guardian_id','learner_id','created_by','created_at'],
 subjects:['id','learner_id','title','template','sensitivity','goal','level','curriculum','limits','weight','status','ai_enabled','legacy_track','system_kind','instructions','opening_brief','opening_title','setup_protocol','opening_protocol','learning_purpose','target_language','knowledge_freshness_days','source_scope','source_scope_review_pending','profile_edited','profile_text','profile_private_layout','profile_auto_assessment','profile_review_week','framework','topic_key','roadmap_replan','progress_summary','roadmap','progress_updated_at','revision','created_by','created_at','updated_at'],
 ai_subject_controls:['subject_id','openai_enabled','tts_enabled','updated_by','updated_at'],
 ai_control_log:['id','subject_id','field','old_value','new_value','changed_by','changed_at'],
 ai_control_initialization:['id','initialized_at'],
 ai_speech_calls:['hash','openai_calls'],
 calibration_schedules:['schedule_key','job_id'],
 calibration_jobs:['id','kind','status','calls','schedule_key','lease_token','lease_expires_at','error','created_at','updated_at','finished_at'],
 grader_calibrations:['id','model','prompt_hash','set_hash','n','agreement','evidence_not_verbatim','injection_shifted','mean_ms','input_tokens','output_tokens','created_at'],
 grader_calibration_details:['calibration_id','fixture_id','item_id','expected_result','model_result','fixture_answer','rubric_scores','error_code'],
 roadmap_steps:['id','learner_id','subject_id','ord','title','objective','situation','skill_ids','requires','band','level_label','kind','status','passed_via','origin','origin_job_id','opened_at','passed_at','retired_reason','created_at','updated_at','revision','listening'],
 notebook_learn_epochs:['subject_id','epoch','generation'],
 notebook_learn_profiles:['subject_id','opt_in','weekly','epoch','consent_token'],
 notebook_learn_guidance:['subject_id','subject_revision','token','consent_token','step_id','step_revision','assessment','practice','week','reviewed_at'],
 notebook_learn_activations:['sequence','deployment_id','activation_id','previous_id','app_commit','learner_id','subject_id','epoch'],
 skills:['id','subject_id','learner_id','key','name','description','path_order','prerequisites','status','origin','created_at','updated_at'],
 learning_lessons:['id','user_id','track','payload','assigned_date','completed_at','response','updated','automation_reviewed_at','subject_id','package_version','template','kind','slot','reason','reason_refs','est_minutes','draft','draft_revision','support','snoozed_until','origin_job_id','roadmap_step_id','step_role','listen_log','language_skill'],
 learning_slots:['user_id','track','lesson_id','revision'],
 attachments:['id','learner_id','attempt_id','r2_key','mime','bytes','width','height','sha256','created_at','expires_at','deleted_at'],
 audio_assets:['hash','lang','rate','voices','duration_ms','bytes','r2_key','created_job_id','created_at'],
 audio_asset_digests:['hash','byte_sha256'],
 listening_original_voices:['hash','object_key','object_version','byte_sha256','bytes','voice_role','scope'],
 scoped_audio_versions:['hash','lesson_id','object_key','object_version','byte_sha256','bytes','voice_role','origin_job_id'],
 scoped_audio_write_claims:['hash','lesson_id','origin_job_id','object_key','claimed_at'],
 scoped_long_audio_custody:['hash','lesson_id','original_key','original_version','archive_key','claimed_at','archive_version','confirmed_at','original_delete_dispatched_at','archive_delete_dispatched_at','original_absent_at','archive_absent_at'],
 scoped_audio_retirements:['hash','lesson_id','object_key','object_version','byte_sha256','bytes','evidence_hash','policy','last_accepted_at','prepared_at','dispatched_at','removed_at'],
 lesson_items:['lesson_id','item_id','learner_id','subject_id','stage','activity','input_kind','skill_ids','difficulty','auto_gradable','prompt_hash','origin','payload','flag','created_at','stimulus','audio_hash_f','audio_hash_m'],
 lesson_engine_seals:['lesson_id','goal_metadata_hash'],
 lesson_error_revisits:['learner_id','subject_id','learning_day','pattern_id','skill_id','job_id','lesson_id','item_id','prompt_hash','evidence_hash'],
 tutor_turns:['id','lesson_id','item_id','learner_id','question','answer','status','leak_blocked','first_token_ms','created_at','answered_at','input_tokens','output_tokens','cached_tokens','attempt_token','lease_expires_at','openai_calls','off_topic','after_attempt_id','help_delivered','evidence','confirmed_at'],
 learner_requests:['id','learner_id','subject_id','kind','text','urgency','created_by','status','active_until','result_lesson_id','response_note','job_id','created_at','processed_at','metadata'],
 submissions:['id','learner_id','lesson_id','stage','client_submission_id','request_hash','status','ai_job_id','created_at','graded_at','skill_recovery_seeded','engine_revision'],
 attempts:['id','submission_id','learner_id','lesson_id','item_id','subject_id','skill_ids','activity','attempt_no','retry_of','answer','attachment_ids','support','context','status','current_grade_id','day','created_at','stimulus','tutor_evidence','listening_plays'],
 grades:['id','attempt_id','grader','job_id','result','score','rubric_scores','feedback','correction','errors','superseded_by','created_at','engine_revision','listening_revision'],
 disputes:['id','attempt_id','grade_id','learner_id','raised_by','reason','message','recheck_requested','status','resolution_grade_id','resolved_by','resolution_note','created_at','resolved_at'],
 lesson_reflections:['submission_id','learner_id','lesson_id','subject_id','difficulty','usefulness','minutes','note','revision','created_at','updated_at'],
 skill_states:['skill_id','learner_id','subject_id','mastery','mastery_ceiling','mastery_source','mastery_reason','dim_knowledge','dim_recognition','dim_application','dim_retention','exposure','recent_exposure','stuck_on','attempts_total','last_attempt_at','last_independent_at','review_interval_days','next_review_day','review_kind','review_step_day','maintained','review_source','evidence_hash','recompute_token','updated_at','revision','listening'],
 error_patterns:['id','learner_id','subject_id','skill_id','label','label_norm','category','confidence','status','occurrences','days_seen','example_attempt_ids','intervention','first_seen_at','last_seen_at','resolved_at'],
 ai_jobs:['id','kind','purpose','trigger','learner_id','subject_id','ref_id','learning_day','priority','status','dedupe_key','lease_client_id','lease_token_sha256','lease_expires_at','lease_count','context_hash','context_snapshot','result_hash','outcome','usage','validation_failures','error','runner','created_at','updated_at','finished_at','expires_at','apply_token','cost_usd','needs_vision','adaptive','openai_calls','speech_calls','language_plan','journey_version','assignment_protocol','assignment_call_serial'],
 goal_assignments:['lesson_id','learner_id','subject_id','job_id','metadata','metadata_hash'],
 notebook_reference_exercise_provenance:['lesson_id','item_id','learner_id','subject_id','edition_id','note_id','prompt_hash'],
 daily_manual_requests:['learner_id','request_id','job_id'],
 language_assignments:['id','learner_id','subject_id','learning_day','slot','skill','job_id','reader_lesson_id','scenario','est_minutes','created_at','completed_at'],
 language_journeys:['id','learner_id','subject_id','learning_day','job_id','title','situation','goal','locale','created_at'],
 language_journey_steps:['journey_id','ordinal','assignment_id','label','optional','deferred_at','revision'],
 speaking_history:['id','learner_id','subject_id','assignment_id','locale','title','level','feedback','finished_at','completed_assignment'],
 assessment_work:['seq','submission_id','learner_id','lesson_id','subject_id','needs_vision','legacy_adopted','phase','due_at','handoff_deadline','failures','token','lease_until','job_id','job_expires_at','slot','sends','reason'],
 submission_skill_scan:['id','window_start','window_end','cursor_at','cursor_id','finished'],
 submission_skill_work:['submission_id','skill_id','learner_id','lesson_id','due_at','generation'],
 assessment_rollback_fence:['id'],
 assessment_admission:['id','next_probe','holder','full_day','full_cap','total','learner_used'],
 prepared_daily_plans:['job_id','result','result_hash','created_at'],
 alert_events:['id','learning_day','code','message','created_at','email_state','sent_at'],
 attempt_diagnoses:['id','attempt_id','job_id','learner_id','errors','created_at'],
 ai_apply_guards:['token','valid'],
 learning_runs:['day','payload','updated'],
 runs:['id','day','status','started_at','finished_at','summary','error','origin','request_hash'],
 legacy_run_items:['run_id','user_id','track','outcome','reason','previous_lesson_id','lesson_id','sources'],
 automation_runs:['id','client_id','contract_version','trigger','runner_name','runner_version','runner_model','idempotency_key','request_hash','status','created_at','expires_at','context_hash','context_json','result_hash','result_json','finished_at','error'],
 run_targets:['run_id','target_id','user_id','track','current_lesson_id','eligible','eligibility','context_json'],
 run_items:['run_id','target_id','action','outcome','reason','lesson_id','payload'],
 run_events:['id','run_id','occurred_at','type','detail'],
 backup_events:['id','created_at','created_by'],
 perf_daily:['day','screen','country','device','n','p50','p75','p95'],
 perf_counts:['day','screen','country','device','ms','n'],
 study_time:['user_id','day','track','seconds','updated'],
 study_batches:['user_id','batch_id'],
 knowledge_versions:['seq','id','status','parent_seq','created_by','reason','check_report','created_at','activated_at'],
 knowledge_sources:['id','url','title','publisher','issuer','source_type','published_at','version_label','retrieved_at','read_scope','jurisdiction','applies_in_germany','language','evidence_note','added_seq','removed_seq','superseded_by','created_by'],
 knowledge_notes:['id','source_id','heading','body','quote','added_seq','removed_seq'],
 knowledge_links:['note_id','subject_id','skill_key','added_seq','removed_seq','topic_key'],
 knowledge_terms:['note_id','term','weight'],
 knowledge_gaps:['id','subject_id','question','why_missing','origin','job_id','priority','status','dedupe_hash','seen_count','resolved_seq','resolution_note','created_at','resolved_at','topic_key','step_id'],
 knowledge_probes:['id','subject_id','query','expect_source_id','gap_id','top_k','created_by','added_seq','removed_seq','topic_key'],
 knowledge_changes:['id','version_seq','action','target_id','reason','client_id','client_change_id','request_hash','created_at'],
 // The edition each reviewed reference family serves, so a restored database selects (and revalidates queued jobs against) the same edition.
 public_reference_editions:['family','edition_id','revision','topic_key','source_url','retrieved_at','version_label','previous_edition_id','adopted_week','adopted_at'],
 knowledge_weekly_runs:['week','scheduled_at','status','attempts','lease','created_at','started_at','receipt','error','finished_at'],
 notebook_public_source_pools:['subject_id','learner_id','topic_key','editions','updated_at'],
 notebook_public_source_rotations:['subject_id','learner_id','week','topic_key','previous_edition','next_edition','active_count','completed_count','receipt_token','occurred_at'],
 public_rotation_lookup_runs:['adapter_id','week','request_token','claimed_at','finished_at','status','metadata'],
 // Owner stops for reviewed public references. Restored only by reviewedSourceRestoreSql, which never loosens them.
 reviewed_public_source_grants:['learner_id','approved','acted_by','acted_at'],
 reviewed_public_source_control:['id','paused','acted_by','acted_at'],
};
// These rows carry live approval and recovery state. They are never replayed.
export const nonRestorableProfileTables = ['notebook_learn_epochs', 'notebook_learn_profiles', 'notebook_learn_guidance', 'notebook_learn_activations'];
const reviewedSourceTables=['reviewed_public_source_grants','reviewed_public_source_control'];

/** Tables and columns added after format 3 shipped; older snapshots restore with these defaults. */
const optionalTables=[...nonRestorableProfileTables,'lesson_engine_seals','lesson_error_revisits',...reviewedSourceTables,'public_reference_editions','knowledge_weekly_runs','notebook_public_source_pools','notebook_public_source_rotations','public_rotation_lookup_runs','goal_assignments','notebook_reference_exercise_provenance','language_journeys','language_journey_steps','speaking_history','daily_manual_requests','language_assignments','submission_skill_scan','assessment_rollback_fence','submission_skill_work','assessment_work','assessment_admission','daily_cron_runs','grader_calibration_details','calibration_schedules','calibration_jobs','grader_calibrations','ai_subject_controls','ai_control_log','ai_control_initialization','ai_speech_calls','tutor_turns','audio_assets','audio_asset_digests','listening_original_voices','scoped_audio_versions','scoped_audio_write_claims','scoped_long_audio_custody','scoped_audio_retirements','perf_daily','perf_counts','roadmap_steps','knowledge_versions','knowledge_sources','knowledge_notes','knowledge_links','knowledge_terms','knowledge_gaps','knowledge_probes','knowledge_changes','lesson_reflections','attempt_diagnoses','ai_apply_guards','prepared_daily_plans','ai_jobs','alert_events','skill_states','error_patterns','submissions','attempts','grades','disputes','study_time','study_batches','learner_settings','guardians','subjects','skills','learner_requests','lesson_items','attachments'];
const columnDefaults={
 submissions:{skill_recovery_seeded:0,engine_revision:1},
 grades:{engine_revision:1,listening_revision:null},
 assessment_work:{legacy_adopted:0},
 tutor_turns:{openai_calls:0,off_topic:0,input_tokens:null,output_tokens:null,cached_tokens:null,attempt_token:null,lease_expires_at:null,after_attempt_id:null,help_delivered:0,evidence:null,confirmed_at:null},
 roadmap_steps:{listening:0},
 lesson_items:{stimulus:'text',audio_hash_f:null,audio_hash_m:null},
 attempts:{listening_plays:null,stimulus:'text',tutor_evidence:'none'},
 knowledge_links:{topic_key:null}, knowledge_gaps:{topic_key:null,step_id:null}, knowledge_probes:{topic_key:null},
 learner_requests:{metadata:null},

 learner_settings:{role:'adult',display_name:null,explain_language:'vi',preferences:'{}',ai_budget:null,personal_prompt:'',avatar:'',tutor_enabled:1,tutor_self:null,tutor_call:null},
 // Lessons from format 1–3 are legacy lessons; their notebook is filled in by a trigger on insert.
 skill_states:{listening:null,review_source:'rules'},
 submission_skill_work:{generation:'legacy'},
 subjects:{profile_text:null,profile_private_layout:0,profile_auto_assessment:null,profile_review_week:null,framework:null,topic_key:null,roadmap_replan:0,knowledge_freshness_days:null,system_kind:null,roadmap:'[]',instructions:'',opening_brief:null,opening_title:null,setup_protocol:1,opening_protocol:0,learning_purpose:null,target_language:null},
  ai_jobs:{needs_vision:0,adaptive:0,openai_calls:0,speech_calls:0,language_plan:0,journey_version:0,assignment_protocol:0,assignment_call_serial:0},
 learning_lessons:{language_skill:null,listen_log:'{}',step_role:null,roadmap_step_id:null,subject_id:null,package_version:'1',template:null,kind:'legacy',slot:'primary',reason:'',reason_refs:'[]',est_minutes:null,draft:'{}',draft_revision:0,support:'{}',snoozed_until:null,origin_job_id:null},
};

export function restoreTargetTable(snapshot,table){
 if(snapshot.format<3&&table==='run_items')return 'legacy_run_items';
 return table;
}

export function snapshotRowsForTarget(snapshot,targetTable){
 if(targetTable==='legacy_run_items')return snapshot.tables.legacy_run_items??(snapshot.format<3?snapshot.tables.run_items:undefined);
 if(snapshot.format<3&&['automation_runs','run_targets','run_items','run_events'].includes(targetTable))return [];
 if(nonRestorableProfileTables.includes(targetTable) && Array.isArray(snapshot.tables[targetTable]))return [];
 if(optionalTables.includes(targetTable)&&snapshot.tables[targetTable]===undefined)return [];
 return snapshot.tables[targetTable];
}

export function columnsForSnapshotTable(snapshot,sourceTable){
 return backupColumns[restoreTargetTable(snapshot,sourceTable)];
}

export function snapshotCell(table,row,key,legacyOwnerId){
   if(table==='subjects' && (key==='source_scope' || key==='source_scope_review_pending')){
     // A pre-scope export cannot authorize broader sources. Keep ordinary
     // notebooks restricted until a user with settings access selects a scope.
     const complete=Object.hasOwn(row,'source_scope') && Object.hasOwn(row,'source_scope_review_pending');
     if(!complete){
       if(key==='source_scope')return row.source_scope ?? (row.system_kind==='explore' ? null : 'notebook');
       return row.source_scope_review_pending ?? Number(row.source_scope==null && row.system_kind!=='explore');
     }
   }
   if(table==='subjects' && key==='goal' && typeof row.profile_text==='string')
     return profileLearningGuidance(row.profile_text,row.profile_private_layout===1);
   if(table==='subjects' && key==='profile_edited' && !Object.hasOwn(row,key))return Number(row.status==='setup'||row.status==='paused');
   if(Object.hasOwn(row,key))return row[key];
   if(key==='user_id'&&['learning_lessons','learning_slots'].includes(table)&&typeof legacyOwnerId==='string'&&legacyOwnerId.length)return legacyOwnerId;
   if(key==='automation_reviewed_at'&&table==='learning_lessons')return null;
   if(Object.hasOwn(columnDefaults[table]??{},key))return columnDefaults[table][key];
   return undefined;
}

/** Reviewed public references are on by default, so a restore must not drop an
 * owner stop. Profile stops and the global pause carry over to any target and
 * never loosen what the target already has. A legacy approval (approved=1) is
 * restored only into the install that exported it, never over a stop. A stop
 * needs its profile row (accounts are restored separately); if any stop cannot
 * be placed, or a format-4 snapshot predates these tables, everything is
 * paused until the owner resumes. Format 1–3 exports predate the lane. */
function reviewedSourceRestoreSql(snapshot,literal,targetDeploymentId){
 if(snapshot.format<4)return [];
 const grants=snapshot.tables.reviewed_public_source_grants??[], control=snapshot.tables.reviewed_public_source_control;
 if(!Array.isArray(grants)||(control!==undefined&&(!Array.isArray(control)||control.length>1)))throw Error('Invalid table: reviewed public sources');
 if(grants.some(row=>row.approved!==0&&row.approved!==1)||control?.some(row=>row.id!==1||(row.paused!==0&&row.paused!==1)))
   throw Error('Invalid cell in export');
 const sameInstall=typeof targetDeploymentId==='string'&&targetDeploymentId!==''&&snapshot.deploymentId===targetDeploymentId;
 const pause=`ON CONFLICT(id) DO UPDATE SET paused=1,acted_by=excluded.acted_by,acted_at=excluded.acted_at WHERE paused=0;`;
 const restorePause=`SELECT 1,1,'system:restore',strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
 const sql=control===undefined
   ? [`INSERT INTO reviewed_public_source_control(id,paused,acted_by,acted_at) ${restorePause} WHERE 1 ${pause}`]
   : control.map(row=>`INSERT INTO reviewed_public_source_control(id,paused,acted_by,acted_at) SELECT 1,${literal(row.paused)},${literal(row.acted_by)},${literal(row.acted_at)} WHERE 1 ${pause.replace('WHERE paused=0','WHERE excluded.paused=1 AND paused=0')}`);
 const stops=grants.filter(row=>row.approved===0);
 for(const row of grants){
   if(row.approved===1&&!sameInstall)continue;
   const conflict=row.approved===0 ? 'DO UPDATE SET approved=0,acted_by=excluded.acted_by,acted_at=excluded.acted_at WHERE approved=1' : 'DO NOTHING';
   sql.push(`INSERT INTO reviewed_public_source_grants(learner_id,approved,acted_by,acted_at) SELECT ${[row.learner_id,row.approved,row.acted_by,row.acted_at].map(literal).join(',')} WHERE EXISTS(SELECT 1 FROM user WHERE id=${literal(row.learner_id)}) ON CONFLICT(learner_id) ${conflict};`);
 }
 if(stops.length)sql.push(`INSERT INTO reviewed_public_source_control(id,paused,acted_by,acted_at) ${restorePause} WHERE (SELECT count(*) FROM reviewed_public_source_grants WHERE approved=0 AND learner_id IN (${stops.map(row=>literal(row.learner_id)).join(',')}))<${new Set(stops.map(row=>row.learner_id)).size} ${pause}`);
 return sql;
}

function validSnapshotAudio(assets,hash,spec,lessonId) {
 const asset=assets.get(hash);
 return AUDIO_HASH.test(hash)&&asset?.lang===spec.lang&&asset.rate===spec.rate&&
   (lessonId?asset.r2_key==='audio/'+lessonId+'/'+hash+'.wav':asset.r2_key?.match(new RegExp('^audio/'+hash+'\\.(?:wav|aac|m4a)$')))&&
   Number.isInteger(asset.bytes)&&asset.bytes>0&&Number.isInteger(asset.duration_ms)&&asset.duration_ms>0;
}

/** Apply only externally verified receipt overlays to the exact protected image.
 * Shared with the offline restore drill so verification expects the same
 * deliberately changed absence rows, never ignores unrelated differences. */
export function trustedAudioHistorySnapshot(snapshot,{trustedHistorySnapshotSha256,trustedHistoryAbsences=[]}={}){
 const history = snapshot.tables.scoped_audio_retirements??[];
 if((history.length||trustedHistoryAbsences.length) && (!AUDIO_HASH.test(trustedHistorySnapshotSha256) ||
     trustedHistorySnapshotSha256!==createHash('sha256').update(canonical(snapshot)).digest('hex')))
   throw Error('Audio history-only restore requires the exact protected operator snapshot digest');
 if(trustedHistoryAbsences.length){
   // Trusted operator-owned journal only; never use caller/UI snapshot data
   // as absence authority. Overlay exact confirmed absences onto a checkpoint
   // from before physical deletion, after its original digest is verified.
   const byHash=new Map(history.map(row=>[row.hash,row]));
   const overlays=new Map(),longOverlays=new Map();
   for(const receipt of trustedHistoryAbsences){
     const row=byHash.get(receipt.hash), observed=new Date(receipt.observedAt);
     if(!row||overlays.has(receipt.hash)||receipt.snapshotSha256!==trustedHistorySnapshotSha256||
        receipt.lessonId!==row.lesson_id||receipt.objectKey!==row.object_key||
        receipt.objectVersion!==row.object_version||receipt.evidenceHash!==row.evidence_hash||
        !row.dispatched_at||receipt.dispatchedAt!==row.dispatched_at||!Number.isFinite(+observed)||
        observed.toISOString()!==receipt.observedAt||receipt.observedAt<row.dispatched_at||
        (row.removed_at&&row.removed_at!==receipt.observedAt))throw Error('Audio history absence receipt does not match the checkpoint');
     const long=(snapshot.tables.listening_original_voices??[]).some(v=>v.hash===row.hash);
     if(long){
       const w=(snapshot.tables.scoped_long_audio_custody??[]).find(w=>w.hash===row.hash), proof=receipt.longCustody;
       const times=proof&&[proof.originalDispatchedAt,proof.archiveDispatchedAt,proof.originalAbsentAt,proof.archiveAbsentAt];
       if(!w||!proof||w.lesson_id!==row.lesson_id||w.original_key!==row.object_key||w.original_version!==row.object_version||
         w.archive_key!==proof.archiveKey||w.archive_version!==proof.archiveVersion||!times||
         times.some(value=>typeof value!=='string'||!Number.isFinite(Date.parse(value))||new Date(value).toISOString()!==value||value<row.dispatched_at||value>receipt.observedAt)||
         proof.originalAbsentAt<proof.originalDispatchedAt||proof.archiveAbsentAt<proof.archiveDispatchedAt||
         (w.original_delete_dispatched_at&&w.original_delete_dispatched_at!==proof.originalDispatchedAt)||
         (w.archive_delete_dispatched_at&&w.archive_delete_dispatched_at!==proof.archiveDispatchedAt)||
         (w.original_absent_at&&w.original_absent_at!==proof.originalAbsentAt)||(w.archive_absent_at&&w.archive_absent_at!==proof.archiveAbsentAt))
         throw Error('Long audio history absence does not match both protected generations');
       longOverlays.set(row.hash,{...w,original_delete_dispatched_at:proof.originalDispatchedAt,
         archive_delete_dispatched_at:proof.archiveDispatchedAt,original_absent_at:proof.originalAbsentAt,archive_absent_at:proof.archiveAbsentAt});
     }else if(receipt.longCustody)throw Error('Unexpected Long audio absence receipt');
     overlays.set(receipt.hash,{...row,removed_at:receipt.observedAt});
   }
   snapshot={...snapshot,tables:{...snapshot.tables,scoped_audio_retirements:history.map(row=>overlays.get(row.hash)??row),
     ...(longOverlays.size?{scoped_long_audio_custody:(snapshot.tables.scoped_long_audio_custody??[]).map(row=>longOverlays.get(row.hash)??row)}:{})}};
 }
 return snapshot;
}

export function buildRestoreSql(snapshot,{legacyOwnerId,targetDeploymentId,legacyTargetWithoutSourceScope=false,goalAudioManifest,readGoalAudio,readListeningAudio,trustedAudioDigests,listeningCustody,trustedHistorySnapshotSha256,trustedHistoryAbsences=[]}={}){
 if(snapshot.listeningCustodyStatus==='incomplete')throw Error('Incomplete Listening custody cannot be restored');
 const sourceSnapshot=snapshot;
 if(snapshot.downloadScope==='redacted-ui-download'){
   if(listeningCustody)verifyListeningExportCustody(snapshot,listeningCustody);
   throw Error('Redacted admin download is not a full restore; use the protected operator recovery object');
 }
 if(![1,2,3,4].includes(snapshot.format)||!snapshot.tables)throw Error('Unsupported export');
 const history = snapshot.tables.scoped_audio_retirements??[];
 snapshot=trustedAudioHistorySnapshot(snapshot,{trustedHistorySnapshotSha256,trustedHistoryAbsences});
 const originals=snapshot.tables.listening_original_voices?.length?originalListeningVoices(snapshot,extendedListeningPairs(snapshot)):[];
 const custody=listeningCustody&&verifyListeningExportCustody(sourceSnapshot,listeningCustody,snapshot);
 if(originals.some(voice=>!historyOnlyLongVoice(snapshot,voice.hash))&&!custody)
   throw Error('Extended Listening restore requires a trusted snapshot digest');
 const savedLessons=snapshot.tables.learning_lessons??[];
 if(savedLessons.some(row=>!['1','2','3'].includes(snapshotCell('learning_lessons',row,'package_version',legacyOwnerId))))
   throw Error('Export has a noncanonical lesson package version');
 const literal=value=>{
   if(value===null)return 'NULL';
   if(typeof value==='number'&&Number.isFinite(value))return String(value);
   if(typeof value==='string'&&!value.includes('\0'))return "'"+value.replaceAll("'","''")+"'";
   throw Error('Invalid cell in export');
 };
 const ids=new Set((snapshot.tables.learning_lessons??[]).map(row=>row.id));
 if((snapshot.tables.learning_slots??[]).some(row=>!ids.has(row.lesson_id)))throw Error('Export has missing lessons');
 const runIds=new Set((snapshot.tables.runs??[]).map(row=>row.id));
 const legacyItems=snapshot.tables.legacy_run_items??(snapshot.format<3?snapshot.tables.run_items??[]:[]);
 if(legacyItems.some(row=>!runIds.has(row.run_id)))throw Error('Export has missing runs');
 const automationRunIds=new Set((snapshot.tables.automation_runs??[]).map(row=>row.id));
 if((snapshot.tables.run_events??[]).some(row=>!automationRunIds.has(row.run_id)))throw Error('Export has missing automation runs');
 const openings=(snapshot.tables.subjects??[]).filter(row=>row.setup_protocol===2&&row.status==='active');
 if(openings.length){
   const jobs=new Map((snapshot.tables.ai_jobs??[]).map(row=>[row.id,row]));
   const diagnostics=new Set((snapshot.tables.learning_lessons??[]).flatMap(lesson=>{
     const job=jobs.get(lesson.origin_job_id);
     return lesson.slot==='primary'&&lesson.kind==='diagnostic'&&job?.kind==='plan'&&job.purpose==='initial'&&
       job.status==='succeeded'&&job.subject_id===lesson.subject_id&&job.learner_id===lesson.user_id
         ? [JSON.stringify([lesson.subject_id,lesson.user_id])] : [];
   }));
   if(openings.some(row=>!row.learning_purpose||!diagnostics.has(JSON.stringify([row.id,row.learner_id]))))
     throw Error('Classified notebook needs its first lesson');
 }
 const revisits=snapshot.tables.lesson_error_revisits??[];
 if(revisits.length || (snapshot.tables.ai_jobs??[]).some(row=>JSON.parse(row.outcome??'{}')?.errorRevisit?.status==='saved')){
   const jobs=new Map((snapshot.tables.ai_jobs??[]).map(row=>[row.id,row]));
   const lessons=new Map((snapshot.tables.learning_lessons??[]).map(row=>[row.id,row]));
   const items=new Map((snapshot.tables.lesson_items??[]).map(row=>[JSON.stringify([row.lesson_id,row.item_id]),row]));
   const patterns=new Map((snapshot.tables.error_patterns??[]).map(row=>[row.id,row]));
   const byJob=new Set(revisits.map(row=>row.job_id));
   for(const job of jobs.values())
     if(JSON.parse(job.outcome??'{}')?.errorRevisit?.status==='saved' && !byJob.has(job.id))
       throw Error('Export has a missing lesson error revisit');
   for(const row of revisits){
     const job=jobs.get(row.job_id);
     const lesson=lessons.get(row.lesson_id);
     const item=items.get(JSON.stringify([row.lesson_id,row.item_id]));
     const pattern=patterns.get(row.pattern_id);
     const receipt=JSON.parse(job?.outcome??'{}').errorRevisit;
     const target=JSON.parse(job?.context_snapshot??'{}').errorRevisitTarget;
     const savedPrompt=JSON.parse(item?.payload??'{}').prompt;
     const lessonPrompt=JSON.parse(lesson?.payload??'{}').items?.find(i=>i.id===row.item_id)?.prompt;
     if(job?.status!=='succeeded'||job.purpose!=='daily'||job.trigger!=='scheduled'||
       job.learner_id!==row.learner_id||job.subject_id!==row.subject_id||job.learning_day!==row.learning_day||
       lesson?.origin_job_id!==row.job_id||lesson.user_id!==row.learner_id||lesson.subject_id!==row.subject_id||
       lesson.assigned_date!==row.learning_day||lesson.slot!=='primary'||
       item?.learner_id!==row.learner_id||item.subject_id!==row.subject_id||item.stage!=='independent'||
       item.stimulus!=='text'||item.prompt_hash!==row.prompt_hash||!JSON.parse(item.skill_ids).includes(row.skill_id)||
       typeof savedPrompt!=='string'||savedPrompt!==lessonPrompt||
       createHash('sha256').update(savedPrompt.normalize('NFC').toLowerCase().replace(/\s+/g,' ').trim()).digest('hex')!==row.prompt_hash||
       target?.subjectId!==row.subject_id||target.patternId!==row.pattern_id||target.skillId!==row.skill_id||target.evidenceHash!==row.evidence_hash||
       pattern?.learner_id!==row.learner_id||pattern.subject_id!==row.subject_id||pattern.skill_id!==row.skill_id||
       receipt?.status!=='saved'||receipt.lessonId!==row.lesson_id||receipt.itemId!==row.item_id||receipt.patternId!==row.pattern_id)
       throw Error('Export has an invalid lesson error revisit');
   }
 }
 const journeys=snapshot.tables.language_journeys??[];
 const journeySteps=snapshot.tables.language_journey_steps??[];
 if(journeys.length||journeySteps.length){
   const parents=new Map(journeys.map(row=>[row.id,row]));
   const jobs=new Map((snapshot.tables.ai_jobs??[]).map(row=>[row.id,row]));
   const assignments=new Map((snapshot.tables.language_assignments??[]).map(row=>[row.id,row]));
   const assignmentCounts=new Map();
   for(const assignment of assignments.values())
     assignmentCounts.set(assignment.job_id,(assignmentCounts.get(assignment.job_id)??0)+1);
   const byJourney=new Map();
   const linked=new Set();
   for(const step of journeySteps){
     const parent=parents.get(step.journey_id);
     const assignment=assignments.get(step.assignment_id);
     if(!parent||!assignment||linked.has(step.assignment_id)||assignment.job_id!==parent.job_id||
       assignment.learner_id!==parent.learner_id||assignment.subject_id!==parent.subject_id||
       assignment.learning_day!==parent.learning_day||step.optional!==Number(assignment.skill==='speak'))
       throw Error('Export has an invalid language journey step');
     linked.add(step.assignment_id);
     const rows=byJourney.get(parent.id)??[];
     rows.push(step);
     byJourney.set(parent.id,rows);
   }
   for(const parent of journeys){
     const job=jobs.get(parent.job_id);
     const steps=(byJourney.get(parent.id)??[]).sort((a,b)=>a.ordinal-b.ordinal);
     if(job?.journey_version!==1||job.learner_id!==parent.learner_id||job.subject_id!==parent.subject_id||
       job.learning_day!==parent.learning_day||steps.length!==assignmentCounts.get(job.id)||steps.length<1||steps.length>3||steps[0].optional!==0||
       steps.some((step,index)=>step.ordinal!==index))
       throw Error('Export has an invalid language journey');
   }
 }
 const subjects=(snapshot.tables.subjects??[]);
 const goalJobs=(snapshot.tables.ai_jobs??[]).filter(job=>job.assignment_protocol===1);
 const goalAssignments=snapshot.tables.goal_assignments??[];
 const seals=snapshot.tables.lesson_engine_seals??[];
 const managed=(snapshot.tables.learning_lessons??[]).filter(lesson=>
   lesson.package_version==='3' && JSON.parse(lesson.payload).engineRevision===2);
 if(seals.length||managed.length){
   const hashes=new Map(seals.map(seal=>[seal.lesson_id,seal.goal_metadata_hash]));
   const assignments=new Map(goalAssignments.map(row=>[row.lesson_id,row.metadata_hash]));
   const goalJobIds=new Set(goalJobs.map(job=>job.id));
   if(hashes.size!==seals.length||managed.length!==seals.length||
     managed.some(lesson=>{
       const goal=goalJobIds.has(lesson.origin_job_id);
       return goal ? !assignments.has(lesson.id)||hashes.get(lesson.id)!==assignments.get(lesson.id)
         : assignments.has(lesson.id)||hashes.get(lesson.id)!=='';
     }))
     throw Error('Export has an invalid lesson engine seal');
 }
 const listeningLessons=managed.filter(lesson=>JSON.parse(lesson.payload).listeningRevision===1);
 verifyListeningAudio(snapshot.tables,savedLessons,{goalAudioManifest,readGoalAudio,readListeningAudio,
   trustedAudioDigests:{...trustedAudioDigests,...custody?.trustedAudioDigests},trustedSnapshot:!!custody,
   trustedRetiredHistory:history.length>0});
 if(goalJobs.length||goalAssignments.length||subjects.some(subject=>subject.opening_protocol===1)) {
   const jobs=new Map(goalJobs.map(job=>[job.id,job]));
   const lessons=new Map((snapshot.tables.learning_lessons??[]).map(lesson=>[lesson.id,lesson]));
   const subjectOwners=new Map(subjects.map(subject=>[subject.id,subject.learner_id]));
   const requests=new Map((snapshot.tables.learner_requests??[]).map(request=>[request.id,request]));
   const assets=new Map((snapshot.tables.audio_assets??[]).map(asset=>[asset.hash,asset]));
   const byLesson=new Map(goalAssignments.map(row=>[row.lesson_id,row]));
   const byJob=new Map(goalAssignments.map(row=>[row.job_id,row]));
   const items=new Map();
   for(const item of snapshot.tables.lesson_items??[]) {
     if(!byLesson.has(item.lesson_id)||item.origin!=='plan') continue;
     const rows=items.get(item.lesson_id)??[];
     rows.push(item);
     items.set(item.lesson_id,rows);
   }
   if(byLesson.size!==goalAssignments.length||byJob.size!==goalAssignments.length)
     throw Error('Export has duplicate goal assignments');
   for(const row of goalAssignments) {
     const lesson=lessons.get(row.lesson_id), job=jobs.get(row.job_id);
     const meta=goalAssignmentMetadata.parse(JSON.parse(row.metadata));
     const mappings=meta.steps.flatMap(step=>step.items);
     const planItems=items.get(row.lesson_id)??[];
     const outcome=JSON.parse(job?.outcome??'{}');
     const receipt=outcome.goalAssignment;
     const audio=planItems.filter(item=>item.stimulus==='audio').map(item=>[item.item_id,item.audio_hash_f,item.audio_hash_m]);
     const exactAudio=planItems.every(item=>{
       const spec=JSON.parse(item.payload).audio;
       if(item.stimulus!=='audio') return !spec&&!item.audio_hash_f&&!item.audio_hash_m;
       if(!spec||spec.hashF!==item.audio_hash_f||spec.hashM!==item.audio_hash_m) return false;
       const fresh=JSON.parse(job?.context_snapshot??'null')?.goalFreshAudio===1;
       return [spec.hashF,spec.hashM].every(hash=>validSnapshotAudio(assets,hash,spec,fresh?lesson?.id:undefined));
     });
     const deliveryIds=job?.purpose==='request' ? outcome.extraLessonIds :
       outcome.subjects?.find(target=>target.subjectId===row.subject_id&&target.status==='applied')?.lessonIds;
     if(!job||job.status!=='succeeded'||job.learner_id!==row.learner_id||job.subject_id!==row.subject_id||
       !lesson||lesson.origin_job_id!==job.id||lesson.user_id!==row.learner_id||lesson.subject_id!==row.subject_id||
       subjectOwners.get(row.subject_id)!==row.learner_id||lesson.assigned_date!==job.learning_day||
       lesson.slot!==(job.purpose==='request'?'extra':'primary')||lesson.package_version!=='3'||lesson.language_skill||
       row.metadata_hash!==createHash('sha256').update(row.metadata).digest('hex')||
       receipt?.protocol!==1||receipt.delivery?.lessonId!==lesson.id||receipt.delivery?.metadataHash!==row.metadata_hash||
       JSON.stringify(deliveryIds)!==JSON.stringify([lesson.id])||
       JSON.stringify(receipt.delivery?.itemIds)!==JSON.stringify(mappings.map(item=>item.id))||
       JSON.stringify(receipt.delivery?.audioRefs)!==JSON.stringify(audio)||
       !exactAudio||
       !planItems.length||mappings.length!==planItems.length||
       new Set(mappings.map(item=>item.id)).size!==mappings.length||mappings.some((item,index)=>
         item.id!==planItems[index].item_id||planItems[index].learner_id!==row.learner_id||planItems[index].subject_id!==row.subject_id||
         (item.modality==='listen')!==(planItems[index].stimulus==='audio')||
         !JSON.parse(planItems[index].skill_ids).includes(item.skill)))
       throw Error('Export has an invalid goal assignment');
   }
   for(const pending of snapshot.tables.prepared_daily_plans??[]) {
     const job=jobs.get(pending.job_id);
     if(!job) continue;
     const raw=JSON.parse(pending.result);
     const result=planResult.parse(raw);
     if(job.purpose!=='daily'||job.status!=='leased'||job.result_hash||job.outcome||byJob.has(job.id)||
       result.goalAssignment?.protocol!==1||result.contextHash!==job.context_hash||
       pending.result_hash!==createHash('sha256').update(canonical(raw)).digest('hex'))
       throw Error('Export has an invalid prepared goal assignment');
   }
   const missingDelivery=goalJobs.some(job=>{
     if(job.status!=='succeeded'||byJob.has(job.id)) return false;
     const outcome=JSON.parse(job.outcome??'{}');
     const request=requests.get(job.ref_id);
     return !(job.purpose==='request'&&request?.job_id===job.id&&request.learner_id===job.learner_id&&
       request.status==='declined'&&!request.result_lesson_id&&outcome.goalAssignment?.protocol===1&&
       outcome.goalAssignment.delivery===null&&outcome.extraLessonIds?.length===0);
   });
   if(missingDelivery||[...lessons.values()].some(lesson=>jobs.has(lesson.origin_job_id)&&!byLesson.has(lesson.id))||
     subjects.some(subject=>subject.opening_protocol===1&&subject.status==='active'&&
       !goalAssignments.some(row=>row.subject_id===subject.id&&row.learner_id===subject.learner_id&&jobs.get(row.job_id)?.purpose==='initial')))
     throw Error('Export has missing goal assignment artifacts');
 }
 // This marker is written first at execution time in both old and new
 // targets. Even a partially applied import cannot reopen a day's Goal
 // speech budget that was not carried with the protected recovery export.
 // Workerd callers consume restore statements one physical line at a time.
 const sql=[`INSERT OR IGNORE INTO backup_events(id,created_at,created_by) VALUES('fresh-goal-restore:'||lower(hex(randomblob(16))),strftime('%Y-%m-%dT%H:%M:%fZ','now'),'system:fresh-goal-restore-fence');`],links=[];
 const uncertainFreshGoal=row=>{
   if(!['queued','leased'].includes(row.status)||row.assignment_protocol!==1)return false;
   try{return JSON.parse(row.context_snapshot??'null')?.goalFreshAudio===1;}catch{return false;}
 };
 const heldUnmarkedGoalRetry=row=>row.kind==='plan'&&row.purpose==='daily'&&row.trigger==='scheduled'&&
   row.assignment_protocol===1&&row.status==='queued'&&typeof row.dedupe_key==='string'&&
   row.dedupe_key===`plan:daily:${row.learner_id}:${row.subject_id}:${row.learning_day}:r1`&&
   (snapshot.tables.ai_jobs??[]).some(parent=>parent.kind==='plan'&&parent.purpose==='daily'&&
     parent.trigger==='scheduled'&&parent.lease_client_id==='openai-staging'&&parent.assignment_protocol===1&&
     ['failed','expired'].includes(parent.status)&&parent.openai_calls>0&&parent.dedupe_key===row.dedupe_key.slice(0,-3)&&
     parent.learner_id===row.learner_id&&parent.subject_id===row.subject_id&&parent.learning_day===row.learning_day);
 const tables=Object.keys(backupColumns);
 // Restore evidence and its grade links before the sticky retirement
 // transition. The target must start empty, with the original writer
 // quiesced; this is not permission to clear or bypass live tombstones.
 if(history.length)tables.splice(tables.indexOf('scoped_audio_retirements'),1);
 // Listening seals require the Goal metadata. Its receipt also needs the
 // origin job, and both must exist before the sealed submissions and grades.
 if (listeningLessons.length) {
   for (const table of ['ai_jobs','goal_assignments']) tables.splice(tables.indexOf(table),1);
   tables.splice(tables.indexOf('lesson_engine_seals'),0,'ai_jobs','goal_assignments');
 }
 for(const table of tables){
   const keys=backupColumns[table];
   let rows=snapshotRowsForTarget(snapshot,table);
   if(rows===undefined){
     if(snapshot.format<3&&['backup_events','runs','legacy_run_items'].includes(table))continue;
     throw Error('Missing table: '+table);
   }
   if(!Array.isArray(rows))throw Error('Invalid table: '+table);
   if(reviewedSourceTables.includes(table))continue;
   if(table==='ai_jobs') {
     // Parents must exist before a historical retry can satisfy slot reservation.
     rows=[...rows].sort((a,b)=>Number(heldUnmarkedGoalRetry(a))-Number(heldUnmarkedGoalRetry(b)));
   }
   for(const row of rows){
     // Legacy-only exports are also used by drills targeting the earlier schema.
     const targetKeys=keys.filter(key=>
       !(legacyTargetWithoutSourceScope && table==='subjects' && ['source_scope','source_scope_review_pending','profile_edited'].includes(key)) &&
       !(table==='subjects' && ['profile_text','profile_private_layout','profile_auto_assessment','profile_review_week'].includes(key) &&
         (key==='profile_private_layout' ? !Number(row[key]??0) : row[key]==null)) &&
       (key!=='engine_revision'||row[key]===2) &&
       (!['listening_plays','listening_revision'].includes(key)||row[key]!=null) &&
       (!['opening_protocol','assignment_protocol','assignment_call_serial'].includes(key)||Number(row[key]??0)!==0));
     if(legacyTargetWithoutSourceScope && table==='subjects' &&
        (Object.hasOwn(row,'source_scope') || Object.hasOwn(row,'source_scope_review_pending')))
       throw Error('Target schema cannot preserve notebook source restrictions');
     // A regraded grade points forward to its replacement; link it once every grade exists.
     const restoreFreshHold=table==='ai_jobs'&&uncertainFreshGoal(row);
     const restoreHeld=table==='ai_jobs'&&!restoreFreshHold&&heldUnmarkedGoalRetry(row);
     const values=targetKeys.map(key=>{
       if((restoreHeld||restoreFreshHold)&&key==='status')return 'cancelled';
       if(table==='grades'&&key==='superseded_by')return null;
       const value=snapshotCell(table,row,key,legacyOwnerId);
       return table==='learner_settings'&&key==='preferences' ? withoutLocalFractionConsent(value) : value;
     });
     if(values.some(value=>value===undefined))throw Error('Missing column in '+table);
     sql.push(`INSERT INTO ${table} (${targetKeys.join(',')}) VALUES (${values.map(literal).join(',')});`);
     if(restoreHeld) {
       sql.push(`UPDATE ai_jobs SET status='queued' WHERE id=${literal(row.id)} AND status='cancelled';`);
       const guard=literal('restore:held-goal:'+row.id);
       const match=targetKeys.map((key,index)=>`"${key}" IS ${literal(key==='status'?'queued':values[index])}`).join(' AND ');
       sql.push(`INSERT INTO ai_apply_guards(token,valid) VALUES(${guard},coalesce((SELECT 1 FROM ai_jobs WHERE ${match}),0));`);
       sql.push(`DELETE FROM ai_apply_guards WHERE token=${guard};`);
     }
     if(table==='grades'&&row.superseded_by!=null)links.push(`UPDATE grades SET superseded_by=${literal(row.superseded_by)} WHERE id=${literal(row.id)};`);
   }
 }
 const retirementRows=history.length?(snapshot.tables.scoped_audio_retirements??[]).map(row=>{
   const keys=backupColumns.scoped_audio_retirements;
   return `INSERT INTO scoped_audio_retirements (${keys.join(',')}) VALUES (${keys.map(key=>literal(row[key])).join(',')});`;
 }):[];
 return [...sql,...links,...retirementRows,...reviewedSourceRestoreSql(snapshot,literal,targetDeploymentId)].join('\n')+'\n';
}
