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

/** Decode base64 (or data URL) to Uint8Array for ID3 parsing or Blob creation. */
export function base64ToBytes(raw: string): Uint8Array {
  const comma = raw.indexOf(',');
  const b64 = raw.startsWith('data:') && comma >= 0 ? raw.slice(comma + 1) : raw;
  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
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
