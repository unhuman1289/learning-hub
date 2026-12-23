import { audioVariant } from '../audio/hash.mjs';

import {audioTarget,allowedAudioTarget,planAudioPackages} from '../audio/lesson-destination.ts';
import {lessonAudioVariant,plannedAudioLessonId} from '../audio/lesson-key.mjs';

export async function uploadPlanAudio(hub, lease, context, result, render, uploaded = new Set()) {
  for (const {lesson,target:destination} of planAudioPackages(result)) {
    if (!lesson?.items.some(item=>item.audio)) continue;
    const target=context.audioLessonKeys?audioTarget.parse(destination):undefined;
    if(target&&!allowedAudioTarget(context,target))throw Error('audio not authorized for lesson');
    const lessonId=target&&await plannedAudioLessonId(context.jobId,target);
    for (const { audio } of lesson.items) {
      const pair = audio && context.tts?.voices[audio.lang];
      if (!pair) continue;
      for (const variant of ['f', 'm']) {
        const { hash, voices } = await (lessonId?lessonAudioVariant(lessonId,audio,pair,variant):audioVariant(audio,pair,variant));
        if (uploaded.has(hash)) continue;
        const bytes = await render(audio, voices);
        const spec = Buffer.from(JSON.stringify({ audio, variant,...(target?{target}:{}) }), 'utf8').toString('base64');
        await hub.putBinary(lease, hash, bytes, spec);
        uploaded.add(hash);
      }
    }
  }
}
