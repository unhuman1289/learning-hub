import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {existsSync,readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';

let current;
let effectObserver;
function state(initial) {
  const instance = current;
  const index = instance.index++;
  if (!(index in instance.values)) instance.values[index] = typeof initial==='function' ? initial() : initial;
  return [instance.values[index], value=>{
    instance.values[index] = typeof value==='function' ? value(instance.values[index]) : value;
  }];
}
globalThis.settingsFixtureHooks = {
  useState:state,
  useRef: value=>state(()=>({current:value}))[0],
  useCallback: callback=>callback,
  useEffect:(...args)=>{effectObserver?.(...args);},
  useLayoutEffect:()=>{},
  useId:()=> 'synthetic-id',
};
const stub = 'data:text/javascript,export const {useState,useRef,useCallback,useEffect,useLayoutEffect,useId}=globalThis.settingsFixtureHooks';
const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (specifier==='react' && /(?:settings\.tsx|subject-settings\.tsx|profile-editor\.tsx|use-book\.ts|use-live-refresh\.ts|new-notebook\.tsx)$/.test(context.parentURL ?? ''))
      return next(stub,context);
    try {return next(specifier,context);}
    catch (error) {
      if (error.code==='ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) {
        const path = fileURLToPath(new URL(specifier,context.parentURL));
        for (const suffix of ['.ts','.tsx']) if (existsSync(path+suffix)) return next(pathToFileURL(path+suffix).href,context);
      }
      throw error;
    }
  },
  load(url,context,next) {
    if (url.startsWith('file:') && url.endsWith('.tsx'))
      return {format:'module',source:transformSync(readFileSync(fileURLToPath(url),'utf8'),{loader:'tsx',jsx:'automatic'}).code,shortCircuit:true};
    return next(url,context);
  },
});
const book = await import('../app/hub/notebook/use-book.ts');
const {NotebookProfileSettings} = await import('../app/hub/notebook/subject-settings.tsx');
const {NotebookProfileEditor} = await import('../app/hub/notebook/profile-editor.tsx');
const {NewNotebookDialog} = await import('../app/hub/new-notebook.tsx');
hooks.deregister();

function render(instance,component) {
  current=instance;
  current.index=0;
  return component();
}
function elements(node) {
  return node?.props ? [node,...[node.props.children].flat(Infinity).flatMap(elements)] : [];
}

async function setup(t, acknowledgeLatest) {
  const hook = {values:[]}, form = {values:[]};
  const renderBook = () => render(hook,()=>book.useBook('sub-fixture',null,'demo-owner'));
  let server = {id:'sub-fixture',revision:1,goal:'Ban đầu',level:'',curriculum:'',instructions:'',
    framework:{key:'milestones'},limits:{},sourceScope:'notebook',sourceScopeExplicit:true};
  t.mock.method(globalThis,'fetch',async(_url, init)=>{
    assert.equal(init.headers['X-LH-Profile'],'demo-owner');
    return Response.json({subject:server,book:{setup:false},learningDay:'2026-03-29'}, {headers:{'X-LH-Profile':'demo-owner'}});
  });
  await renderBook().refresh();

  let release;
  const waiting = new Promise(resolve=>{release=resolve;});
  const patches = [];
  const shelf = {
    async update(id,patch) {
      assert.equal(id,server.id);
      patches.push(patch);
      if (patch.revision!==server.revision) throw Error('Sổ đã thay đổi ở nơi khác. Tải lại rồi sửa tiếp.');
      const {revision,...values} = patch;
      server = {...server,...values,revision:revision+1};
      const written = server;
      if (patches.length===1) await waiting;
      return patches.length===1 && acknowledgeLatest ? server : written;
    },
  };
  const renderForm = () => {
    const {data,acceptSubject,refresh} = renderBook();
    return render(form,()=>NotebookProfileEditor({subject:data.subject,showWeekly:false,
      saveProfile:async(revision,goal)=>{const saved=await shelf.update(data.subject.id,{revision,goal});acceptSubject(saved);return saved;},
      refreshProfile:async()=>(await refresh())?.subject}));
  };
  const tree = () => elements(renderForm());
  const goal = () => tree().find(node=>node.type==='textarea');
  const saveButton = () => tree().find(node=>node.props.type==='submit');
  const submit = () => tree().find(node=>node.type==='form').props.onSubmit({preventDefault(){}});
  return {
    renderBook,tree,goal,saveButton,submit,release,patches,
    editWithB:()=>{server={...server,revision:3,goal:'Goal B'};},
    server:()=>server,
  };
}

