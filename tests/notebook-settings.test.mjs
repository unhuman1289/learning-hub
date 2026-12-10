import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {existsSync,readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';

let current;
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
  useEffect:()=>{},
  useId:()=> 'synthetic-id',
};
const stub = 'data:text/javascript,export const {useState,useRef,useCallback,useEffect,useId}=globalThis.settingsFixtureHooks';
const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (specifier==='react' && /(?:settings\.tsx|subject-settings\.tsx|use-book\.ts|use-live-refresh\.ts|new-notebook\.tsx)$/.test(context.parentURL ?? ''))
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
const {SubjectSettings} = await import('../app/hub/notebook/subject-settings.tsx');
const {SubjectForm} = await import('../app/hub/notebook/settings.tsx');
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
  const renderBook = () => render(hook,()=>book.useBook('sub-fixture','demo-owner'));
  let server = {id:'sub-fixture',revision:1,goal:'Ban đầu',level:'',curriculum:'',instructions:'',
    framework:{key:'milestones'},limits:{},sourceScope:'notebook',sourceScopeExplicit:true};
  t.mock.method(globalThis,'fetch',async()=>Response.json({subject:server,book:{setup:false},learningDay:'2026-03-29'}));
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
    return render(form,()=>SubjectForm({subject:data.subject,shelf,onSaved:acceptSubject,onRefresh:refresh}));
  };
  const tree = () => elements(renderForm());
  const goal = () => tree().find(node=>node.type==='textarea');
  const level = () => tree().find(node=>node.type==='input');
  const saveButton = () => tree().find(node=>node.props.type==='submit');
  const submit = () => renderForm().props.onSubmit({preventDefault(){}});
  return {
    renderBook,tree,goal,level,saveButton,submit,release,patches,
    editWithB:()=>{server={...server,revision:3,goal:'Goal B'};},
    server:()=>server,
  };
}

const flush = () => new Promise(resolve=>setImmediate(resolve));

test('new notebook form keeps explicit scope choices across goal edits',async()=>{
  const supplemental = 'Please do not use only my notebook documents. Other sources are welcome.';
  const strict = 'Summarize only my two documents.';
  for (const [initialGoal,suggestion,choice,goal] of [
    [supplemental,'supplemental',undefined,supplemental],
    [supplemental,'supplemental','notebook',supplemental],
    [strict,'notebook','supplemental',strict],
    [strict,'notebook','notebook',supplemental],
  ]) {
    const form = {values:[]};
    const submitted = [];
    const shelf = {subjects:[],async create(input) {submitted.push(input); return {id:'sub-fixture'};}};
    const tree = () => elements(render(form,()=>NewNotebookDialog({shelf,forName:null,onClose(){},onCreated(){}})));
    const scope = () => tree().find(node=>node.type.name==='SourceScopeField');
    tree().find(node=>node.type==='input').props.onChange({target:{value:'Bibliothek'}});
    const editGoal = value => tree().find(node=>node.type==='textarea').props.onChange({target:{value}});
    editGoal(initialGoal);
    assert.equal(scope().props.value,suggestion);
    if (choice) scope().props.onChange(choice);
    editGoal(goal);
    assert.equal(scope().props.value,choice ?? suggestion);
    tree().find(node=>node.type==='form').props.onSubmit({preventDefault(){}});
    await flush();
    assert.deepEqual(submitted,[{title:'Bibliothek',goal,sourceScope:choice}]);
  }
});

test('settings review a newer PATCH response and save only edits made while waiting',async t=>{
  const ui = await setup(t,true);
  ui.goal().props.onChange({target:{value:'Goal A'}});
  ui.submit();
  assert.deepEqual(ui.patches,[{revision:1,goal:'Goal A'}]);

  ui.level().props.onChange({target:{value:'Level A'}});
  ui.editWithB();
  ui.release();
  await flush();

  assert.equal(ui.goal().props.value,'Goal B');
  assert.equal(ui.level().props.value,'Level A');
  assert.equal(ui.saveButton().props.disabled,true);
  assert.match(ui.tree().find(node=>node.props.role==='alert').props.children[0].props.children,/trong lúc lưu/);
  ui.submit();
  assert.equal(ui.patches.length,1);

  ui.tree().find(node=>node.props.children==='Đã xem, tiếp tục sửa').props.onClick();
  assert.equal(ui.saveButton().props.disabled,false);
  ui.submit();
  await flush();
  assert.deepEqual(ui.patches[1],{revision:3,level:'Level A'});
  assert.equal(ui.server().goal,'Goal B');
  assert.equal(ui.server().level,'Level A');
});

test('settings keep the CAS revision when a newer GET beats an older acknowledgement',async t=>{
  const ui = await setup(t,false);
  ui.goal().props.onChange({target:{value:'Goal A'}});
  ui.submit();
  ui.level().props.onChange({target:{value:'Level A'}});
  ui.editWithB();
  await ui.renderBook().refresh();
  ui.release();
  await flush();

  assert.equal(ui.goal().props.value,'Goal B');
  assert.equal(ui.level().props.value,'Level A');
  ui.submit();
  await flush();
  assert.deepEqual(ui.patches[1],{revision:2,level:'Level A'});
  assert.match(ui.tree().find(node=>node.props.role==='alert').props.children,/Tải lại/);
  assert.equal(ui.server().goal,'Goal B');
  assert.equal(ui.level().props.value,'Level A');
});

test('notebook settings show the listening action only on the owner shelf and confirm the POST', async t => {
  const subject = {id:'sub_00000000000000000001', title:'Deutsch', status:'active', revision:4};
  let requests = 0;
  let refreshes = 0;
  let confirm;
  const response = new Promise(resolve => { confirm = resolve; });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests++;
    assert.equal(url, '/api/subjects/' + subject.id + '/listening-competency');
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(init.body), {revision:4});
    return response;
  });
  const control = (learner, state) => elements(SubjectSettings({
    subject, shelf:{learner}, listeningCompetency:state, onRefresh:async () => { refreshes++; },
  })).find(node => node.type.name === 'ListeningCompetency');
  assert.equal(control('other-owner', 'available'), undefined);
  assert.equal(control(null, null), undefined);
  const component = control(null, 'available');
  const instance = {values:[]};
  const tree = () => elements(render(instance, () => component.type(component.props)));
  const button = () => tree().find(node => node.type === 'button');
  assert.equal(button().props.children, 'Thêm kỹ năng Nghe hiểu');
  button().props.onClick();
  assert.equal(button().props.disabled, true);
  assert.equal(tree().some(node => node.props.role === 'status'), false);
  confirm(Response.json({skillId:'sk_fixture'}));
  await flush();
  assert.equal(tree().find(node => node.props.role === 'status').props.children, 'Đã thêm kỹ năng Nghe hiểu.');
  assert.equal(requests, 1);
  assert.equal(refreshes, 1);
});
