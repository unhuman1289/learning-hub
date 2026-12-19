import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assessSpeakingPractice} from '../lib/speaking/rubric.ts';
import {deliveryRemark} from '../lib/speaking/delivery.ts';
import {addAudioWindow, DiscussionHistory, emptySpeakingEvidence, evidenceAtCheckpoint, speakingCheckpoint} from '../lib/speaking/evidence.ts';

// Timed synthetic captions and the provider/browser windows of each partner turn. All text is temporary.
function dialogue(lines,locale='de-DE',mode='discussion',muted=[],final=true,rubricVersion) {
  const turns=lines.map((text,i)=>({text,id:String(i),who:i%2 ? 'learner' : 'bot',at:i*1600,end:i*1600+700}));
  const audio=turns.filter(turn=>turn.who==='bot').map(turn=>({fromMs:turn.at,toMs:turn.end}));
  const heard=audio.filter((_,i)=>!muted.includes(i));
  return evidenceAtCheckpoint(speakingCheckpoint({...emptySpeakingEvidence(),observed:true},turns,locale,audio,mode,final,rubricVersion),heard);
}
const questions=['Was hast du gemacht?','Ich war mit Jana im Park.','Warum?',
  'Ich war dort, weil die Sonne schien.','Und morgen?','Morgen besuche ich eine Freundin.'];

test('rubric 2 retires settled exchanges once while refusing stale counts, corrections and holes in playback',()=>{
  const turns=[...questions,'Danke.'].map((text,i)=>({text,id:String(i),who:i%2 ? 'learner' : 'bot',at:i*1600,end:i*1600+700}));
  const voiced=turns.filter(turn=>turn.who==='bot').map(turn=>({fromMs:turn.at,toMs:turn.end}));
  const observed={...emptySpeakingEvidence(),observed:true};
  for (const [label,correct,playback,count] of [
    ['complete',false,voiced,3],
    ['correction changes question to statement',true,voiced,2],
    ['missing beginning',false,[{fromMs:100,toMs:700},...voiced.slice(1)],2],
    ['overlapping playback reports leave a middle hole',false,[
      {fromMs:0,toMs:250},{fromMs:200,toMs:300},{fromMs:380,toMs:700},...voiced.slice(1),
    ].reduce((windows,range)=>addAudioWindow(windows,range,0),[]),2],
  ]) {
    const history=new DiscussionHistory();
    let fragments=[];
    const append=fragment=>{fragments=history.append(fragments,fragment,'de-DE',voiced,playback);};
    const proof=()=>evidenceAtCheckpoint(history.checkpoint(observed,fragments,'de-DE',voiced,true),playback);
    turns.forEach(append);
    if (correct) append({id:'correction',who:'bot',text:' Also gut.',at:690,end:720});
    for (let i=0;i<90;i++) append({id:'tail'+i,who:'learner',text:'Wort ',at:11500+i*200,end:11699+i*200});
    assert.equal(fragments.length,96,label);
    assert.ok(!fragments.some(fragment=>fragment.id==='0'),label);
    append(turns[1]); // An already buffered reply is a duplicate, even though its question was evicted.
    assert.equal(proof().exchanges,count,label);
    for (let i=90;i<220;i++) append({id:'tail'+i,who:'learner',text:'Wort ',at:11500+i*200,end:11699+i*200});
    assert.equal(proof().exchanges,count,label);
    if (label==='complete') {
      assert.equal(proof().languageForm,'reason');
      append({id:'late-correction',who:'bot',text:' Also gut.',at:690,end:720});
      assert.equal(proof().exchanges,2,'a late ambiguous correction withdraws only the affected exchange');
    }
  }
});

