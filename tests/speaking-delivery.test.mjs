// Acceptance for "Cách nói": the delivery numbers come from the microphone signal, not from the transcript. Every
// signal here is synthetic and deterministic (generated tones with a syllable envelope); nothing touches a real mic.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DeliveryMeter,canMeasure,deliveryRemark,deliverySummary,frameFeatures,minSpeechMs,summarizeDelivery} from '../lib/speaking/delivery.ts';

const rate=48_000;
const window=2048;

/**
 * A call script: Bột's turns (the meter is told to skip them, as the page does while Bột is audible) and the learner's
 * phrases, each a harmonic voice with a linear pitch glide and a syllable envelope. Between them: a quiet room.
 */
function script({latency,gap,glide,syllables,turns=4,phrases=2,phraseMs=1800,botVoice=false}) {
  const parts=[];
  let t=0;
  for (let turn=0;turn<turns;turn++) {
    parts.push({kind:'bot',from:t,to:t+2000});t+=2000+latency;
    for (let p=0;p<phrases;p++) {
      parts.push({kind:'voice',from:t,to:t+phraseMs,glide,syllables});
      t+=phraseMs+(p<phrases-1 ? gap : 0);
    }
    t+=300;
  }
  return {parts,end:t,botVoice};
}

let seed=1;
const noise=()=>((seed=(seed*1664525+1013904223)>>>0)/2**32-0.5);

function phase(glide,tau,length) {
  // Integral of the pitch from the start of the phrase, in cycles (closed form for flat + linear).
  const over=glide.over ?? length, start=length-over, s=tau/1000;
  if (tau<=start) return glide.from*s;
  const flat=glide.from*start/1000, u=(tau-start)/1000, slope=(glide.to-glide.from)/(over/1000);
  return flat+glide.from*u+slope*u*u/2;
}
function sampleAt(signal,ms) {
  let value=noise()*2e-4;
  for (const part of signal.parts) {
    if (ms<part.from || ms>=part.to) continue;
    if (part.kind==='bot' && !signal.botVoice) continue;
    const glide=part.kind==='bot' ? {from:120,to:120} : part.glide;
    const syllables=part.kind==='bot' ? 4 : part.syllables;
    const tau=ms-part.from, length=part.to-part.from;
    const cycles=phase(glide,tau,length);
    const envelope=0.15+0.85*Math.abs(Math.sin(Math.PI*syllables*tau/1000));
    const edge=Math.min(1,tau/30,(length-tau)/30);
    let voice=0;
    for (let k=1;k<=4;k++) voice+=Math.sin(2*Math.PI*k*cycles)/k;
    value+=0.25*envelope*edge*voice;
  }
  return value;
}
const analyserFor=(signal,clock,make=sampleAt)=>({fftSize:window,getFloatTimeDomainData(buffer){
  for (let i=0;i<buffer.length;i++) buffer[i]=make(signal,clock.now-(buffer.length-1-i)*1000/rate);
}});

/** Runs the page's meter over a script every 40 ms, skipping while Bột is audible exactly as the call loop does. */
function measure(signal,make) {
  const clock={now:0};
  const meter=new DeliveryMeter();
  meter.attach(analyserFor(signal,clock,make),rate);
  for (clock.now=0;clock.now<signal.end;clock.now+=40) {
    const botSpeaking=signal.parts.some(part=>part.kind==='bot' && clock.now>=part.from && clock.now<part.to);
    meter.sample(clock.now,botSpeaking);
  }
  return meter.summary();
}

// The same words, said two ways. The transcript would be identical; the meter never sees it.
const fluent=script({latency:500,gap:300,glide:{from:220,to:160},syllables:5});
const hesitant=script({latency:2000,gap:1500,glide:{from:150,to:190,over:400},syllables:3});

