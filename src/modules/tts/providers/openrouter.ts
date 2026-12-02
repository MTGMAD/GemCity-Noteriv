import { isRecord, type PluginContext } from '../../../core';
import type { SpeechModelInfo } from '../../../types';
import { pcmToWav } from '../audio-format';
import {
  getSpeechError,
  type SpeechAudio,
  type SpeechProvider,
  type SpeechRequest,
  type SpeechVoice,
} from '../types';

const OPENROUTER_API = 'https://openrouter.ai/api/v1';

const KOKORO_ACCENTS: Record<string, string> = {
  a: 'American',
  b: 'British',
  e: 'Spanish',
  f: 'French',
  h: 'Hindi',
  i: 'Italian',
  j: 'Japanese',
  p: 'Portuguese',
  z: 'Chinese',
};

export function getOpenRouterVoiceLabel(modelId: string, voice: string): string {
  const title = (t: string) =>
    t.replace(/[_-]+/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase());
  const kokoro = modelId.startsWith('hexgrad/kokoro') && /^([a-z])([fm])_(.+)$/.exec(voice);
  if (!kokoro || !KOKORO_ACCENTS[kokoro[1]]) return title(voice);
  return `${title(kokoro[3])} (${KOKORO_ACCENTS[kokoro[1]]} ${kokoro[2] === 'f' ? 'female' : 'male'})`;
}

export function describeSpeechPrice(model: SpeechModelInfo): string {
  if (model.pricePerCharacter === 0) return 'free';
  if (model.pricePerCharacter) {
    return `$${(model.pricePerCharacter * 10000).toFixed(2)} per 10,000 chars`;
  }
  return model.otherPricing ? 'priced by audio length' : 'price not listed';
}

export function pickDefaultOpenRouterVoice(model: SpeechModelInfo): string {
  return model.voices.find((v) => v === 'af_heart') ?? model.voices[0] ?? '';
}

export function getPcmRate(modelId: string, contentType: string): number {
  const stated = /rate=(\d+)/.exec(contentType)?.[1];
  if (stated) return Number(stated);
  return modelId.startsWith('heygen/') ? 44100 : 24000;
}

/** Fetches available OpenRouter speech models with voices and prices (lowest price first). */
export async function fetchOpenRouterSpeechModels(): Promise<SpeechModelInfo[]> {
  const [speechRes, catalogRes] = await Promise.all([
    fetch(`${OPENROUTER_API}/audio/speech/models`),
    fetch(`${OPENROUTER_API}/models?output_modalities=speech`),
  ]);

  if (!speechRes.ok) {
    throw new Error(getSpeechError(speechRes.status, await speechRes.text()));
  }

  const speechJson: unknown = await speechRes.json();
  const catalogJson: unknown = catalogRes.ok ? await catalogRes.json() : null;

  const prices = new Map<string, Record<string, unknown>>();
  if (isRecord(catalogJson) && Array.isArray(catalogJson.data)) {
    for (const item of catalogJson.data) {
      if (isRecord(item) && typeof item.id === 'string') {
        prices.set(item.id, isRecord(item.pricing) ? item.pricing : {});
      }
    }
  }

  const stringList = (val: unknown): string[] =>
    Array.isArray(val) ? val.filter((v): v is string => typeof v === 'string') : [];

  const list = isRecord(speechJson) && Array.isArray(speechJson.data) ? speechJson.data : [];
  const models: SpeechModelInfo[] = [];

  for (const m of list) {
    if (!isRecord(m) || typeof m.id !== 'string') continue;
    const outputs = Array.isArray(m.output_modalities) ? m.output_modalities : [];
    const output = outputs.find((o) => isRecord(o) && o.type === 'speech');
    const params =
      isRecord(output) && isRecord(output.supported_parameters) ? output.supported_parameters : {};
    const voice = params.voice;
    const format = params.response_format;
    const speed = params.speed;
    const pricing = prices.get(m.id) ?? {};

    const info: SpeechModelInfo = {
      id: m.id,
      name: typeof m.name === 'string' && m.name ? m.name : m.id,
      voices: isRecord(voice) && voice.type === 'enum' ? stringList(voice.values) : [],
      formats: isRecord(format) ? stringList(format.values) : ['pcm'],
    };

    if (isRecord(speed) && speed.type === 'range') {
      info.speed = { min: Number(speed.min), max: Number(speed.max) };
    }
    if (Number(pricing.completion ?? 0) > 0) {
      info.otherPricing = true;
    } else if (pricing.prompt !== undefined) {
      info.pricePerCharacter = Number(pricing.prompt);
    }

    models.push(info);
  }

  const rank = (m: SpeechModelInfo) => m.pricePerCharacter ?? Number.POSITIVE_INFINITY;
  return models.sort((a, b) =>
    rank(a) === rank(b) ? a.name.localeCompare(b.name) : rank(a) - rank(b)
  );
}

export class OpenRouterSpeech implements SpeechProvider {
  readonly id = 'openrouter' as const;
  readonly label = 'OpenRouter';
  readonly maxChars = 2000;

  constructor(private readonly ctx: PluginContext) {}

  private get model(): SpeechModelInfo {
    return this.ctx.settings.get().speechOpenRouter.model;
  }

  getProblem(): string | null {
    return this.ctx.settings.get().openRouterApiKey
      ? null
      : 'Add your OpenRouter API key in Settings → GemCity → AI & models to use OpenRouter voices.';
  }

  getModelName(): string {
    return this.model.id;
  }

  getModelLabel(): string {
    return this.model.name || this.model.id;
  }

  getVoices(): SpeechVoice[] {
    return this.model.voices.map((id) => ({
      id,
      label: getOpenRouterVoiceLabel(this.model.id, id),
    }));
  }

  getVoice(): string {
    return this.ctx.settings.get().speechOpenRouter.voice;
  }

  async setVoice(id: string): Promise<void> {
    await this.ctx.settings.update((s) => {
      s.speechOpenRouter.voice = id;
    });
  }

  async synthesize({ text, voice = this.getVoice(), speed = 1, signal }: SpeechRequest): Promise<SpeechAudio> {
    const apiKey = this.ctx.settings.get().openRouterApiKey;
    if (!apiKey) throw new Error(this.getProblem() ?? 'Missing OpenRouter API key');

    const { model } = this;
    const useMp3 = model.formats.includes('mp3');
    const body: Record<string, unknown> = {
      model: model.id,
      input: text,
      response_format: useMp3 ? 'mp3' : 'pcm',
    };
    if (voice) body.voice = voice;
    if (model.speed && speed !== 1) {
      body.speed = Math.max(model.speed.min, Math.min(model.speed.max, speed));
    }

    const response = await fetch(`${OPENROUTER_API}/audio/speech`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': 'https://noteriv.com',
        'X-Title': 'GemCity for Noteriv',
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) {
      throw new Error(getSpeechError(response.status, await response.text()));
    }

    const data = await response.arrayBuffer();
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('json')) {
      throw new Error('OpenRouter returned JSON instead of audio.');
    }
    if (useMp3 || contentType.includes('mpeg')) {
      return { data, mimeType: 'audio/mpeg' };
    }
    if (contentType.includes('wav')) {
      return { data, mimeType: 'audio/wav' };
    }
    return {
      data: pcmToWav(data, getPcmRate(model.id, contentType)),
      mimeType: 'audio/wav',
    };
  }
}
