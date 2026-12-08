const rate = 24_000;
const bytesPerSecond = rate * 2;
const headerSize = 44;
export const MAX_AUDIO_BYTES = 1024 * 1024;
export const PCM_WAV_HEADER_BYTES = headerSize;
export const MAX_PCM_WAV_DURATION_MS = 120_000;
export const MAX_PCM_WAV_BYTES = headerSize + bytesPerSecond * MAX_PCM_WAV_DURATION_MS / 1_000;
const turnPause = bytesPerSecond * 0.4;

export function pcmWavDurationMs(bytes: ArrayBuffer) {
  const length = bytes.byteLength - headerSize;
  if (length <= 0 || length % 2 || bytes.byteLength > MAX_PCM_WAV_BYTES) return null;
  const view = new Uint8Array(bytes);
  if (!wavHeader(length).every((byte,index)=>byte===view[index])) return null;
  return Math.max(1,Math.round(length / bytesPerSecond * 1_000));
}

/** The Queue uses mono signed 16-bit little-endian PCM at 24 kHz. */
export function pcmWavBytes(turns: readonly Uint8Array[]) {
  return headerSize + turns.reduce((total, turn) => total + turn.length, 0) + turnPause * Math.max(0, turns.length - 1);
}

export function pcmWav(turns: Uint8Array[]): ArrayBuffer {
  const size = pcmWavBytes(turns);
  if (!turns.length || turns.some(turn => !turn.length || turn.length % 2) || size > MAX_PCM_WAV_BYTES)
    throw Error('OpenAI speech returned invalid or oversized PCM.');
  const bytes = new Uint8Array(size);
  bytes.set(wavHeader(size - headerSize));
  let offset = headerSize;
  for (const turn of turns) {
    bytes.set(turn, offset);
    offset += turn.length + turnPause;
  }
  return bytes.buffer;
}

function wavHeader(length: number) {
  const bytes = new Uint8Array(headerSize);
  const view = new DataView(bytes.buffer);
  const write = (offset: number, text: string) => bytes.set(new TextEncoder().encode(text), offset);
  write(0, 'RIFF'); view.setUint32(4, length + headerSize - 8, true);
  write(8, 'WAVEfmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, bytesPerSecond, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  write(36, 'data'); view.setUint32(40, length, true);
  return bytes;
}

