import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { canonical } from '../lib/ai-jobs/context/common.ts';
import { goalListenBank } from '../lib/audio/goal-listen-bank.ts';
import { goalListenCapability, goalListenIssuance, matchGoalListenAudio, validateGoalListenPlacement } from '../lib/audio/goal-listen-policy.ts';
import { audioSpec } from '../lib/contracts/lesson-package-v3.ts';
import { itemIssues } from '../lib/lesson-v2/validate.ts';
import { DEFAULT_LIMITS } from '../lib/subjects/sql.ts';

const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const fixture = () => ({
  capabilities: ['goal-assignment-v1', goalListenCapability],
  job: { assignmentProtocol: 1, kind: 'plan', purpose: 'daily', dedupeKey: 'daily:qa-subject', subjectId: 'qa-subject', learnerId: 'qa-adult' },
  subject: { id: 'qa-subject', learnerId: 'qa-adult', status: 'active', sensitivity: 'normal', ttsEnabled: true, revision: 3, goal: 'Luyện nghe tiếng Đức' },
  learner: { id: 'qa-adult', active: true, settings: { role: 'adult' }, hasGuardian: false },
  openAiEnabled: 'true',
  hasOpenAiKey: true,
  hasUploadsBucket: true,
  learnerAllowlist: ' qa-other , qa-adult ',
  subjectAllowlist: 'qa-subject',
});

test('issues an optional protocol-1 capability with the fixed locale catalog and voices', async () => {
  for (const [locale, purpose, goal, ids] of [
    ['de-DE', 'daily', 'Luyện nghe tiếng Đức', ['de-bakery-v1', 'de-bus-stop-v1']],
    ['zh-CN', 'request', 'Tôi muốn luyện nghe hiểu tiếng Trung Quốc qua hội thoại hằng ngày.', ['zh-cafe-v1', 'zh-library-v1']],
    ['zh-CN', 'daily', 'Ôn tiếng Hoa để luyện nghe.', ['zh-cafe-v1', 'zh-library-v1']],
    ['de-DE', 'request', '  LUYỆN   NGHE TIẾNG ĐỨC A2. '.normalize('NFD'), ['de-bakery-v1', 'de-bus-stop-v1']],
  ]) {
    const input = fixture();
    input.job.purpose = purpose;
    input.subject.goal = goal;
    const result = await goalListenIssuance(input);
    assert.deepEqual(result, {
      capability: 'goal-listen-v1',
      protocol: 1,
      locale,
      maxItems: 1,
      optional: true,
      model: 'gpt-realtime-2.1-mini',
      voices: { f: 'openai:gpt-realtime-2.1-mini:marin', m: 'openai:gpt-realtime-2.1-mini:cedar' },
      basis: { subjectRevision: 3, goalHash: hash(goal.normalize('NFC')) },
      catalog: goalListenBank.filter(entry => ids.includes(entry.id)),
    });
    assert.deepEqual(result.catalog.map(entry => entry.id), ids);
    input.capabilities.push('tts');
    assert.deepEqual(await goalListenIssuance(input), result);
    for (const entry of result.catalog) {
      assert.equal(await matchGoalListenAudio(result, structuredClone(entry.audio)), entry);
    }
  }
});

test('basis binds the current revision and canonical goal independently', async () => {
  const input = fixture();
  const first = await goalListenIssuance(input);
  input.subject.goal = input.subject.goal.normalize('NFD');
  assert.deepEqual((await goalListenIssuance(input)).basis, first.basis);
  input.subject.revision++;
  assert.deepEqual((await goalListenIssuance(input)).basis, { ...first.basis, subjectRevision: 4 });
  input.subject.goal = 'Luyện nghe tiếng Đức A2';
  assert.notEqual((await goalListenIssuance(input)).basis.goalHash, first.basis.goalHash);
});

