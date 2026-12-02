import type { PluginContext } from '../../../core';
import {
  getSpeechError,
  type SpeechAudio,
  type SpeechProvider,
  type SpeechRequest,
  type SpeechVoice,
} from '../types';

/**
 * Local TTS provider supporting two modes:
 * 1. `browser`: Offline system speech via `window.speechSynthesis` (zero setup, free).
 * 2. `server`: Local OpenAI-compatible HTTP TTS server (e.g. Kokoro-FastAPI, Pocket TTS server),
 *    supporting both live streaming playback and full MP3 audiobook export.
 */
export class LocalSpeech implements SpeechProvider {
  readonly id = 'local' as const;
  readonly label = 'Local';
  readonly maxChars = 2000;

  constructor(private readonly ctx: PluginContext) {}

  get isBrowserNative(): boolean {
    return this.ctx.settings.get().speechLocal.mode === 'browser';
  }

  getProblem(): string | null {
    const local = this.ctx.settings.get().speechLocal;
    if (local.mode === 'browser') {
      if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
        return 'System Web Speech (speechSynthesis) is not available in this environment. Switch Local TTS to Server mode or use OpenRouter/OpenAI.';
      }
      return null;
    }
    if (!local.serverUrl.trim()) {
      return 'Set your Local TTS server URL in Settings → GemCity → GemTTS.';
    }
    return null;
  }

  getModelName(): string {
    const local = this.ctx.settings.get().speechLocal;
    return local.mode === 'browser' ? 'system-speech' : local.serverModel || 'kokoro';
  }

  getModelLabel(): string {
    const local = this.ctx.settings.get().speechLocal;
    return local.mode === 'browser'
      ? 'System Speech (Offline)'
      : `Local Server (${local.serverModel || 'kokoro'})`;
  }

  getVoices(): SpeechVoice[] {
    const local = this.ctx.settings.get().speechLocal;
    if (local.mode === 'browser') {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        const voices = window.speechSynthesis.getVoices();
        if (voices.length > 0) {
          return voices.map((v) => ({
            id: v.voiceURI || v.name,
            label: v.lang ? `${v.name} (${v.lang})` : v.name,
          }));
        }
      }
      return [{ id: '', label: 'System default voice' }];
    }
    // Common default voices for local Kokoro/OpenAI-compatible TTS servers
    return [
      { id: 'af_heart', label: 'Heart (af_heart)' },
      { id: 'af_bella', label: 'Bella (af_bella)' },
      { id: 'am_adam', label: 'Adam (am_adam)' },
      { id: 'bf_emma', label: 'Emma (bf_emma)' },
      { id: 'alloy', label: 'Alloy' },
      { id: 'alba', label: 'Alba' },
    ];
  }

  getVoice(): string {
    return this.ctx.settings.get().speechLocal.voice;
  }

  async setVoice(id: string): Promise<void> {
    await this.ctx.settings.update((s) => {
      s.speechLocal.voice = id;
    });
  }

  async synthesize({ text, voice = this.getVoice(), speed = 1, signal }: SpeechRequest): Promise<SpeechAudio> {
    const local = this.ctx.settings.get().speechLocal;
    if (local.mode === 'browser') {
      throw new Error(
        'System Speech cannot export MP3 files directly. Choose Local TTS Server, OpenRouter, or OpenAI for Audio Exports.'
      );
    }

    const base = local.serverUrl.trim().replace(/\/+$/, '');
    const endpoint = base.endsWith('/audio/speech') ? base : `${base}/audio/speech`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (local.serverApiKey.trim()) {
      headers.Authorization = `Bearer ${local.serverApiKey.trim()}`;
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: local.serverModel || 'kokoro',
        input: text,
        voice: voice || 'af_heart',
        speed: Math.max(0.25, Math.min(4.0, speed)),
        response_format: 'mp3',
      }),
      signal,
    });

    if (!response.ok) {
      throw new Error(getSpeechError(response.status, await response.text()));
    }

    const data = await response.arrayBuffer();
    const contentType = response.headers.get('content-type') ?? '';
    return {
      data,
      mimeType: contentType.includes('wav') ? 'audio/wav' : 'audio/mpeg',
    };
  }
}
