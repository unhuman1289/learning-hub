import assert from 'node:assert/strict';
import test from 'node:test';
import {readAudioPacket} from '../lib/speaking/audio-packet.ts';
import {ClipRecorder} from '../lib/speaking/audio-clip.ts';
import {checkClip,segmentsFit} from '../lib/speaking/audio-feedback.ts';
import {classifyFrames,tonality} from './e2e/clip-frames.mjs';

// The e2e spec's frame check (tests/e2e/clip-frames.mjs) must ignore the learner's tone cut short at a block edge
// and still find every Bột frame. Synthetic 16 kHz PCM16 tones only.
const tone=(length,hz,amplitude,phase=0)=>Array.from({length},(_,i)=>Math.round(amplitude*32767*Math.sin(2*Math.PI*hz*(i+phase)/16000)));
const frame=parts=>{const samples=new Int16Array(320);let at=0;for (const part of parts) for (const value of part) samples[at++]=value;return samples;};

test('a learner tone cut to a few samples at a block edge is never a Bột frame',()=>{
  for (let n=1;n<40;n++) for (let phase=0;phase<80;phase+=3) for (const lead of [0,320-n]) {
    const samples=frame([new Array(lead).fill(0),tone(n,200,0.2,phase)]);
    assert.ok(tonality(samples,0,320,1000)<0.25,`n=${n} phase=${phase} lead=${lead}`);
    assert.equal(classifyFrames(samples).bot,0,`n=${n} phase=${phase} lead=${lead}`);
  }
});

test('a learner tone with a phase jump between two kept blocks is not a Bột frame',()=>{
  for (let cut=1;cut<320;cut+=7) for (let jump=1;jump<80;jump+=11) {
    const samples=frame([tone(cut,200,0.2),tone(320-cut,200,0.2,cut+jump)]);
    assert.equal(classifyFrames(samples).bot,0,`cut=${cut} jump=${jump}`);
  }
});

test('Bột is found alone, partly silent, and mixed with the learner',()=>{
  assert.equal(classifyFrames(frame([tone(320,1000,0.3)])).bot,1);
  assert.equal(classifyFrames(frame([new Array(200).fill(0),tone(120,1000,0.3)])).bot,1);
  assert.equal(classifyFrames(frame([tone(160,200,0.2),tone(160,1000,0.3)])).bot,1);
  const mixed=tone(320,200,0.2).map((value,i)=>value+tone(320,1000,0.3)[i]);
  assert.equal(classifyFrames(frame([mixed])).bot,1);
  assert.equal(classifyFrames(frame([tone(320,200,0.2)])).learner,1);
});

/** Feeds a ClipRecorder like the e2e fake microphone: 4096-sample 48 kHz blocks; Bột for blocks [from,to). */
async function record({gate}) {
  const clip=new ClipRecorder();
  let phase=0;
  for (let index=0;index<200;index++) {
    const bot=index>=40 && index<75;
    const speaking=index%16<12;
    const block=new Float32Array(4096);
    for (let i=0;i<4096;i++,phase++) block[i]=bot ? 0.3*Math.sin(2*Math.PI*1000*phase/48000)
      : speaking ? 0.2*Math.sin(2*Math.PI*200*phase/48000) : 0;
    if (gate && bot) clip.skipBlock('echo');
    else clip.push(block,48000,null,(index+1)*4096/48);
  }
  const wav=(await decoded(clip.take(crypto.randomUUID(),200*4096/48))).wav;
  return classifyFrames(new Int16Array(wav.buffer.slice(wav.byteOffset+44,wav.byteOffset+wav.length)));
}

test('negative control: the same check finds Bột in a clip recorded without the gate, none with it',async()=>{
  const gated=await record({gate:true}), open=await record({gate:false});
  assert.equal(gated.bot,0,'gated '+gated.firstBot.join(','));
  assert.ok(gated.learner>200,'learner frames '+gated.learner);
  assert.ok(open.bot>100,'ungated Bột frames '+open.bot);
});