test('pitch per frame is found on clean synthetic voices and not on noise or silence',()=>{
  for (const f0 of [90,120,180,220,300]) {
    const samples=Float32Array.from({length:window},(_,i)=>{let v=0;for (let k=1;k<=4;k++) v+=Math.sin(2*Math.PI*k*f0*i/rate)/k;return 0.2*v;});
    const found=frameFeatures(samples,rate).f0;
    assert.ok(Math.abs(found-f0)<f0*0.02,`${f0} Hz read as ${found}`);
  }
  seed=7;
  assert.equal(frameFeatures(Float32Array.from({length:window},()=>noise()*0.6),rate).f0,0,'white noise has no pitch');
  assert.equal(frameFeatures(new Float32Array(window),rate).f0,0,'silence has no pitch');
});

test('identical words with a different rhythm and pitch contour give different, correct observations',()=>{
  seed=1;
  const a=measure(fluent);
  seed=1;
  const b=measure(hesitant);
  assert.equal(deliverySummary.safeParse(a).success,true);
  assert.equal(deliverySummary.safeParse(b).success,true);
  if (process.env.SHOW) console.log(JSON.stringify({fluent:a,hesitant:b}));
  assert.equal(a.enough,true);assert.equal(b.enough,true);
  assert.equal(a.turns,4);assert.equal(b.turns,4);
  // Rhythm: answer latency and pauses inside a turn.
  assert.ok(Math.abs(a.latencyMs-500)<=120,'fluent latency '+a.latencyMs);
  assert.ok(Math.abs(b.latencyMs-2000)<=120,'hesitant latency '+b.latencyMs);
  assert.deepEqual([a.pauses,a.longestPauseMs],[0,null],'300 ms breaths are not pauses');
  assert.equal(b.pauses,4);
  assert.ok(Math.abs(b.longestPauseMs-1500)<=120,'longest pause '+b.longestPauseMs);
  // Pitch: a 220→160 Hz glide spans about 5.5 semitones; the mostly flat voice much less.
  assert.ok(a.pitchRangeSt>=4 && a.pitchRangeSt<=6.5,'fluent range '+a.pitchRangeSt);
  assert.ok(b.pitchRangeSt<a.pitchRangeSt-2,'hesitant range '+b.pitchRangeSt);
  // Phrase ends: falling before each turn's end vs rising at every phrase end.
  assert.deepEqual(a.ends,{fall:4,rise:0,level:0});
  assert.deepEqual(b.ends,{fall:0,rise:8,level:0});
  // Syllable estimate follows the envelope (5/s vs 3/s), within the estimate's tolerance.
  assert.ok(Math.abs(a.syllablesPerSecond-5)<=1,'fluent rate '+a.syllablesPerSecond);
  assert.ok(Math.abs(b.syllablesPerSecond-3)<=1,'hesitant rate '+b.syllablesPerSecond);
  // Deterministic: the same signal always gives the same numbers.
  seed=1;
  assert.deepEqual(measure(fluent),a);
});

test('Bột playback during skipped frames is never read as the learner',()=>{
  seed=1;
  const quiet=measure(fluent);
  seed=1;
  const loud=measure({...fluent,botVoice:true});
  assert.deepEqual(loud,quiet);
  // Even with the skip flag wrongly off, frames marked skip in the summary input are ignored.
  const frames=[];
  for (let t=0;t<20_000;t+=40) frames.push({t,db:-20,f0:150,skip:true});
  assert.equal(summarizeDelivery(frames).speechMs,0);
});

