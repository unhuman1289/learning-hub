// Only for tests already dispatching synthetic playback events. Native WAV cases never install this.
export function simulatePlayer(node, counter) {
  let ended = false;
  let paused = true;
  if (counter) window[counter] = 0;
  Object.defineProperties(node, {
    ended: { configurable: true, get: () => ended },
    paused: { configurable: true, get: () => paused },
    readyState: { configurable: true, get: () => HTMLMediaElement.HAVE_ENOUGH_DATA },
  });
  node.addEventListener('ended', () => { ended = paused = true; }, true);
  node.pause = () => { paused = true; };
  node.play = async () => {
    if (counter) window[counter]++;
    ended = paused = false;
    node.dispatchEvent(new Event('playing'));
  };
}