const flush = () => new Promise(resolve=>setImmediate(resolve));

test('shared profile summary stays a read-only line, and a switched profile cannot see the previous response', async t=>{
  const instance={values:[]}, effects=[], requests=[], writes=[];
  const child='first-child', next='another-child', book='sub_01234567890123456789';
  let viewer=child;
  const subject={id:book,status:'active',revision:1,goal:'Nội dung muốn học'};
  effectObserver=effect=>effects.push(effect);
  t.after(()=>{effectObserver=undefined;});
  t.mock.method(globalThis,'fetch',(url,init)=>new Promise(resolve=>requests.push({url,init,resolve})));
  const tree=()=>elements(render(instance,()=>NotebookProfileEditor({subject,viewer,learner:null,showWeekly:false,
    refreshProfile:async()=>subject,saveProfile:async(revision,goal)=>{writes.push({revision,goal});return {...subject,revision:2,goal};}
  })));
  const mountEffects=()=>effects.splice(0).map(effect=>effect());
  const text=(node)=>[node?.props?.children].flat(Infinity).filter(x=>typeof x==='string'||typeof x==='number').join('');
  const summary=nodes=>nodes.find(node=>node.type==='p'&&text(node).includes('Tuần trước:'));
  assert.equal(summary(tree()),undefined);
  const old=mountEffects();
  assert.match(requests[0].url,/view=profile-progress/);
  assert.equal(requests[0].init.headers['X-LH-Profile'],child);
  const sample={from:'2026-12-07',through:'2026-12-13',attempts:6,correct:2,partial:1,incorrect:3};
  requests[0].resolve(Response.json({recent:sample},{headers:{'X-LH-Profile':child}}));
  await flush();
  const shown=tree();
  assert.match(text(summary(shown)),/6 câu tự làm/);
  assert.equal(shown.filter(n=>n.type==='textarea').length,1);
  const fieldContainer=shown.find(n=>'data-profile-field' in n.props);
  const within=elements(fieldContainer);
  assert.ok(within.some(n=>n.type==='textarea'));
  assert.ok(summary(within));
  assert.ok(within.some(n=>n.props.id===within.find(n=>n.type==='textarea').props['aria-describedby']));
  shown.find(n=>n.type==='textarea').props.onChange({target:{value:'Mục tiêu đã sửa'}});
  tree().find(n=>n.type==='form').props.onSubmit({preventDefault(){}});
  await flush();
  assert.deepEqual(writes,[{revision:1,goal:'Mục tiêu đã sửa'}]);
  effects.splice(0);
  tree();
  const preSwitch=mountEffects();
  viewer=next;
  assert.equal(summary(tree()),undefined,'old data is hidden before the next request');
  for(const cleanup of [...old,...preSwitch])cleanup?.();
  mountEffects();
  assert.equal(requests.at(-1).init.headers['X-LH-Profile'],next);
  requests[1].resolve(Response.json({recent:sample},{headers:{'X-LH-Profile':child}}));
  requests.at(-1).resolve(Response.json({recent:null},{headers:{'X-LH-Profile':next}}));
  await flush();
  assert.equal(summary(tree()),undefined,'old response cannot reappear');
});


