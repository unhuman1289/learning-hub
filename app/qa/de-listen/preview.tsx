'use client';

import { useReducer, useRef, useState } from 'react';
import { initialPreview, previewReducer, type PreviewFixture } from '../../../lib/qa/de-listen-fixture';

const button = 'notebook-button notebook-choice focus-visible:outline-2 focus-visible:outline-offset-2';

export type AudioPath = '/api/qa/de-listen/audio/' | '/api/qa/zh-listen/audio/';

export function Preview({
  item, audioPath = '/api/qa/de-listen/audio/', lang = 'de',
}: { item: PreviewFixture; audioPath?: AudioPath; lang?: 'de' | 'zh-CN' }) {
  const [state, dispatch] = useReducer(
    (state: typeof initialPreview, action: Parameters<typeof previewReducer>[1]) => previewReducer(state, action, item),
    initialPreview,
  );
  const [voice, setVoice] = useState<'f' | 'm'>('f');
  const [error, setError] = useState(false);
  const audio = useRef<HTMLAudioElement>(null);

  function play(slow: boolean) {
    const player = audio.current;
    if (!player) return;
    setError(false);
    player.playbackRate = slow ? 0.8 : 1;
    player.preservesPitch = true;
    void player.play().then(() => {
      if (slow && audio.current === player) dispatch({ type: 'slow' });
    }, () => {
      if (audio.current === player) setError(true);
    });
  }

  return <>
    <div role="group" aria-label="Giọng đọc" className="flex flex-wrap gap-2">
      {(['f', 'm'] as const).map(v => <button key={v} type="button" className={button} aria-pressed={voice === v}
        onClick={() => { audio.current?.pause(); setVoice(v); setError(false); }}>
        {v === 'f' ? 'Giọng nữ' : 'Giọng nam'}
      </button>)}
    </div>
    <audio key={voice} ref={audio} src={audioPath + voice} preload="none" controls
      className="w-full" aria-label="Âm thanh câu nghe" onEnded={() => dispatch({ type: 'played' })}
      onError={() => setError(true)} />
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={button} onClick={() => play(false)}>Phát âm thanh</button>
      <button type="button" className={button} onClick={() => play(true)}>Nghe chậm</button>
      <span role="status">Đã nghe {state.plays} lượt</span>
    </div>
    {error && <p role="status">Chưa phát được âm thanh.</p>}
    <fieldset className="grid gap-1">
      <legend>{item.prompt}</legend>
      {item.choices.map(choice => <label key={choice.id} className="flex min-h-11 items-center gap-2" lang={lang}>
        <input type="radio" name={lang === 'de' ? 'qa-de-listen-choice' : 'qa-zh-listen-choice'} checked={state.choice === choice.id}
          onChange={() => dispatch({ type: 'choose', choice: choice.id })} />
        {choice.text}
      </label>)}
    </fieldset>
    <div className="flex flex-wrap gap-2">
      <button type="button" className={button} disabled={!state.choice} onClick={() => dispatch({ type: 'check' })}>Kiểm tra</button>
      {state.hints < item.hints.length && <button type="button" className={button}
        onClick={() => dispatch({ type: 'hint' })}>Gợi ý</button>}
    </div>
    {item.hints.slice(0, state.hints).map(hint => <p key={hint}>{hint}</p>)}
    {state.checked && <>
      <p role="status">{state.choice === item.key ? 'Đúng rồi.' : 'Chưa đúng.'} {item.solution}</p>
      <details>
        <summary className="cursor-pointer">Lời thoại</summary>
        <p lang={lang}>{item.line}</p>
      </details>
    </>}
  </>;
}
