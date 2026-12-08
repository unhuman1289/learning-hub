import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { WebSocketServer } from 'ws';

const compatibilityDate = /"compatibility_date":\s*"([^"]+)"/.exec(
  readFileSync(new URL('../wrangler.jsonc',import.meta.url),'utf8'))[1];
const worker = `
import { speech } from './build/openai-tts.ts';
import { OPENAI_REALTIME_VOICE_PREFIX } from './lib/audio/openai-voices.ts';
export default { async fetch(request) {
  const local=new URL(request.url);
  const target=local.searchParams.get('target');
  const locale=local.searchParams.get('locale');
  const rate=Number(local.searchParams.get('rate'));
  const line={speaker:'a',text:locale==='de-DE'?'Guten Tag.':'你好。'};
  const signal=AbortSignal.timeout(3000);
  try {
    const pcm=await speech({lang:locale,rate,lines:[line]},line,OPENAI_REALTIME_VOICE_PREFIX+'marin','synthetic',
      (url,init)=>fetch(target+'?'+new URL(url).searchParams,init),signal,{path:'/synthetic',variant:'f'});
    return Response.json([...pcm]);
  } catch (error) {
    return Response.json({code:error.message},{status:502});
  }
}};
`;

test('workerd uses a Realtime websocket for synthetic German and Mandarin and refuses redirects',async t=>{
  const hits=[];
  const server=http.createServer((request,response)=>{
    hits.push(request.url);
    response.writeHead(307,{Location:'/never'});
    response.end();
  });
  const wss=new WebSocketServer({noServer:true});
  server.on('upgrade',(request,socket,head)=>{
    hits.push(request.url);
    assert.equal(request.headers.authorization,'Bearer synthetic');
    if (request.url.startsWith('/redirect')) {
      socket.end('HTTP/1.1 307 Temporary Redirect\r\nLocation: /never\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(request,socket,head,ws=>{
      const send = payload => ws.send(JSON.stringify(payload));
      send({type:'session.created',event_id:'created'});
      ws.on('message', raw=>{
        const msg=JSON.parse(String(raw));
        if (msg.type==='session.update') {
          assert.equal(msg.session.audio.output.format.rate,24000);
          assert.ok([0.8,1].includes(msg.session.audio.output.speed));
          send({type:'session.updated',event_id:'updated',session:msg.session});
          return;
        }
        assert.equal(msg.type,'response.create');
        assert.equal(msg.response.conversation,'none');
        const text=msg.response.input[0].content[0].text;
        assert.ok(['Guten Tag.','你好。'].includes(text));
        const stream={response_id:'synthetic-response',item_id:'synthetic-item',output_index:0,content_index:0};
        send({type:'response.created',response:{id:stream.response_id}});
        send({type:'response.output_audio.delta',delta:'AQI=',event_id:'chunk-1',...stream});
        send({type:'response.output_audio.delta',delta:'AwQ=',event_id:'chunk-2',...stream});
        send({type:'response.output_audio.done',...stream});
        send({type:'response.output_audio_transcript.done',transcript:text,...stream});
        send({type:'response.done',response:{id:stream.response_id,status:'completed'}});
      });
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{wss.close();server.close();});
  const bundle=await build({stdin:{contents:worker,resolveDir:new URL('..',import.meta.url).pathname,loader:'ts'},
    bundle:true,format:'esm',write:false,platform:'neutral',mainFields:['module','main']});
  const mf=new Miniflare({modules:true,compatibilityDate,compatibilityFlags:['nodejs_compat'],script:bundle.outputFiles[0].text});
  t.after(()=>mf.dispose());
  const run = (locale,rate,path) => mf.dispatchFetch('http://worker.invalid/?'+new URLSearchParams({
    locale,rate,target:'http://127.0.0.1:'+server.address().port+path,
  }));
  for (const [locale,rate] of [['de-DE',1],['zh-CN',0.8]]) {
    const response=await run(locale,rate,'/realtime');
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),[1,2,3,4]);
  }
  assert.ok(hits.every(hit=>hit==='/realtime?model=gpt-realtime-2.1-mini'));
  const redirect=await run('de-DE',1,'/redirect');
  assert.equal(redirect.status,502);
  assert.ok(!hits.some(hit=>hit.startsWith('/never')));
});
