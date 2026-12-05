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
  if (wav.byteLength < 28) return 24000;
  return new DataView(wav).getUint32(24, true);
}

/** Detect audio MIME type from binary magic bytes first, falling back to HTTP Content-Type. */
export function sniffAudioMimeType(data: ArrayBuffer, contentType = ''): string {
  const bytes = new Uint8Array(data);
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x41 && // A
    bytes[10] === 0x56 && // V
    bytes[11] === 0x45 // E
  ) {
    return 'audio/wav';
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x4f && // O
    bytes[1] === 0x67 && // g
    bytes[2] === 0x67 && // g
    bytes[3] === 0x53 // S
  ) {
    return 'audio/ogg';
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x66 && // f
    bytes[1] === 0x4c && // L
    bytes[2] === 0x61 && // a
    bytes[3] === 0x43 // C
  ) {
    return 'audio/flac';
  }
  const ct = contentType.toLowerCase();
  if (ct.includes('wav')) return 'audio/wav';
  if (ct.includes('ogg')) return 'audio/ogg';
  if (ct.includes('flac')) return 'audio/flac';
  return 'audio/mpeg';
}

/**
 * Parse any standard or streaming RIFF WAV buffer (including extra metadata chunks or
 * 0xFFFFFFFF streaming data sizes from Pocket TTS / Kokoro) into a clean 44-byte header
 * 16-bit mono PCM WAV buffer.
 */
export function normalizeWav(wav: ArrayBuffer): ArrayBuffer {
  if (wav.byteLength < WAV_HEADER_SIZE) return wav;
  const view = new DataView(wav);
  const readTag = (off: number) =>
    String.fromCharCode(
      view.getUint8(off),
      view.getUint8(off + 1),
      view.getUint8(off + 2),
      view.getUint8(off + 3)
    );
  if (readTag(0) !== 'RIFF' || readTag(8) !== 'WAVE') return wav;

  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let audioFormat = 1;
  let dataStart = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= wav.byteLength) {
    const id = readTag(offset);
    const size = view.getUint32(offset + 4, true);
    const payloadStart = offset + 8;
    const remaining = wav.byteLength - payloadStart;

    if (id === 'fmt ' && remaining >= 16) {
      audioFormat = view.getUint16(payloadStart, true);
      channels = Math.max(1, view.getUint16(payloadStart + 2, true));
      sampleRate = view.getUint32(payloadStart + 4, true) || 24000;
      bitsPerSample = view.getUint16(payloadStart + 14, true) || 16;
    } else if (id === 'data') {
      dataStart = payloadStart;
      // Streaming WAV servers (e.g. pocket-tts serve) often write 0xFFFFFFFF or 0 for size
      dataSize = size === 0 || size === 0xffffffff || size > remaining ? remaining : size;
      break;
    }

    if (size === 0xffffffff || payloadStart + size > wav.byteLength) break;
    offset = payloadStart + size + (size % 2);
  }

  if (dataStart < 0 || dataSize <= 0 || audioFormat !== 1 || bitsPerSample !== 16) {
    return wav;
  }

  if (channels === 1) {
    return pcmToWav(wav.slice(dataStart, dataStart + dataSize), sampleRate);
  }

  // Downmix multi-channel 16-bit PCM to mono for lamejs MP3 encoding
  const frameBytes = channels * 2;
  const frameCount = Math.floor(dataSize / frameBytes);
  const mono = new Int16Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    const frameOff = dataStart + i * frameBytes;
    for (let ch = 0; ch < channels; ch++) {
      sum += view.getInt16(frameOff + ch * 2, true);
    }
    mono[i] = Math.round(sum / channels);
  }
  return pcmToWav(mono.buffer, sampleRate);
}