test('configured child is denied and emits the fixed diagnostic once per evaluation', async () => {
  const input = fixture();
  input.learner.settings.role = 'child';
  input.learnerAllowlist = 'qa-adult, qa-adult';
  input.subjectAllowlist = 'qa-subject, qa-subject';
  const calls = [];
  assert.equal(await goalListenIssuance(input, (...args) => calls.push(args)), undefined);
  assert.deepEqual(calls, [['goal_listen_child_allowlisted']]);
  assert.equal(await goalListenIssuance(input), undefined);
});

test('the diagnostic requires a child and both matching configured IDs', async () => {
  const calls = [];
  const onDiagnostic = (...args) => calls.push(args);
  assert.ok(await goalListenIssuance(fixture(), onDiagnostic));
  for (const change of [
    input => delete input.learnerAllowlist,
    input => delete input.subjectAllowlist,
    input => input.job.subjectId = 'qa-other-subject',
    input => input.job.learnerId = 'qa-other-learner',
    input => input.subject.learnerId = 'qa-other-learner',
  ]) {
    const input = fixture();
    input.learner.settings.role = 'child';
    change(input);
    assert.equal(await goalListenIssuance(input, onDiagnostic), undefined);
  }
  assert.deepEqual(calls, []);
});

test('issuance no-go matrix', async t => {
  const cases = [
    ['no Goal Listening capability', input => input.capabilities.splice(1, 1)],
    ['no Goal Assignment capability', input => input.capabilities.shift()],
    ['generic TTS with no Goal Listening capability', input => input.capabilities = ['goal-assignment-v1', 'tts']],
    ['not a plan job', input => input.job.kind = 'assess'],
    ['no assignment protocol', input => delete input.job.assignmentProtocol],
    ['other assignment protocol', input => input.job.assignmentProtocol = 2],
    ['initial placement', input => input.job.purpose = 'initial'],
    ['other purpose', input => input.job.purpose = 'review'],
    ['retry', input => input.job.dedupeKey += ':r1'],
    ['missing dedupe key', input => delete input.job.dedupeKey],
    ['retry with a request-supplied slot', input => {
      input.job.dedupeKey += ':r1';
      input.slot = 'primary';
    }],
    ['request fields cannot provide a learner goal', input => {
      input.subject.goal = 'Ôn lại bài cũ';
      input.request = { goal: 'Luyện nghe tiếng Đức', slot: 'primary' };
    }],
    ['OpenAI disabled', input => input.openAiEnabled = 'false'],
    ['OpenAI flag must match exactly', input => input.openAiEnabled = 'TRUE'],
    ['key missing', input => input.hasOpenAiKey = false],
    ['bucket missing', input => input.hasUploadsBucket = false],
    ['both allowlists unset', input => {
      delete input.learnerAllowlist;
      delete input.subjectAllowlist;
    }],
    ['allowlisted subject only, with adult role', input => delete input.learnerAllowlist],
    ['allowlisted learner only', input => delete input.subjectAllowlist],
    ['learner ID must match exactly', input => input.learnerAllowlist = 'qa-adult-two'],
    ['subject ID must match exactly', input => input.subjectAllowlist = 'qa-subject-two'],
    ['job learner differs', input => input.job.learnerId = 'qa-other'],
    ['job subject differs', input => input.job.subjectId = 'qa-other-subject'],
    ['notebook owner differs', input => input.subject.learnerId = 'qa-other'],
    ['learner inactive', input => input.learner.active = false],
    ['adult settings row missing', input => input.learner.settings = null],
    ['settings row has no role', input => input.learner.settings = {}],
    ['allowlisted child', input => input.learner.settings.role = 'child'],
    ['guardian linked', input => input.learner.hasGuardian = true],
    ['guardian state missing', input => delete input.learner.hasGuardian],
    ['notebook in setup', input => input.subject.status = 'setup'],
    ['notebook paused', input => input.subject.status = 'paused'],
    ['notebook archived', input => input.subject.status = 'archived'],
    ['clinical sensitivity', input => input.subject.sensitivity = 'clinical'],
    ['child development sensitivity', input => input.subject.sensitivity = 'child_dev'],
    ['TTS disabled', input => input.subject.ttsEnabled = false],
    ['revision missing', input => delete input.subject.revision],
    ['invalid revision', input => input.subject.revision = -1],
    ['English goal', input => input.subject.goal = 'Luyện nghe tiếng Anh'],
    ['Vietnamese goal', input => input.subject.goal = 'Luyện nghe tiếng Việt'],
    ['both pilot languages', input => input.subject.goal = 'Luyện nghe tiếng Đức và tiếng Trung'],
    ['named third language', input => input.subject.goal = 'Luyện nghe tiếng Đức và tiếng Pháp'],
    ['bare third language', input => input.subject.goal = 'Luyện nghe tiếng Trung hoặc Nhật'],
    ['foreign language name', input => input.subject.goal = 'Luyện nghe tiếng Đức / Bahasa Indonesia'],
    ['alternate script language name', input => input.subject.goal = 'Luyện nghe tiếng Trung hoặc 日本語'],
    ['no listening intent', input => input.subject.goal = 'Học tiếng Đức'],
    ['negated listening intent', input => input.subject.goal = 'Không luyện nghe tiếng Đức'],
    ['notebook title names a language', input => {
      input.subject.title = 'Deutsch';
      input.subject.goal = 'Luyện nghe';
    }],
  ];
  for (const [name, change] of cases) {
    await t.test(name, async () => {
      const input = fixture();
      change(input);
      assert.equal(await goalListenIssuance(input), undefined);
    });
  }
});

