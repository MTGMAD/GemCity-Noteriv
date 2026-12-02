import type { SpeechAudio } from './types';

export const WAV_HEADER_SIZE = 44;

/** Wrap 16-bit mono PCM in a standard WAV header. */
export function pcmToWav(pcm: ArrayBuffer, sampleRate: number): ArrayBuffer {
  const size = pcm.byteLength - (pcm.byteLength % 2);
  const wav = new ArrayBuffer(WAV_HEADER_SIZE + size);
  const view = new DataView(wav);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + size, true);
  writeAscii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, size, true);
  new Uint8Array(wav).set(new Uint8Array(pcm, 0, size), WAV_HEADER_SIZE);
  return wav;
}

export function getWavSampleRate(wav: ArrayBuffer): number {
  return new DataView(wav).getUint32(24, true);
}

/** Join multiple speech chunks of the same format into a single audio buffer. */
export function joinAudio(parts: SpeechAudio[]): SpeechAudio {
  if (parts.length === 0) {
    return { mimeType: 'audio/mpeg', data: new ArrayBuffer(0) };
  }
  const mimeType = parts[0].mimeType;
  if (mimeType === 'audio/wav') {
    const pcm = joinBytes(parts.map((p) => new Uint8Array(p.data, WAV_HEADER_SIZE)));
    return { mimeType, data: pcmToWav(pcm, getWavSampleRate(parts[0].data)) };
  }
  return { mimeType, data: joinBytes(parts.map((p) => new Uint8Array(p.data))) };
}

function joinBytes(parts: Uint8Array[]): ArrayBuffer {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out.buffer;
}

/** Compute audio duration in seconds (exact for WAV, decoded for MP3 with pace fallback). */
export async function getDuration(
  audio: SpeechAudio,
  text: string,
  getContext: () => AudioContext | null
): Promise<number> {
  if (audio.mimeType === 'audio/wav') {
    const rate = getWavSampleRate(audio.data);
    if (rate > 0) {
      return Math.max(0.1, (audio.data.byteLength - WAV_HEADER_SIZE) / 2 / rate);
    }
  }
  try {
    const ctx = getContext();
    if (ctx) {
      const decoded = await ctx.decodeAudioData(audio.data.slice(0));
      if (Number.isFinite(decoded.duration) && decoded.duration > 0) {
        return decoded.duration;
      }
    }
  } catch {
    // Fallback below
  }
  return Math.max(0.2, text.length / 15);
}

/** Encode an ArrayBuffer to a base64 string without exceeding call-stack limits. */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}
