import { isRecord, parseJsonSafe } from '../../core';
import type { SpeechProviderId } from '../../types';

export interface SpeechVoice {
  id: string;
  label: string;
}

export interface SpeechRequest {
  text: string;
  voice?: string;
  speed?: number;
  signal?: AbortSignal;
}

export interface SpeechAudio {
  data: ArrayBuffer;
  mimeType: 'audio/mpeg' | 'audio/wav';
}

export interface SpeechProvider {
  readonly id: SpeechProviderId;
  readonly label: string;
  readonly maxChars: number;
  /** True when the provider speaks via browser speechSynthesis instead of returning audio bytes. */
  readonly isBrowserNative?: boolean;
  getProblem(): string | null;
  getModelName(): string;
  getModelLabel(): string;
  getVoices(): SpeechVoice[];
  getVoice(): string;
  setVoice(id: string): Promise<void>;
  synthesize(request: SpeechRequest): Promise<SpeechAudio>;
  getRecommendedExportConcurrency?(): number;
  finishExport?(): void;
  abortWorkers?(): void;
  unload?(): void;
}

/** Extract a readable error message from an HTTP error response body. */
export function getSpeechError(status: number, bodyText: string): string {
  const parsed = parseJsonSafe(bodyText);
  if (isRecord(parsed)) {
    const err = parsed.error;
    if (typeof err === 'string' && err.trim()) return err.trim();
    if (isRecord(err) && typeof err.message === 'string' && err.message.trim()) {
      return err.message.trim();
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      return parsed.message.trim();
    }
  }
  return bodyText.trim().slice(0, 180) || `HTTP ${status}`;
}
