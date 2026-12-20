// The existing upload wire carries base64 JSON in X-Audio-Spec.
export const MAX_AUDIO_SPEC_HEADER_BYTES = 8192;
export const MAX_AUDIO_SPEC_BYTES = MAX_AUDIO_SPEC_HEADER_BYTES / 4 * 3;
export const MAX_SPEECH_TURN_TEXT_BYTES = 4096;
// At most this many billable output tokens per reserved Realtime request.
export const MAX_SPEECH_TURN_OUTPUT_TOKENS = 4096;

const utf8 = new TextEncoder();
export const listeningUtf8Bytes = (text: string) => utf8.encode(text).byteLength;