test('rubric 2 keeps late playback of retired questions and heard models separate',()=>{
  const turns=['Du kannst sagen: Ich war im Park.','Ich war im Park.',...questions,'Danke.']
    .map((text,i)=>({text,id:String(i),who:i%2 ? 'learner' : 'bot',at:i*1600,end:i*1600+700}));
  const voiced=turns.filter(turn=>turn.who==='bot').map(turn=>({fromMs:turn.at,toMs:turn.end}));
  const history=new DiscussionHistory();
  let fragments=[];
  const append=fragment=>{fragments=history.append(fragments,fragment,'de-DE',voiced,voiced.slice(2));};
  turns.forEach(append);
  for (let i=0;i<120;i++) append({id:'tail'+i,who:'learner',text:'Wort ',at:14500+i*200,end:14699+i*200});
  const checkpoint=history.checkpoint({...emptySpeakingEvidence(),observed:true},fragments,'de-DE',voiced,true);
  assert.equal(evidenceAtCheckpoint(checkpoint,voiced.slice(2)).exchanges,2);
  const withQuestion=evidenceAtCheckpoint(checkpoint,voiced.slice(1));
  assert.equal(withQuestion.exchanges,3);
  assert.equal(withQuestion.assisted,false);
  const withModel=evidenceAtCheckpoint(checkpoint,voiced);
  assert.equal(withModel.exchanges,3,'a supported answer does not become an extra question');
  assert.equal(withModel.givenAnswer,true);
  assert.equal(withModel.assisted,true);
  assert.doesNotMatch(JSON.stringify(checkpoint),/Jana|Sonne|Wort|Park/);
});

test('rubric 2 checks voiced questions followed by replies and excludes missing playback, cues and echoes',()=>{
  const score=evidence=>assessSpeakingPractice('discussion',evidence,null,null,2);
  for (const [locale,base,statement,hint,model,echo] of [
    ['de-DE',questions,'Ich war im Park.','Ein Tipp: Warum?','Du kannst sagen: Ich war dort.','Was hast du gemacht?'],
    ['zh-CN',['你昨天去了哪里？','我昨天去了公园。','为什么？','因为天气很好。','然后呢？','后来我回家了。'],
      '我去了公园。','提示：为什么？','你可以说：我去公园散步。','你昨天去了哪里？'],
  ]) {
    const proof=(lines,muted=[])=>dialogue(lines,locale,'discussion',muted,true,2);
    assert.equal(score(proof(base)).level,'independent');
    assert.equal(score(proof(base,[1])).level,'insufficient');
    assert.equal(score(proof(base.with(2,statement))).level,'insufficient');
    const compound=proof([...base,base[0]+' '+hint,base[1]]);
    assert.equal(compound.exchanges,3);
    assert.equal(compound.assisted,true);
    assert.equal(score(proof(base.with(1,echo))).level,'insufficient');
    const supported=score(proof([...base,hint,base[1],model,base[3]]));
    assert.equal(supported.level,'assisted');
    assert.match(supported.feedback,/Đã nghe câu mẫu/);
    assert.match(supported.feedback,/3 lượt nghe và đáp/);
    assert.equal(score(dialogue(base,locale)).level,'insufficient','v1 proof cannot prove a v2 result');
  }
});

test('rubric 2 rejects partial playback, overlapping replies, and stale exchange counts',()=>{
  const lines=questions.map((text,i)=>({text,id:String(i),who:i%2 ? 'learner' : 'bot',at:i*1600,end:i*1600+700}));
  const audio=lines.filter(line=>line.who==='bot').map(line=>({fromMs:line.at,toMs:line.end}));
  const score=(turns,playback,provider=audio)=>{
    const checkpoint=speakingCheckpoint({...emptySpeakingEvidence(),observed:true,exchanges:3},turns,'de-DE',provider,'discussion',true,2);
    return assessSpeakingPractice('discussion',evidenceAtCheckpoint(checkpoint,playback),null,null,2).level;
  };
  assert.equal(score(lines,audio),'independent');
  assert.equal(score(lines,audio.with(1,{...audio[1],toMs:audio[1].toMs-45})),'insufficient');
  assert.equal(score(lines,audio,audio.slice(0,2)),'insufficient');
  assert.equal(score(lines.with(3,{...lines[3],at:lines[2].end-100}),audio),'insufficient');
  assert.equal(score(lines.slice(2),audio),'insufficient');
});

