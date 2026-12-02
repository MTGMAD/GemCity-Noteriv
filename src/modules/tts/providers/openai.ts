import type { PluginContext } from '../../../core';
import {
  getSpeechError,
  type SpeechAudio,
  type SpeechProvider,
  type SpeechRequest,
  type SpeechVoice,
} from '../types';

const OPENAI_API = 'https://api.openai.com/v1/audio/speech';

const OPENAI_VOICES = [
  'alloy',
  'ash',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
] as const;

const OPENAI_MODEL_LABELS: Record<string, string> = {
  'tts-1': 'TTS-1',
  'tts-1-hd': 'TTS-1-HD',
  'gpt-4o-mini-tts': 'GPT-4o mini TTS',
};

export function getOpenAiModelLabel(id: string): string {
  return OPENAI_MODEL_LABELS[id] ?? id;
}

export class OpenAiSpeech implements SpeechProvider {
  readonly id = 'openai' as const;
  readonly label = 'OpenAI';
  readonly maxChars = 4096;

  constructor(private readonly ctx: PluginContext) {}

  getProblem(): string | null {
    return this.ctx.settings.get().openAiApiKey
      ? null
      : 'Add your OpenAI API key in Settings → GemCity → AI & models to use OpenAI voices.';
  }

  getModelName(): string {
    return this.ctx.settings.get().ttsModel;
  }

  getModelLabel(): string {
    return getOpenAiModelLabel(this.getModelName());
  }

  getVoices(): SpeechVoice[] {
    return OPENAI_VOICES.map((id) => ({
      id,
      label: id.charAt(0).toUpperCase() + id.slice(1),
    }));
  }

  getVoice(): string {
    return this.ctx.settings.get().ttsVoice;
  }

  async setVoice(id: string): Promise<void> {
    await this.ctx.settings.update((s) => {
      s.ttsVoice = id;
    });
  }

  async synthesize({ text, voice = this.getVoice(), speed = 1, signal }: SpeechRequest): Promise<SpeechAudio> {
    const apiKey = this.ctx.settings.get().openAiApiKey;
    if (!apiKey) throw new Error(this.getProblem() ?? 'Missing OpenAI API key');

    const response = await fetch(OPENAI_API, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: this.getModelName(),
        input: text,
        voice: voice || 'alloy',
        speed: Math.max(0.25, Math.min(4.0, speed)),
        response_format: 'mp3',
      }),
      signal,
    });

    if (!response.ok) {
      throw new Error(getSpeechError(response.status, await response.text()));
    }

    return {
      data: await response.arrayBuffer(),
      mimeType: 'audio/mpeg',
    };
  }
}