test('bank entries have two speakers and unique, pinned canonical digests', () => {
  assert.equal(new Set(goalListenBank.map(entry => entry.id)).size, goalListenBank.length);
  assert.equal(new Set(goalListenBank.map(entry => entry.sha256)).size, goalListenBank.length);
  for (const { id, sha256, audio } of goalListenBank) {
    assert.equal(hash(audio), sha256, id);
    assert.deepEqual(audioSpec.parse(audio), audio);
    assert.deepEqual(audio.lines.map(line => line.speaker), ['a', 'b', 'a', 'b']);
    assert.ok(Object.isFrozen(audio.lines) && audio.lines.every(Object.isFrozen));
  }
});

test('default notebooks can issue and validate both listening bands in each locale', async () => {
  for (const [goal, questions] of [
    ['Luyện nghe tiếng Đức', [
      { id: 'de-bakery-v1', prompt: 'Cửa hàng còn mấy chiếc bánh?', answer: 'zwei' },
      { id: 'de-bus-stop-v1', prompt: 'Tuyến xe buýt nào đến ga?', answer: 'zwölf' },
    ]],
    ['Luyện nghe tiếng Trung', [
      { id: 'zh-cafe-v1', prompt: 'Nhà vệ sinh ở đâu?', answer: '楼梯旁边' },
      { id: 'zh-library-v1', prompt: 'Có thể mượn sách trong bao lâu?', answer: '两个星期' },
    ]],
  ]) {
    const input = fixture();
    input.subject.goal = goal;
    const capability = await goalListenIssuance(input);
    for (const [index, { id, prompt, answer }] of questions.entries()) {
      const difficulty = index + 1;
      const entry = capability.catalog.find(candidate => candidate.id === id);
      assert.ok(entry, id);
      assert.equal(entry.audio.rate, difficulty === 1 ? 0.8 : 0.9, id);
      const item = {
        id, prompt, input: 'short', difficulty,
        key: { type: 'text', accepted: [answer] },
        audio: audioSpec.parse(entry.audio),
      };
      assert.deepEqual(itemIssues(item, '/items/0', DEFAULT_LIMITS.maxDifficulty), [], id);
      assert.equal(await matchGoalListenAudio(capability, item.audio), entry);
    }
  }
});