/**
 * The echo boundary through the real ClipRecorder, 48 kHz blocks of ~85 ms. Bột (1 kHz) is audible to the page for
 * blocks [10,40); its delayed echo keeps reaching the mic for `echo` more blocks with no gap; then `pause` quiet blocks;
 * then the learner says the very same "words" (the same 1 kHz tone) for 40 blocks.
 */
async function boundary({echo,pause,learnerBlocks=40,localGap=false}) {
  const clip=new ClipRecorder();
  let phase=0;
  for (let index=0;index<40+echo+pause+learnerBlocks;index++) {
    const audible=index>=10 && index<40;
    const delayed=index>=40 && index<40+echo;
    const learner=index>=40+echo+pause;
    const block=new Float32Array(4096);
    for (let i=0;i<4096;i++,phase++) block[i]=audible || delayed || learner ? 0.3*Math.sin(2*Math.PI*1000*phase/48000) : 0;
    if (audible) clip.skipBlock('echo');
    else if (localGap && index===40) clip.skipBlock('local');
    else clip.push(block,48000,index>=10 ? Math.max(0,(index-39)*4096/48) : null,(index+1)*4096/48);
  }
  const taken=clip.take(crypto.randomUUID(),(40+echo+pause+learnerBlocks)*4096/48);
  if (!taken) return null;
  const {wav,metadata}=await decoded(taken);
  return {...classifyFrames(new Int16Array(wav.buffer.slice(wav.byteOffset+44,wav.byteOffset+wav.length))),segments:metadata.segments};
}

test('a delayed echo that runs on from Bột is never kept, while the learner saying the same words after a pause is',async()=>{
  for (const echo of [3,5,8,12,24]) for (const pause of [1,2,6]) {
    const result=await boundary({echo,pause});
    assert.ok(result,`echo=${echo} pause=${pause}: the learner's phrase is offered`);
    // Every kept 1 kHz frame is the learner's: 40 blocks ≈ 3.4 s ≈ 170 frames, and nothing of the echo before it.
    assert.ok(result.bot>=160 && result.bot<=172,`echo=${echo} pause=${pause}: ${result.bot} frames`);
    assert.equal(result.segments.length,1,`echo=${echo} pause=${pause}: one phrase`);
    assert.equal(result.segments[0][2],Math.round((echo+pause)*4096/48),'timing of the learner phrase after Bột');
  }
  // Echo only, learner silent: nothing to offer.
  assert.equal(await boundary({echo:24,pause:20,learnerBlocks:0}),null);
  assert.equal(await boundary({echo:40,pause:0,learnerBlocks:0,localGap:true}),null);
});

test('all five learner turns survive local gaps with speech starting 40 ms after reopening the mic',async()=>{
  const recorder=new ClipRecorder();
  const rate=48000, size=4096, turnBlocks=62, muteBlocks=40;
  const blockMs=size/rate*1000;
  let at=0;
  for (let turn=0;turn<5;turn++) {
    if (turn) for (let gap=0;gap<muteBlocks;gap++) {
      recorder.skipBlock('local');
      at+=blockMs;
    }
    for (let block=0;block<turnBlocks;block++) {
      const input=Float32Array.from({length:size},(_,i)=>{
        const time=(block*size+i)/rate*1000;
        return time<40 || (time-40)%225>=165 ? 0 : 0.2*Math.sin(2*Math.PI*200*i/rate);
      });
      at+=blockMs;
      recorder.push(input,rate,null,at);
    }
  }
  const {metadata,wav}=await decoded(recorder.take(crypto.randomUUID(),at));
  const {ms}=checkClip(wav);
  assert.ok(segmentsFit(metadata,ms,300_000));
  assert.ok(ms>=25_000);
  assert.deepEqual(metadata.segments.map(([,callAt,partner])=>[callAt,partner]),
    Array.from({length:5},(_,turn)=>[Math.round(turn*(turnBlocks+muteBlocks)*blockMs),null]));
});

function decoded(blob) {
  return readAudioPacket(new Request('https://fixture.test',{method:'POST',body:blob}));
}
