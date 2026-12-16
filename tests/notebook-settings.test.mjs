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
  useLayoutEffect:()=>{},
  useId:()=> 'synthetic-id',
};
const stub = 'data:text/javascript,export const {useState,useRef,useCallback,useEffect,useLayoutEffect,useId}=globalThis.settingsFixtureHooks';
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
    return render(form,()=>SubjectForm({subject:data.subject,shelf,onSaved:acceptSubject,onRefresh:refresh}));
  };
  const tree = () => elements(renderForm());
  const goal = () => tree().find(node=>node.type==='textarea');
  const level = () => tree().find(node=>node.type==='input');
  const saveButton = () => tree().find(node=>node.props.type==='submit');
  const submit = () => renderForm().props.onSubmit({preventDefault(){}});
  return {
    renderBook,tree,goal,level,saveButton,submit,release,patches,
    editWithB:()=>{server={...server,revision:3,instructions:'Goal B'};},
    server:()=>server,
  };
}

const flush = () => new Promise(resolve=>setImmediate(resolve));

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

test('settings review a newer PATCH response and save only edits made while waiting',async t=>{
  const ui = await setup(t,true);
  ui.goal().props.onChange({target:{value:'Goal A'}});
  ui.submit();
  assert.deepEqual(ui.patches,[{revision:1,instructions:'Goal A'}]);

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
  assert.equal(ui.server().instructions,'Goal B');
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
  assert.equal(ui.server().instructions,'Goal B');
  assert.equal(ui.level().props.value,'Level A');
});

test('notebook settings have no listening knob, even for a cached response from the button candidate', async t => {
  const subject = {id:'sub_00000000000000000001', title:'Deutsch', status:'active', revision:4, instructions:'Học tiếng Đức'};
  t.mock.method(globalThis, 'fetch', async () => assert.fail('opening settings must not write'));
  for (const learner of [null, 'other-owner']) {
    const tree = elements(SubjectSettings({
      subject, shelf:{learner}, canEdit:true, canDelete:true, canManage:false,
      listeningCompetency:'available', onSaved(){}, onRefresh:async () => {}, onClose(){}, onDeleted(){},
    }));
    assert.deepEqual(tree.filter(node => typeof node.type === 'function').map(node => node.type.name).sort(),
      ['DeleteNotebook', 'NotebookSettings', 'SubjectForm']);
    assert.ok(tree.every(node => !('listeningCompetency' in node.props) && !/Nghe hiểu/.test(JSON.stringify(node.props.children ?? ''))));
  }
});
