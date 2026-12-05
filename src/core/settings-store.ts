import {
  DEFAULT_SETTINGS,
  type AudioControlsVisibility,
  type ChunkStrategy,
  type ClockFormat,
  type GemCitySettings,
  type LocalKokoroQuality,
  type LocalTtsMode,
  type ModelConfig,
  type ReasoningLevel,
  type SpeechProviderId,
  type VisionImageQuality,
} from '../types';
import type { EventBus } from './event-bus';
import {
  isRecord,
  parseJsonSafe,
  readBoolean,
  readNumber,
  readOneOf,
  readString,
  readStringArray,
  type JsonRecord,
} from './json';
import type { VaultAdapter } from './vault-adapter';

export const SETTINGS_FILE_PATH = '.noteriv/plugins/gemcity/data.json';

const SPEECH_PROVIDERS: readonly SpeechProviderId[] = ['openrouter', 'openai', 'local'];
const LOCAL_TTS_MODES: readonly LocalTtsMode[] = ['kokoro', 'piper', 'server', 'browser'];
const KOKORO_QUALITIES: readonly LocalKokoroQuality[] = ['q8', 'fp32'];
const CHUNK_STRATEGIES: readonly ChunkStrategy[] = ['none', 'sentence', 'paragraph', 'word'];
const AUDIO_VISIBILITY: readonly AudioControlsVisibility[] = ['while-playing', 'always', 'never'];
const CLOCK_FORMATS: readonly ClockFormat[] = ['12', '24'];
const REASONING_LEVELS: readonly ReasoningLevel[] = ['off', 'low', 'medium', 'high', 'max'];
const VISION_QUALITIES: readonly VisionImageQuality[] = ['low', 'medium', 'high'];

function cloneDefaults(): GemCitySettings {
  return structuredClone(DEFAULT_SETTINGS);
}

function sanitizeModels(raw: unknown, fallback: ModelConfig[]): ModelConfig[] {
  if (!Array.isArray(raw)) return structuredClone(fallback);
  const models: ModelConfig[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = readString(item, 'id', '');
    const modelName = readString(item, 'modelName', '');
    if (!id || !modelName) continue;
    const caps = isRecord(item.capabilities) ? item.capabilities : {};
    models.push({
      id,
      modelName,
      displayName: readString(item, 'displayName', modelName),
      provider: readString(item, 'provider', 'OpenRouter'),
      baseUrl: readString(item, 'baseUrl', 'https://openrouter.ai/api/v1/'),
      apiKey: readString(item, 'apiKey', ''),
      capabilities: {
        reasoning: readBoolean(caps, 'reasoning', false),
        vision: readBoolean(caps, 'vision', false),
        websearch: readBoolean(caps, 'websearch', false),
        tools: readBoolean(caps, 'tools', false),
      },
      tokenLimit: readNumber(item, 'tokenLimit', 6000, 128, 1_000_000),
      temperature: readNumber(item, 'temperature', 0.1, 0, 2),
      topP: typeof item.topP === 'number' && Number.isFinite(item.topP) ? item.topP : null,
      frequencyPenalty:
        typeof item.frequencyPenalty === 'number' && Number.isFinite(item.frequencyPenalty)
          ? item.frequencyPenalty
          : null,
      reasoningEffort:
        typeof item.reasoningEffort === 'string' &&
        (REASONING_LEVELS as readonly string[]).includes(item.reasoningEffort)
          ? (item.reasoningEffort as ReasoningLevel)
          : null,
      contextTurns: readNumber(item, 'contextTurns', 10, 1, 30),
      autoCompactThreshold: readNumber(item, 'autoCompactThreshold', 128000, 1024, 10_000_000),
      enabled: readBoolean(item, 'enabled', true),
    });
  }
  return models.length > 0 ? models : structuredClone(fallback);
}

