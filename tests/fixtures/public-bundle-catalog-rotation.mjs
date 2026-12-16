import { publicBundles as base } from '../../lib/knowledge/public-bundle-catalog.ts';
const exemplar=base['python-control-flow-r1'];
function source(name,path,day){
  return {...exemplar,source:{...exemplar.source,title:name,url:'https://docs.python.org/3/tutorial/'+path+'.html',
    retrievedAt:'2026-12-'+day+'T12:08:03Z',versionLabel:name}};
}
export const publicBundles={
  ...base, 'python-numbers-r1':source('Fixture numbers','introduction','11'),
  'python-functions-r1':source('Fixture functions','controlflow-functions','12'),
  'python-classes-r1':source('Fixture classes','classes','13'),
  'python-numbers-r2':{...source('Fixture revised numbers','introduction','15'),rotationOnly:true},
  'ai-openai-agents-sdk-basics-r1':{...source('Fixture SDK basics','not-real','11'),topicKey:'ai',
    source:{...exemplar.source,url:'https://github.com/openai/openai-agents-python/releases/tag/v0.9.0',title:'Fixture SDK basics'}},
  'python-testing-r1':{...source('Fixture testing','testing','15'),topicKey:'python-testing',rotationOnly:true},
  'python-unreviewed-r1':{...source('Fixture unreviewed','never-adopt','15'),topicKey:'python-testing',rotationOnly:true},
};
