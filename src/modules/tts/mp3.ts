import { Mp3Encoder } from '@breezystack/lamejs';
import { getWavSampleRate, WAV_HEADER_SIZE } from './audio-format';
import type { SpeechAudio } from './types';

const FRAME = 1152;
/** Yield periodically so Noteriv stays completely responsive while encoding long audiobooks. */
const BURST_MS = 30;

/** Convert WAV speech audio to MP3. Audio already in MP3 format is returned unchanged. */
export async function toMp3(audio: SpeechAudio): Promise<SpeechAudio> {
  if (audio.mimeType === 'audio/mpeg') return audio;

  const sampleRate = getWavSampleRate(audio.data);
  const samples = new Int16Array(audio.data.slice(WAV_HEADER_SIZE));
  const kbps = sampleRate > 24000 ? 128 : 96;
  const encoder = new Mp3Encoder(1, sampleRate, kbps);

  const parts: Uint8Array[] = [];
  let pauseAt = Date.now() + BURST_MS;
  for (let i = 0; i < samples.length; i += FRAME) {
    const encoded = encoder.encodeBuffer(samples.subarray(i, i + FRAME));
    if (encoded.length > 0) parts.push(new Uint8Array(encoded));
    if (Date.now() >= pauseAt) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      pauseAt = Date.now() + BURST_MS;
    }
  }
  const tail = encoder.flush();
  if (tail.length > 0) parts.push(new Uint8Array(tail));

  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }

  return { data: merged.buffer, mimeType: 'audio/mpeg' };
}