test('rubric 2 rescheduling feedback distinguishes an unheard offer, wrong choice and successful confirmation',()=>{
  const lines=['Guten Tag!','Ich möchte meinen Termin verschieben.','Ich kann Donnerstag um halb elf anbieten.',
    'Donnerstag um halb elf passt mir.','Einverstanden.'];
  const score=(muted,answer)=>assessSpeakingPractice('rescheduling',dialogue(lines,'de-DE','roleplay',muted,true,2),answer,null,2);
  assert.match(score([1],'thu-5-1030').feedback,/Chưa ghi nhận đã phát lời đề nghị giờ mới/);
  assert.equal(score([1],'thu-5-1030').level,'insufficient');
  assert.match(score([],'thu-5-1130').feedback,/Giờ bạn chọn chưa khớp/);
  assert.equal(score([],'thu-5-1130').level,'insufficient');
  assert.equal(score([],'thu-5-1030').level,'independent');
});

test('interaction distinguishes incorrect on-topic replies, echoed offers and generic requests for help',()=>{
  const opening=['Guten Tag!','Ich möchte meinen Termin verschieben.','Ich kann Donnerstag um halb elf anbieten.'];
  const check=(reply,taskRelevance,heardReply)=>{
    const proof=dialogue([...opening,reply,'Einverstanden.'],'de-DE','roleplay',[],true,2);
    const grade=assessSpeakingPractice('rescheduling',proof,'thu-5-1030',null,2);
    assert.deepEqual(grade.interaction,{version:1,taskRelevance,heardReply,clarification:'unobserved'});
    assert.equal(grade.level,'insufficient');
    assert.doesNotMatch(grade.feedback,/phát âm|ngữ điệu/);
  };
  check('Freitag um halb zwölf passt mir.','relevant','replied');
  check('Donnerstag um halb elf.','unobserved','heard');
  check('Können Sie das bitte wiederholen?','unobserved','heard');
  check('Wie sagt man das?','unobserved','heard');
});

test('interaction needs provider audio and browser playback to score an exchange in the Chinese variant',()=>{
  const turns=['您好！','我想把预约改到下周。','我们可以安排星期四上午十点半。',
    '您是说星期四上午十点半吗？','我们可以安排星期四上午十点半。','周四十点半可以。','好的。']
    .map((text,index)=>({text,id:String(index),who:index%2 ? 'learner' : 'bot',at:index*1600,end:index*1600+700}));
  const offered=turns.filter(turn=>turn.who==='bot').map(turn=>({fromMs:turn.at,toMs:turn.end}));
  const grade=(provider,playback,observed=true)=>{
    const checkpoint=speakingCheckpoint({...emptySpeakingEvidence(),observed},turns,'zh-CN',provider,'roleplay',true,2);
    const proof=evidenceAtCheckpoint(checkpoint,playback);
    return assessSpeakingPractice('rescheduling',proof,'thu-5-1030',null,2).interaction;
  };
  assert.deepEqual(grade(offered,offered),{version:1,taskRelevance:'relevant',heardReply:'replied',clarification:'resolved'});
  assert.deepEqual(grade([],offered),{version:1,taskRelevance:'relevant',heardReply:'unverified',clarification:'unobserved'});
  assert.deepEqual(grade(offered,offered.with(2,{...offered[2],toMs:offered[2].toMs-80})),
    {version:1,taskRelevance:'relevant',heardReply:'replied',clarification:'asked'});
  assert.deepEqual(grade(offered,offered,false),{version:1,taskRelevance:'unobserved',heardReply:'unverified',clarification:'unobserved'});
});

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