/** Join multiple speech chunks of the same format into a single audio buffer. */
export function joinAudio(parts: SpeechAudio[]): SpeechAudio {
  if (parts.length === 0) {
    return { mimeType: 'audio/mpeg', data: new ArrayBuffer(0) };
  }
  const mimeType = parts[0].mimeType;
  if (mimeType === 'audio/wav') {
    const normalized = parts.map((p) => normalizeWav(p.data));
    const pcm = joinBytes(normalized.map((buf) => new Uint8Array(buf, WAV_HEADER_SIZE)));
    return { mimeType, data: pcmToWav(pcm, getWavSampleRate(normalized[0])) };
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

const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MPEG1_RATES = [44100, 48000, 32000, 0];
const MPEG2_RATES = [22050, 24000, 16000, 0];
const MPEG25_RATES = [11025, 12000, 8000, 0];

/**
 * Pure-JS MPEG Layer III duration calculator (0ms, never invokes WebKitGTK AudioContext.decodeAudioData).
 * Returns exact duration in seconds, or null if no valid MP3 frames are found.
 */
export function getMp3Duration(buffer: ArrayBuffer): number | null {
  const bytes = new Uint8Array(buffer);
  const len = bytes.length;
  if (len < 4) return null;

  let pos = 0;
  // Skip optional ID3v2 header
  if (len >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const tagSize =
      ((bytes[6] & 0x7f) << 21) |
      ((bytes[7] & 0x7f) << 14) |
      ((bytes[8] & 0x7f) << 7) |
      (bytes[9] & 0x7f);
    pos = 10 + tagSize;
  }

  let totalDuration = 0;
  let frames = 0;

  while (pos + 4 <= len) {
    if (bytes[pos] !== 0xff || (bytes[pos + 1] & 0xe0) !== 0xe0) {
      pos++;
      continue;
    }
    const versionBits = (bytes[pos + 1] >> 3) & 0x03;
    const layerBits = (bytes[pos + 1] >> 1) & 0x03;
    const bitrateIdx = (bytes[pos + 2] >> 4) & 0x0f;
    const rateIdx = (bytes[pos + 2] >> 2) & 0x03;
    const padding = (bytes[pos + 2] >> 1) & 0x01;

    if (versionBits === 1 || layerBits !== 1 || bitrateIdx === 0 || bitrateIdx === 15 || rateIdx === 3) {
      pos++;
      continue;
    }

    const isMpeg1 = versionBits === 3;
    const bitrateKbps = isMpeg1 ? MPEG1_L3_BITRATES[bitrateIdx] : MPEG2_L3_BITRATES[bitrateIdx];
    const sampleRate = isMpeg1
      ? MPEG1_RATES[rateIdx]
      : versionBits === 2
        ? MPEG2_RATES[rateIdx]
        : MPEG25_RATES[rateIdx];

    if (!bitrateKbps || !sampleRate) {
      pos++;
      continue;
    }

    const samplesPerFrame = isMpeg1 ? 1152 : 576;
    const coeff = isMpeg1 ? 144 : 72;
    const frameLen = Math.floor((coeff * bitrateKbps * 1000) / sampleRate) + padding;
    if (frameLen < 4 || pos + frameLen > len) {
      // Last partial/truncated frame — still count if we had valid frames
      break;
    }

    totalDuration += samplesPerFrame / sampleRate;
    frames++;
    pos += frameLen;
  }

  return frames > 0 && Number.isFinite(totalDuration) && totalDuration > 0 ? totalDuration : null;
}

/** Compute audio duration in seconds (instant for WAV/MP3, timeout-guarded decode fallback). */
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
  if (audio.mimeType === 'audio/mpeg') {
    const mp3Dur = getMp3Duration(audio.data);
    if (mp3Dur !== null) {
      return Math.max(0.1, mp3Dur);
    }
  }
  try {
    const ctx = getContext();
    if (ctx) {
      const decoded = await Promise.race([
        ctx.decodeAudioData(audio.data.slice(0)),
        new Promise<null>((resolve) => {
          const timerFn = typeof window !== 'undefined' ? window.setTimeout : setTimeout;
          timerFn(() => resolve(null), 3000);
        }),
      ]);
      if (decoded && Number.isFinite(decoded.duration) && decoded.duration > 0) {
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