test('audio matching checks raw values and every authored field', async t => {
  const capability = await goalListenIssuance(fixture());
  const [entry, secondEntry] = capability.catalog;
  assert.equal(await matchGoalListenAudio(undefined, entry.audio), null);
  assert.equal(await matchGoalListenAudio(capability, Object.fromEntries(Object.entries(entry.audio).reverse())), entry);
  for (const [name, change] of [
    ['one letter', audio => audio.lines[0].text = audio.lines[0].text.replace('Morgen', 'Morgem')],
    ['one punctuation mark', audio => audio.lines[0].text = audio.lines[0].text.replace('?', '!')],
    ['trailing whitespace stripped by the shared parser', audio => audio.lines[0].text += ' '],
    ['Unicode decomposition', audio => audio.lines[0].text = audio.lines[0].text.normalize('NFD')],
    ['language', audio => audio.lang = 'zh-CN'],
    ['rate', audio => audio.rate = 0.9],
    ['maxPlays', audio => audio.maxPlays = 3],
    ['transcript', audio => audio.transcript = 'never'],
    ['speaker', audio => audio.lines[1].speaker = 'a'],
    ['line order', audio => audio.lines.reverse()],
    ['extra field for a valid bank ID', audio => audio.id = entry.id],
    ['request-supplied slot', audio => audio.slot = 'primary'],
  ]) {
    await t.test(name, async () => {
      const audio = structuredClone(entry.audio);
      change(audio);
      assert.equal(await matchGoalListenAudio(capability, audio), null);
    });
  }
  const [otherLocale] = goalListenBank.filter(item => item.audio.lang === 'zh-CN');
  assert.equal(await matchGoalListenAudio(capability, otherLocale.audio), null);
  const narrowed = { ...capability, catalog: [entry] };
  assert.equal(await matchGoalListenAudio(narrowed, entry.audio), entry);
  assert.equal(await matchGoalListenAudio(narrowed, secondEntry.audio), null);
  assert.equal(await matchGoalListenAudio({ ...capability, catalog: [] }, entry.audio), null);
  assert.equal(await matchGoalListenAudio({
    ...capability, catalog: [{ ...entry, sha256: '0'.repeat(64) }],
  }, entry.audio), null);
  assert.equal(await matchGoalListenAudio({
    ...capability, voices: { ...capability.voices, m: 'openai:gpt-4o-mini-tts-2025-12-15:cedar' },
  }, entry.audio), null);
});

test('placement accepts text only or one exact bank item with matching listen metadata', async () => {
  const capability = await goalListenIssuance(fixture());
  const [entry] = capability.catalog;
  const textItem = { id: 'text-item' };
  assert.equal(await validateGoalListenPlacement(undefined, [textItem], null), true);
  assert.equal(await validateGoalListenPlacement(capability, [
    textItem,
    { id: 'listen-item', audio: structuredClone(entry.audio) },
  ], {
    recallItemId: 'text-item',
    steps: [{ items: [
      { id: 'text-item', modality: 'write', competency: 'write' },
      { id: 'listen-item', modality: 'listen' },
    ] }],
  }), true);
});

test('placement refuses exact bank audio when the item is recall', async () => {
  const capability = await goalListenIssuance(fixture());
  const [entry] = capability.catalog;
  const item = { id: 'recall-item', audio: entry.audio };
  assert.equal(await matchGoalListenAudio(capability, item.audio), entry);
  assert.equal(await validateGoalListenPlacement(capability, [item], {
    recallItemId: item.id,
    steps: [{ items: [{ id: item.id, modality: 'listen' }] }],
  }), false);
});