test('silence, steady noise, clicks and too little speech give no delivery claims',()=>{
  const none=summary=>{
    assert.equal(summary.enough,false);
    for (const key of ['latencyMs','longestPauseMs','pitchRangeSt','ends','syllablesPerSecond']) assert.equal(summary[key],null,key);
    assert.equal(summary.pauses,0);
    assert.equal(deliverySummary.safeParse(summary).success,true);
  };
  const silent={parts:[],end:30_000};
  seed=3;none(measure(silent));
  // Loud broadband noise (a fan, traffic) in bursts where speech would be: loud but unvoiced.
  seed=5;
  const noisy=measure(fluent,(signal,ms)=>signal.parts.some(p=>p.kind==='voice' && ms>=p.from && ms<p.to) ? noise()*0.8 : noise()*2e-4);
  none(noisy);
  assert.ok(noisy.speechMs<1000,'noise counted as speech: '+noisy.speechMs);
  // Clicks: 20 ms spikes every second.
  seed=9;
  none(measure(silent,(_signal,ms)=>(ms%1000)<20 ? 0.8 : noise()*2e-4));
  // A real voice, but only 3.6 s of it.
  seed=1;
  const short=measure(script({latency:500,gap:300,glide:{from:220,to:160},syllables:5,turns:1}));
  none(short);
  assert.ok(short.speechMs>3000 && short.speechMs<minSpeechMs);
});

test('the server accepts only bounded, self-consistent summaries without any text or audio',()=>{
  seed=1;
  const good=measure(fluent);
  assert.equal(deliverySummary.safeParse(good).success,true);
  for (const [why,value] of [
    ['enough with too little speech',{...good,speechMs:minSpeechMs-1}],
    ['claims without enough audio',{...good,enough:false,speechMs:2000}],
    ['pauses without a longest pause',{...good,pauses:2,longestPauseMs:null}],
    ['a transcript smuggled in',{...good,transcript:'Guten Tag'}],
    ['raw samples smuggled in',{...good,samples:[0.1,0.2]}],
    ['out-of-range pitch',{...good,pitchRangeSt:80}],
    ['fractional count',{...good,turns:1.5}],
  ]) assert.equal(deliverySummary.safeParse(value).success,false,why);
});

test('noise mixed with short voiced patches, steady hum and stalled sampling do not establish fluency',()=>{
  const frames=Array.from({length:500},(_,i)=>({t:i*40,skip:false,
    db:i%100<20 ? -75 : -20, f0:i%100<20 ? 0 : 160}));
  assert.equal(summarizeDelivery(frames).enough,false,'stationary tonal bursts');
  assert.equal(summarizeDelivery(frames.map((frame,i)=>({...frame,f0:i%100<65 ? 0 : 160}))).enough,false,'mostly unvoiced noise');
  const sparse=frames.slice(0,40).map((frame,i)=>({...frame,t:i*900}));
  assert.equal(summarizeDelivery(sparse).enough,false,'missing frames cannot create seconds of speech');
});

test('the meter keeps nothing after summary and reports nothing without a real analyser',()=>{
  assert.equal(canMeasure({},48_000),false);
  assert.equal(canMeasure({getFloatTimeDomainData(){}},undefined),false);
  const meter=new DeliveryMeter();
  meter.sample(0,false);
  assert.equal(meter.summary(),null,'no analyser: no numbers rather than zeros');
  seed=1;
  const clock={now:0};
  meter.attach(analyserFor(fluent,clock),rate);
  for (clock.now=0;clock.now<fluent.end;clock.now+=40) meter.sample(clock.now,false);
  assert.equal(meter.summary().enough,true);
  assert.equal(meter.summary(),null,'frames and analyser are forgotten after the summary');
});

test('reading before speaking changes response latency only, keeping within-turn measures and feedback',()=>{
  const spoken={gap:1200,glide:{from:215,to:160},syllables:4};
  // Both signals have identical speech. The second leaves four extra quiet seconds after Bột finishes.
  const signals=[400,4400].map(latency=>{
    seed=1;
    return measure(script({...spoken,latency}));
  });
  const [{latencyMs:quick,...first},{latencyMs:afterReading,...second}]=signals;
  assert.equal(first.enough,true);
  assert.equal(afterReading-quick,4000);
  assert.deepEqual(second,first);
  assert.equal(deliveryRemark(signals[0]),deliveryRemark(signals[1]));
  assert.doesNotMatch(deliveryRemark(signals[1]),/ngập ngừng|do dự/i);
});