test('new notebook form sends explicit source choices and accepts a suggested title', async () => {
  const supplemental = 'Please use external sources. Practice reading short notices.';
  const restricted = 'Summarize only my two documents.';
  for (const [initialGoal, allow, goal, title, expectedTitle] of [
    [supplemental, false, supplemental, undefined, 'Please use external sources'],
    [supplemental, false, restricted, 'Bibliothek', 'Bibliothek'],
    [restricted, true, restricted, undefined, 'Summarize only my two documents'],
    [restricted, true, supplemental, 'Bibliothek', 'Bibliothek'],
  ]) {
    const form = { values: [] };
    const submitted = [];
    const shelf = { subjects: [], async create(input) { submitted.push(input); return { id: 'sub-fixture' }; } };
    const tree = () => elements(render(form, () => NewNotebookDialog({ shelf, forName: null, onClose() {}, onCreated() {} })));
    const scope = () => tree().find(node => node.props.type === 'checkbox');
    const editGoal = value => tree().find(node => node.type === 'textarea').props.onChange({ target: { value } });
    assert.equal(tree().find(node => node.props.type === 'submit').props.disabled, true);
    editGoal(initialGoal);
    assert.equal(scope().props.checked, false);
    if (allow) scope().props.onChange({ target: { checked: true } });
    if (title) tree().find(node => node.type === 'input' && node.props.type !== 'checkbox').props.onChange({ target: { value: title } });
    editGoal(goal);
    assert.equal(scope().props.checked, allow);
    tree().find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
    await flush();
    assert.deepEqual(submitted, [{ title: expectedTitle, goal, sourceScope: allow ? 'supplemental' : 'notebook' }]);
  }
});

for (const acknowledgeLatest of [true,false]) test(`one profile editor keeps draft when newer revision wins (${acknowledgeLatest?'PATCH':'GET'})`,async t=>{
  const ui = await setup(t,acknowledgeLatest);
  ui.goal().props.onChange({target:{value:'Goal A'}});
  ui.submit();
  assert.deepEqual(ui.patches,[{revision:1,goal:'Goal A'}]);

  ui.editWithB();
  if (!acknowledgeLatest) await ui.renderBook().refresh();
  ui.release();
  await flush();

  assert.equal(ui.goal().props.value,'Goal A');
  assert.equal(ui.saveButton().props.disabled,true);
  assert.match(ui.tree().find(node=>node.props.role==='alert').props.children[0].props.children,/Nội dung bạn đang gõ vẫn còn/);
  ui.submit();
  assert.equal(ui.patches.length,1);
  assert.equal(ui.server().goal,'Goal B');

  ui.tree().find(node=>node.props.children==='Giữ bản đang gõ').props.onClick();
  assert.equal(ui.saveButton().props.disabled,false);
  ui.submit();
  await flush();
  assert.deepEqual(ui.patches[1],{revision:3,goal:'Goal A'});
  assert.equal(ui.server().goal,'Goal A');
});

test('notebook settings have no listening knob, even for a cached response from the button candidate', async t => {
  const subject = {id:'sub_00000000000000000001', title:'Deutsch', status:'active', revision:4, instructions:'Học tiếng Đức'};
  t.mock.method(globalThis, 'fetch', async () => assert.fail('opening settings must not write'));
  for (const learner of [null, 'other-owner']) {
    const tree = elements(NotebookProfileSettings({
      subject, shelf:{learner}, canDelete:true,
      listeningCompetency:'available', onSaved(){}, onRefresh:async () => {}, onClose(){}, onDeleted(){},
    }));
    assert.deepEqual(tree.filter(node => typeof node.type === 'function').map(node => node.type.name).sort(),
      ['DeleteNotebook', 'NotebookProfileEditor', 'NotebookSettings']);
    assert.ok(tree.every(node => !('listeningCompetency' in node.props) && !/Nghe hiểu/.test(JSON.stringify(node.props.children ?? ''))));
  }
});