test('placement no-go matrix', async t => {
  const capability = await goalListenIssuance(fixture());
  const [entry, secondEntry] = capability.catalog;
  const cases = [
    ['capability missing', input => input.capability = undefined],
    ['audio differs by one mark', input => input.items[0].audio.lines[0].text += '!'],
    ['raw whitespace would be trimmed by parser', input => input.items[0].audio.lines[0].text += ' '],
    ['two audio items', input => {
      input.items.push({ id: 'second', audio: secondEntry.audio });
      input.metadata.steps.push({ items: [{ id: 'second', modality: 'listen' }] });
    }],
    ['metadata missing', input => input.metadata = null],
    ['listen without audio', input => delete input.items[0].audio],
    ['mismatched metadata item ID', input => input.metadata.steps[0].items[0].id = 'other'],
    ['non-listen modality', input => input.metadata.steps[0].items[0].modality = 'domain'],
    ['read competency', input => input.metadata.steps[0].items[0].competency = 'read'],
    ['write competency', input => input.metadata.steps[0].items[0].competency = 'write'],
    ['duplicate candidate item ID', input => input.items.push({ id: 'listen-item' })],
    ['duplicate metadata item ID across steps', input => input.metadata.steps.push({
      items: [{ id: 'listen-item', modality: 'domain' }],
    })],
    ['extra listen metadata', input => input.metadata.steps[0].items.push({ id: 'other', modality: 'listen' })],
  ];
  for (const [name, change] of cases) {
    await t.test(name, async () => {
      const input = {
        capability,
        items: [{ id: 'listen-item', audio: structuredClone(entry.audio) }],
        metadata: { steps: [{ items: [{ id: 'listen-item', modality: 'listen' }] }] },
      };
      change(input);
      assert.equal(await validateGoalListenPlacement(input.capability, input.items, input.metadata), false);
    });
  }
});

test('only an exact server-held pin admits an otherwise ambiguous mixed goal', async () => {
  const input = fixture();
  input.subject.goal = 'Luyện nghe và viết tiếng Đức trong hội thoại';
  const base = { learnerId:input.learner.id, subjectId:input.subject.id, locale:'de-DE',
    revision:input.subject.revision, goalHash:hash(input.subject.goal.normalize('NFC')) };
  const make = (...books) => JSON.stringify({version:1,books});
  assert.equal(await goalListenIssuance(input),undefined);
  input.bookPins = make(base);
  assert.equal((await goalListenIssuance(input)).locale,'de-DE');
  const second = {...base,subjectId:'qa-other-subject',locale:'zh-CN'};
  assert.equal((await goalListenIssuance({...input,bookPins:JSON.stringify({version:1,books:[second,base]},null,2)})).locale,'de-DE');
  for (const bookPins of ['broken', '', JSON.stringify({version:2, books:[base]}),
    make(base,base), make({...base,revision:0}), make({...base,goalHash:'0'.repeat(64)}),
    make(base).replace('"locale":','"locale":"zh-CN","locale":'),
    make({...base,locale:'fr-FR'}), make({...base,learnerId:'qa-other'}),
    make({...base,subjectId:'qa-other-subject'}), make({...base,grant:true})]) {
    assert.equal(await goalListenIssuance({...input,bookPins}),undefined);
  }
  assert.equal(await goalListenIssuance({...input,learner:{...input.learner,hasGuardian:true}}),undefined);
  assert.equal(await goalListenIssuance({...input,learner:{...input.learner,settings:{role:'child'}}}),undefined);
  assert.equal(await goalListenIssuance({...input,subject:{...input.subject,sensitivity:'private'}}),undefined);
  assert.equal(await goalListenIssuance({...input,subject:{...input.subject,ttsEnabled:false}}),undefined);
  assert.equal(await goalListenIssuance({...input,learnerAllowlist:'qa-other'}),undefined);
  assert.equal(await goalListenIssuance({...input,subjectAllowlist:'qa-other-subject'}),undefined);
  input.subject.goal = 'Luyện nghe tiếng Trung Quốc';
  const strict = {...base,goalHash:hash(input.subject.goal)};
  assert.equal(await goalListenIssuance({...input,bookPins:make(strict)}),undefined,'contradictory admitted language');
  assert.equal(await goalListenIssuance(input),undefined,'bound stale strict book cannot fall back');
  assert.equal((await goalListenIssuance({...input,bookPins:make({...base,subjectId:'qa-other-subject'})})).locale,'zh-CN','unrelated strict books keep the grammar');
});
