// Runs the real Live provider code inside workerd (production compatibility settings), rerouted to a local
// synthetic server. Node's fetch accepts options that the Worker runtime rejects before sending, so mocks alone
// cannot prove that a create or sideband request leaves the Worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { WebSocketServer } from 'ws';

const config=readFileSync(new URL('../wrangler.jsonc',import.meta.url),'utf8');
const compatibilityDate=/"compatibility_date":\s*"([^"]+)"/.exec(config)[1];

const worker=`import { liveProvider } from './lib/speaking/live.ts';
import { practiceTopic } from './lib/speaking/contracts.ts';
const offer='v=0\\r\\nm=audio 9 UDP/TLS/RTP/SAVPF 111\\r\\n';
export default { async fetch(request) {
  const local=new URL(request.url).searchParams.get('b');
  const out={}; const logs=[]; console.warn=(...args)=>logs.push(args);
  for (const path of ['/ok','/redirect','/fail']) {
    const provider=liveProvider('synthetic-not-a-key',(url,init)=>fetch(local+path+'?for='+encodeURIComponent(new URL(url).pathname),init));
    try { out['create'+path]={id:(await provider.create(practiceTopic('de-DE'),offer,AbortSignal.timeout(2000),'lh-voice-synthetic-1')).id}; }
    catch (error) { out['create'+path]={kind:error.kind,status:error.status??null,uncertain:error.uncertain}; }
    const socket=await provider.attach('fixture_session',AbortSignal.timeout(2000));
    if (socket) { socket.accept(); out['attach'+path]=await new Promise(resolve=>socket.addEventListener('message',event=>resolve(event.data))); socket.close(); }
    else out['attach'+path]=null;
  }
  return Response.json({out,logs});
}};`;

test('Live create and sideband leave the Worker, accept only 2xx/101 and never follow redirects',async t=>{
  const hits=[];
  const server=http.createServer((request,response)=>{
    let body='';
    request.on('data',chunk=>{body+=chunk;});
    request.on('end',()=>{
      hits.push({method:request.method,url:request.url,auth:request.headers.authorization,trace:request.headers['x-client-request-id']??null,store:body ? JSON.parse(body).session.store : null});
      if (request.url.startsWith('/redirect')) { response.writeHead(307,{Location:'https://synthetic.invalid/never'}); return response.end(); }
      if (request.url.startsWith('/fail') || request.url.includes('attach')) { response.writeHead(request.url.startsWith('/fail') ? 503 : 200); return response.end(); }
      response.writeHead(200,{'Content-Type':'application/json'});
      response.end(JSON.stringify({session:{id:'live_synthetic'},transport:{type:'webrtc',sdp:'v=0 synthetic answer sdp'}}));
    });
  });
  const sockets=new WebSocketServer({noServer:true});
  server.on('upgrade',(request,socket,head)=>{
    hits.push({method:'UPGRADE',url:request.url,auth:request.headers.authorization});
    if (!request.url.startsWith('/ok')) return socket.destroy();
    sockets.handleUpgrade(request,socket,head,ws=>ws.send(JSON.stringify({type:'session.started'})));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{sockets.close();server.close();});
  const bundle=await build({stdin:{contents:worker,resolveDir:new URL('..',import.meta.url).pathname,loader:'ts'},
    bundle:true,format:'esm',write:false,platform:'neutral',mainFields:['module','main']});
  const mf=new Miniflare({modules:true,compatibilityDate,compatibilityFlags:['nodejs_compat'],script:bundle.outputFiles[0].text});
  t.after(()=>mf.dispose());
  const {out,logs}=await (await mf.dispatchFetch('http://worker.invalid/?b='+encodeURIComponent('http://127.0.0.1:'+server.address().port))).json();

  assert.deepEqual(out,{
    'create/ok':{id:'live_synthetic'},'attach/ok':JSON.stringify({type:'session.started'}),
    'create/redirect':{kind:'http',status:307,uncertain:true},'attach/redirect':null,
    'create/fail':{kind:'http',status:503,uncertain:true},'attach/fail':null,
  });
  const creates=hits.filter(hit=>hit.method==='POST');
  assert.equal(creates.length,3,'every create must reach the network instead of failing inside the runtime');
  assert.ok(creates.every(hit=>hit.auth==='Bearer synthetic-not-a-key' && hit.trace==='lh-voice-synthetic-1' && hit.store===false));
  assert.ok(!hits.some(hit=>hit.url.includes('never')),'redirects are not followed');
  assert.ok(hits.some(hit=>hit.method==='UPGRADE' && hit.url.startsWith('/ok')));
  assert.doesNotMatch(JSON.stringify(logs),/synthetic-not-a-key|fixture_session|answer sdp/);
});
