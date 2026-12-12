// Frame analysis of the trial-feedback clip in the e2e spec: which 20 ms frames of a 16 kHz clip carry the fake
// Bột tone (1 kHz) and which carry only the fake learner tone (200 Hz). Unit-tested in tests/speaking-clip-frames.test.mjs.

/** Goertzel power of one frequency in a frame of 16 kHz samples. */
export function power(samples,from,length,hz) {
  const k=2*Math.cos(2*Math.PI*hz/16000);
  let a=0,b=0;
  for (let i=from;i<from+length;i++) {const c=samples[i]+k*a-b;b=a;a=c;}
  return a*a+b*b-k*a*b;
}

/**
 * Share of a frame's energy that is a steady tone at `hz`: 1 for a frame that is that tone throughout, m/length for
 * one that is the tone for m samples and silent otherwise. A few samples of the learner's tone at a block edge spread
 * over every frequency (an abrupt step), so a raw 1 kHz power threshold called them Bột. For any n nonzero samples
 * this ratio is at most 2n/length (Cauchy–Schwarz), so a 14-sample edge stays below 0.09, while a frame that is Bột
 * for more than a quarter of it on its own is above 0.25.
 */
export function tonality(samples,from,length,hz) {
  let energy=0;
  for (let i=from;i<from+length;i++) energy+=samples[i]*samples[i];
  return energy>0 ? power(samples,from,length,hz)/(energy*length/2) : 0;
}

/**
 * Counts the 20 ms frames of a 16 kHz clip that carry the 1 kHz tone and those that carry only the learner (200 Hz).
 * The 1 kHz frames are split by level: `botLoud` at Bột's 0.3 (or louder), `botQuiet` at the learner's 0.2 when the
 * e2e learner says Bột's very same "words"; a frame only partly filled reads as quieter, never as louder.
 */
export function classifyFrames(samples) {
  let bot=0,botLoud=0,botQuiet=0,learner=0;
  const firstBot=[];
  for (let at=0;at+320<=samples.length;at+=320) {
    const high=tonality(samples,at,320,1000), low=tonality(samples,at,320,200);
    if (high>0.25 && high>low) {
      bot++;
      let energy=0;
      for (let i=at;i<at+320;i++) energy+=samples[i]*samples[i];
      // RMS of a full-scale sine is amplitude/√2: 0.3 → ~6950, 0.2 → ~4630 in PCM16.
      if (Math.sqrt(energy/320)>5800) {botLoud++;if (firstBot.length<3) firstBot.push(at);}
      else botQuiet++;
    }
    else if (low>0.25 && low>high*10) learner++;
  }
  return {bot,botLoud,botQuiet,learner,firstBot};
}
