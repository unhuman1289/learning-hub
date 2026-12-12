import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import http from 'node:http';
import test from 'node:test';
import {build} from 'esbuild';
import {Miniflare} from 'miniflare';
import {wavBytes} from '../lib/speaking/audio-clip.ts';

const config=readFileSync(new URL('../wrangler.jsonc',import.meta.url),'utf8');
const compatibilityDate=/"compatibility_date":\s*"([^"]+)"/.exec(config)[1];
const worker=`
import {callAudioFeedback,checkClip,segmentsFit} from './lib/speaking/audio-feedback.ts';
import {AUDIO_PACKET_TYPE,MAX_CLIP_SEGMENTS,MAX_WAV_BYTES,readAudioPacket} from './lib/speaking/audio-packet.ts';
export default { async fetch(request) {
  const sink=new URL(request.url).searchParams.get('sink');
  const network=globalThis.fetch;
  globalThis.fetch=(url,init)=>{
    if (url!=='https://api.openai.com/v1/responses') throw new Error('Unexpected endpoint');
    return network(sink,init);
  };
  const run=async()=>{
    const segments=Array.from({length:MAX_CLIP_SEGMENTS},(_,i)=>[i*39,i*39,i*39]);
    const timing=new TextEncoder().encode(JSON.stringify({requestId:crypto.randomUUID(),callMs:300000,segments}));
    const header=new DataView(new ArrayBuffer(8));
    header.setUint32(0,timing.length);
    header.setUint32(4,MAX_WAV_BYTES);
    const wavHeader=Uint8Array.from(${JSON.stringify([...wavBytes(new Int16Array(300*16000)).subarray(0,44)])});
    const chunk=new Uint8Array(65_536);
    new Int16Array(chunk.buffer).fill(4000);
    let remaining=MAX_WAV_BYTES-44;
    const upload=new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(header.buffer));
        controller.enqueue(timing);
        controller.enqueue(wavHeader);
      },
      pull(controller) {
        const size=Math.min(remaining,chunk.length);
        controller.enqueue(chunk.subarray(0,size));
        remaining-=size;
        if (!remaining) controller.close();
      },
    });
    const packet=await readAudioPacket(new Request('https://fixture.invalid',{method:'POST',
      headers:{'Content-Type':AUDIO_PACKET_TYPE},body:upload}));
    const check=checkClip(packet.wav);
    if (check?.ms!==300000 || !segmentsFit(packet.metadata,check.ms,300000)) throw new Error('Invalid full clip');
    try { return await callAudioFeedback('synthetic', 'de-DE', packet.wav, packet.metadata, check.ms, request.signal); }
    finally { packet.wav.fill(0); }
  };
  try { return Response.json(await Promise.all([run(),run()])); }
  finally { globalThis.fetch=network; }
}};`;

test('workerd sends two concurrent five-minute clips with fixed-length JSON and exact audio',async t=>{
  const received=[];
  let release;
  const both=new Promise(resolve=>{release=resolve;});
  const server=http.createServer(async(request,response)=>{
    const chunks=[];
    for await (const chunk of request) chunks.push(chunk);
    const bytes=Buffer.concat(chunks);
    received.push({body:JSON.parse(bytes.toString('utf8')),bytes:bytes.length,length:request.headers['content-length']});
    if (received.length===2) release();
    await both;
    response.setHeader('content-type','application/json');
    response.end(JSON.stringify({status:'completed',output:[{type:'message',content:[{type:'output_text',
      text:JSON.stringify({speaker:'partner_only',status:'no_learner_speech',summary:'',notes:[]})}]}]}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{release();server.closeAllConnections();server.close();});
  const bundle=await build({stdin:{contents:worker,resolveDir:new URL('..',import.meta.url).pathname,loader:'ts'},
    bundle:true,format:'esm',write:false,platform:'neutral',mainFields:['module','main']});
  const mf=new Miniflare({modules:true,compatibilityDate,compatibilityFlags:['nodejs_compat'],script:bundle.outputFiles[0].text});
  t.after(()=>mf.dispose());
  const response=await mf.dispatchFetch('http://worker.invalid/?sink='+encodeURIComponent('http://127.0.0.1:'+server.address().port),
    {signal:AbortSignal.timeout(10_000)});
  assert.deepEqual((await response.json()).map(value=>[value.kind,value.status]),[['abstain',200],['abstain',200]]);
  const expected='data:audio/wav;base64,'+Buffer.from(wavBytes(new Int16Array(300*16000).fill(4000))).toString('base64');
  for (const {body,bytes,length} of received) {
    assert.equal(Number(length),bytes);
    assert.ok(bytes<13_100_000,bytes);
    assert.equal(body.store,false);
    assert.ok(body.input[1].content[0].audio_url===expected,'audio bytes survive every base64 chunk boundary');
    assert.match(body.input[1].content[1].text,/\n292500,292500,292500\n/);
  }
});
