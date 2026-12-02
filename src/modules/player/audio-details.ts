import type { GemsTimingData } from '../../types';
import type { AudioTags } from './id3';

export interface ExportSource {
  book?: string;
  heading?: string;
  authors?: string[];
}

export function getFirstWords(text: string, count = 8): string {
  const words = text.replace(/\s+/g, ' ').trim().split(' ');
  return words.length > count ? `${words.slice(0, count).join(' ')}…` : words.join(' ');
}

export function formatSpeed(speed: number): string {
  return `${Number.isInteger(speed) ? speed.toFixed(1) : String(speed)}×`;
}

export function describeSpeech(timings: GemsTimingData, modelLabel?: string): string {
  const voice = timings.voiceName || timings.voice;
  const parts = [
    voice ? `Read by ${voice}` : undefined,
    timings.service,
    timings.modelLabel || modelLabel || timings.model,
    typeof timings.speed === 'number' ? formatSpeed(timings.speed) : undefined,
    timings.chatModel ? `Written by ${timings.chatModel}` : undefined,
  ];
  return parts.filter(Boolean).join(' · ');
}

export function makeExportTags(
  source: ExportSource,
  text: string,
  timings: GemsTimingData,
  made: Date
): AudioTags {
  return {
    title: source.heading || getFirstWords(text),
    album: source.book,
    artists: source.authors?.length ? source.authors : undefined,
    narrator: timings.voiceName || timings.voice || undefined,
    year: String(made.getFullYear()),
    comment: `Made with GemCity: ${describeSpeech(timings)}`,
    text,
    software: 'GemCity',
  };
}

export function describeAudio(
  timings: GemsTimingData | null,
  tags: AudioTags | null,
  modelLabel?: string
): string[] {
  const about = [tags?.album, tags?.title, tags?.artists?.join(', ')].filter(Boolean).join(' · ');
  const reading = timings
    ? describeSpeech(timings, modelLabel)
    : tags?.narrator
      ? `Read by ${tags.narrator}`
      : '';
  return [about, reading].filter(Boolean);
}

/** Decode base64 (or data URL) to Uint8Array. Optionally limit decoded bytes for fast header reads. */
export function base64ToBytes(raw: string, maxBytes?: number): Uint8Array {
  const comma = raw.indexOf(',');
  let b64 = raw.startsWith('data:') && comma >= 0 ? raw.slice(comma + 1) : raw;
  b64 = b64.replace(/\s+/g, '');
  if (maxBytes !== undefined) {
    // 4 base64 chars = 3 bytes; round up to multiple of 4
    const maxChars = Math.ceil(maxBytes / 3) * 4;
    if (b64.length > maxChars) {
      b64 = b64.slice(0, maxChars);
    }
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Convert a base64 string (or data URL) to a real `blob:` object URL (matching Noteriv's
 * native media loader). WebKitGTK/GStreamer on Linux requires `blob:` URLs rather than
 * `data:` URLs for reliable audio playback and duration metadata.
 */
export async function base64ToBlobUrl(
  raw: string,
  mime: string
): Promise<{ src: string; revoke: string | null }> {
  if (typeof Blob !== 'undefined' && typeof URL.createObjectURL === 'function') {
    try {
      const bytes = base64ToBytes(raw);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const url = URL.createObjectURL(new Blob([copy], { type: mime }));
      return { src: url, revoke: url };
    } catch {
      // Fallback below
    }
  }
  const dataUrl = raw.startsWith('data:') ? raw : `data:${mime};base64,${raw}`;
  return { src: dataUrl, revoke: null };
}

export function guessAudioMime(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'mp3':
      return 'audio/mpeg';
    case 'wav':
      return 'audio/wav';
    case 'ogg':
      return 'audio/ogg';
    case 'webm':
      return 'audio/webm';
    case 'flac':
      return 'audio/flac';
    case 'm4a':
      return 'audio/mp4';
    default:
      return 'audio/mpeg';
  }
}