function sanitizeSettings(raw: unknown): GemCitySettings {
  const defaults = cloneDefaults();
  if (!isRecord(raw)) return defaults;

  const modulesObj = isRecord(raw.modules) ? raw.modules : {};
  const speechUsesObj = isRecord(raw.speechUses) ? raw.speechUses : {};
  const speechOrObj = isRecord(raw.speechOpenRouter) ? raw.speechOpenRouter : {};
  const speechLocalObj = isRecord(raw.speechLocal) ? raw.speechLocal : {};

  const readChoice = (parent: JsonRecord, key: string) => {
    const entry = isRecord(parent[key]) ? parent[key] : {};
    const providerRaw = entry.provider;
    const provider: SpeechProviderId | '' =
      providerRaw === '' ||
      (typeof providerRaw === 'string' && (SPEECH_PROVIDERS as readonly string[]).includes(providerRaw))
        ? (providerRaw as SpeechProviderId | '')
        : '';
    return {
      provider,
      voice: readString(entry, 'voice', ''),
    };
  };

  const orModelObj = isRecord(speechOrObj.model) ? speechOrObj.model : {};
  const orModel = {
    ...defaults.speechOpenRouter.model,
    id: readString(orModelObj, 'id', defaults.speechOpenRouter.model.id),
    name: readString(orModelObj, 'name', defaults.speechOpenRouter.model.name),
    voices: readStringArray(orModelObj, 'voices', defaults.speechOpenRouter.model.voices),
    formats: readStringArray(orModelObj, 'formats', defaults.speechOpenRouter.model.formats),
  };

  return {
    settingsVersion: readNumber(raw, 'settingsVersion', defaults.settingsVersion, 1),
    modules: {
      gemAudioPlayer: readBoolean(modulesObj, 'gemAudioPlayer', defaults.modules.gemAudioPlayer),
      gemTts: readBoolean(modulesObj, 'gemTts', defaults.modules.gemTts),
      ai: readBoolean(modulesObj, 'ai', defaults.modules.ai),
    },
    chatSaveFolder: readString(raw, 'chatSaveFolder', defaults.chatSaveFolder),
    audioSaveFolder: readString(raw, 'audioSaveFolder', defaults.audioSaveFolder),
    promptSaveFolder: readString(raw, 'promptSaveFolder', defaults.promptSaveFolder),
    chatFilenameTemplate: readString(raw, 'chatFilenameTemplate', defaults.chatFilenameTemplate),
    chatFilenameClock: readOneOf(raw, 'chatFilenameClock', CLOCK_FORMATS, defaults.chatFilenameClock),
    defaultTag: readString(raw, 'defaultTag', defaults.defaultTag),

    gemPlayerDefaultGain: readNumber(raw, 'gemPlayerDefaultGain', defaults.gemPlayerDefaultGain, 0.5, 3.0),

    speechProvider: readOneOf(raw, 'speechProvider', SPEECH_PROVIDERS, defaults.speechProvider),
    speechUses: {
      answers: readChoice(speechUsesObj, 'answers'),
      files: readChoice(speechUsesObj, 'files'),
    },
    autoReadAnswers: readBoolean(raw, 'autoReadAnswers', defaults.autoReadAnswers),
    speechOpenRouter: {
      model: orModel,
      voice: readString(speechOrObj, 'voice', defaults.speechOpenRouter.voice),
    },
    speechLocal: {
      mode: readOneOf(speechLocalObj, 'mode', LOCAL_TTS_MODES, defaults.speechLocal.mode),
      voice: readString(speechLocalObj, 'voice', defaults.speechLocal.voice),
      kokoroQuality: readOneOf(
        speechLocalObj,
        'kokoroQuality',
        KOKORO_QUALITIES,
        defaults.speechLocal.kokoroQuality
      ),
      serverUrl: readString(speechLocalObj, 'serverUrl', defaults.speechLocal.serverUrl),
      serverModel: readString(speechLocalObj, 'serverModel', defaults.speechLocal.serverModel),
      serverApiKey: readString(speechLocalObj, 'serverApiKey', defaults.speechLocal.serverApiKey),
    },
    ttsVoice: readString(raw, 'ttsVoice', defaults.ttsVoice),
    ttsSpeed: readNumber(raw, 'ttsSpeed', defaults.ttsSpeed, 0.25, 4.0),
    ttsModel: readString(raw, 'ttsModel', defaults.ttsModel),
    audioControlsVisibility: readOneOf(
      raw,
      'audioControlsVisibility',
      AUDIO_VISIBILITY,
      defaults.audioControlsVisibility
    ),
    ttsCacheEnabled: readBoolean(raw, 'ttsCacheEnabled', defaults.ttsCacheEnabled),
    ttsCacheMaxSize: readNumber(raw, 'ttsCacheMaxSize', defaults.ttsCacheMaxSize, 1, 1000),
    ttsCacheTTL: readNumber(raw, 'ttsCacheTTL', defaults.ttsCacheTTL, 0, 8760),
    ttsChunkStrategy: readOneOf(raw, 'ttsChunkStrategy', CHUNK_STRATEGIES, defaults.ttsChunkStrategy),
    ttsMaxChunkSize: readNumber(raw, 'ttsMaxChunkSize', defaults.ttsMaxChunkSize, 100, 16000),
    readAlongEnabled: readBoolean(raw, 'readAlongEnabled', defaults.readAlongEnabled),

    openRouterApiKey: readString(raw, 'openRouterApiKey', defaults.openRouterApiKey),
    openAiApiKey: readString(raw, 'openAiApiKey', defaults.openAiApiKey),
    ollamaBaseUrl: readString(raw, 'ollamaBaseUrl', defaults.ollamaBaseUrl),
    lmStudioBaseUrl: readString(raw, 'lmStudioBaseUrl', defaults.lmStudioBaseUrl),
    lmStudioApiKey: readString(raw, 'lmStudioApiKey', defaults.lmStudioApiKey),
    models: sanitizeModels(raw.models, defaults.models),
    defaultModelIds: readStringArray(raw, 'defaultModelIds', defaults.defaultModelIds),
    defaultModelId: readString(raw, 'defaultModelId', defaults.defaultModelId),
    reasoningLevel: readOneOf(raw, 'reasoningLevel', REASONING_LEVELS, defaults.reasoningLevel),

    visionEnabled: readBoolean(raw, 'visionEnabled', defaults.visionEnabled),
    visionMaxImageSize: readNumber(raw, 'visionMaxImageSize', defaults.visionMaxImageSize, 1, 50),
    visionAutoResize: readBoolean(raw, 'visionAutoResize', defaults.visionAutoResize),
    visionImageQuality: readOneOf(raw, 'visionImageQuality', VISION_QUALITIES, defaults.visionImageQuality),
    showOnlineImages: readBoolean(raw, 'showOnlineImages', defaults.showOnlineImages),
  };
}

/** Manages loading, validating, updating, and persisting GemCity settings in the vault. */
export class SettingsStore {
  private current: GemCitySettings = cloneDefaults();

  constructor(
    private readonly vault: VaultAdapter,
    private readonly events: EventBus
  ) {}

  get(): GemCitySettings {
    return this.current;
  }

  async load(): Promise<GemCitySettings> {
    const raw = await this.vault.readText(SETTINGS_FILE_PATH);
    if (!raw) {
      this.current = cloneDefaults();
      return this.current;
    }
    const parsed = parseJsonSafe(raw);
    this.current = sanitizeSettings(parsed);
    return this.current;
  }

  async save(): Promise<boolean> {
    const serialized = JSON.stringify(this.current, null, 2);
    const ok = await this.vault.writeText(SETTINGS_FILE_PATH, serialized);
    this.events.emit('settings-changed', this.current);
    return ok;
  }

  async update(mutator: (settings: GemCitySettings) => void): Promise<boolean> {
    mutator(this.current);
    return this.save();
  }

  async reset(): Promise<boolean> {
    this.current = cloneDefaults();
    return this.save();
  }
}
