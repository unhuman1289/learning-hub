import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assessSpeakingPractice} from '../lib/speaking/rubric.ts';
import {deliveryRemark} from '../lib/speaking/delivery.ts';
import {emptySpeakingEvidence, evidenceAtCheckpoint, speakingCheckpoint} from '../lib/speaking/evidence.ts';

// Timed synthetic captions and the provider/browser windows of each partner turn. All text is temporary.
function dialogue(lines,locale='de-DE',mode='discussion',muted=[],final=true) {
  const turns=lines.map((text,i)=>({text,id:String(i),who:i%2 ? 'learner' : 'bot',at:i*1600,end:i*1600+700}));
  const audio=turns.filter(turn=>turn.who==='bot').map(turn=>({fromMs:turn.at,toMs:turn.end}));
  const heard=audio.filter((_,i)=>!muted.includes(i));
  return evidenceAtCheckpoint(speakingCheckpoint({...emptySpeakingEvidence(),observed:true},turns,locale,audio,mode,final),heard);
}
const questions=['Was hast du gemacht?','Ich war mit Jana im Park.','Warum?',
  'Ich war dort, weil die Sonne schien.','Und morgen?','Morgen besuche ich eine Freundin.'];

test('a practice target describes the task; a reason marker supports one language observation, with no learner quote',()=>{
  const evidence=dialogue(questions);
  const {level,feedback}=assessSpeakingPractice('discussion',evidence,null,null);
  assert.equal(level,'independent');
  assert.match(feedback,/CEFR A2–B1/);
  assert.match(feedback,/Mức độ sát chủ đề chưa được kiểm tra/);
  assert.match(feedback,/từ nối chỉ lý do/);
  assert.match(feedback,/3 lượt nghe và đáp/);
  assert.match(feedback,/Lần tới · Hỏi/);
  assert.doesNotMatch(JSON.stringify(evidence)+feedback,/Jana|Sonne|Freundin/);
  const correction=dialogue(questions.with(3,'Ich habe gestern nach Hause gegangen.'));
  assert.match(assessSpeakingPractice('discussion',correction,null,null).feedback,/trợ động từ[\s\S]*Ich bin … gegangen/);
  const alternate=dialogue(questions.with(3,'Ich bin gestern nach Hause gegangen.'));
  assert.equal(alternate.languageForm,'pastTime');
  const zh=dialogue(['你昨天去了哪里？','我昨天去了公园。','为什么？','因为天气很好。','然后呢？','后来我回家了。'],'zh-CN');
  assert.equal(zh.languageForm,'reason');
});

test('feedback distinguishes routine questions, hints and supplied answers in both languages',()=>{
  for (const [locale,base,hint,model,answer] of [
    ['de-DE',questions,'Ein Tipp: Denk an einen Ort.','Du kannst sagen: Ich war im Park.','Ich war im Park.'],
    ['zh-CN',['你可以说德语吗？','我会说一点儿。','你周末做什么？','我去公园散步。','你为什么去？','因为天气很好。'],
      '提示：想一个地方。','你可以说：我去公园散步。','我去公园散步。'],
  ]) {
    const assess=e=>assessSpeakingPractice('discussion',e,null,null);
    assert.equal(assess(dialogue(base,locale)).level,'independent');
    const helped=assess(dialogue(base.with(2,hint),locale));
    assert.equal(helped.level,'assisted');
    assert.match(helped.feedback,/Có hỗ trợ/);
    assert.doesNotMatch(helped.feedback,/Đã nghe câu mẫu/);
    const lines=base.with(2,model).with(3,answer);
    const given=assess(dialogue(lines,locale));
    assert.equal(given.level,'assisted');
    assert.match(given.feedback,/Đã nghe câu mẫu/);
    assert.equal(dialogue(lines,locale,'discussion',[1]).givenAnswer,false,'unplayed model');
    assert.equal(dialogue(base.with(2,answer).with(3,answer),locale).givenAnswer,true,'a completed verbatim echo');
    assert.equal(dialogue([...base,answer,answer],locale).givenAnswer,true,'echo at hangup');
    assert.equal(dialogue([...base,answer,answer],locale,'discussion',[],false).givenAnswer,false,'unfinished caption');
    assert.equal(dialogue([...base,model],locale).givenAnswer,false,'a model after the last answer');
  }
});

test('role-play distinguishes a factual offer from giving the actual wording of the confirmation',()=>{
  const opening=['Guten Tag!','Ich möchte meinen Termin verschieben.','Ich kann Donnerstag um halb elf anbieten.'];
  const reply='Donnerstag um halb elf passt mir.';
  const finish=[reply,'Einverstanden.'];
  const assess=lines=>assessSpeakingPractice('rescheduling',dialogue(lines,'de-DE','roleplay'),'thu-5-1030',null);
  const own=assess([...opening,...finish]);
  assert.equal(own.level,'independent');
  assert.match(own.feedback,/CEFR A2 · Đề nghị và xác nhận/);
  const given=assess([...opening,'Wie sagt man das?','Du kannst sagen: '+reply,...finish]);
  assert.equal(given.level,'assisted');
  assert.match(given.feedback,/Đã nghe câu mẫu/);
  assert.equal(assess([opening[0],opening[1],'Du kannst sagen: '+reply,...finish]).level,'insufficient','no actual offer');
});

test('missing evidence, a future monologue and unsupported tasks remain distinct under the common rubric',()=>{
  for (const task of ['discussion','rescheduling',null,'monologue']) {
    const {level,feedback}=assessSpeakingPractice(task,emptySpeakingEvidence(),null,null);
    assert.equal(level,'insufficient');
    assert.match(feedback,/Chưa đủ bằng chứng để nhận xét cách dùng từ/);
    assert.match(feedback,task==='monologue' ? /Không áp dụng cho bài độc thoại/ : /Chưa quan sát được lượt nghe và đáp/);
    assert.match(feedback,/Lần tới · .+/);
  }
});

test('the next practice step can use acoustic evidence without changing task completion or awarding a CEFR level',()=>{
  const evidence=dialogue(questions);
  const assess=delivery=>assessSpeakingPractice('discussion',evidence,null,delivery);
  const baseline=assess(null);
  const measured=assess({enough:true,pauses:2});
  assert.equal(measured.level,baseline.level);
  assert.match(measured.feedback,/nghỉ ở ranh giới giữa hai cụm/);
  assert.doesNotMatch(measured.feedback,/2 khoảng nghỉ/,'text-only history does not gain numeric measurements');
  assert.match(deliveryRemark({enough:true,pauses:2,ends:{rise:1,fall:2,level:0}}),/2 khoảng nghỉ 1–8 giây.*giọng lên.*giọng hạ/);
  assert.match(assess({enough:true,pauses:0,ends:{rise:1,fall:2,level:0}}).feedback,/giọng ở cuối mỗi câu/);
  assert.deepEqual(assess({enough:false}),baseline);
  for (const task of ['discussion','rescheduling','monologue',null]) {
    for (const form of ['reason','pastTime','gehenAuxiliary',undefined]) {
      for (const flags of [{},{assisted:true},{givenAnswer:true},{observed:false}]) {
        const {feedback}=assessSpeakingPractice(task,{...evidence,exchanges:24,languageForm:form,...flags},
          task==='rescheduling' ? 'thu-5-1030' : null,{enough:true,pauses:300,ends:{rise:1,fall:2,level:0}});
        assert.ok(feedback.length<=500,'the existing D1 feedback limit');
      }
    }
  }
});
