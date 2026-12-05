/**
 * Shared types and default settings for GemCity for Noteriv.
 */

export type ModuleId = 'gemAudioPlayer' | 'gemTts' | 'ai';

export interface ModuleToggles {
  gemAudioPlayer: boolean;
  gemTts: boolean;
  ai: boolean;
}

export type SpeechProviderId = 'openrouter' | 'openai' | 'local';
export type SpeechUse = 'notes' | 'answers' | 'files';
export type LocalTtsMode = 'kokoro' | 'piper' | 'server' | 'browser';
export type LocalKokoroQuality = 'q8' | 'fp32';
export type ChunkStrategy = 'none' | 'sentence' | 'paragraph' | 'word';
export type AudioControlsVisibility = 'while-playing' | 'always' | 'never';
export type ClockFormat = '12' | '24';
export type ReasoningLevel = 'off' | 'low' | 'medium' | 'high' | 'max';
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type VisionImageQuality = 'low' | 'medium' | 'high';
export type PromptType = 'user' | 'system';

export interface SpeechChoice {
  provider: SpeechProviderId | '';
  voice: string;
}

export interface SpeechModelInfo {
  id: string;
  name: string;
  voices: string[];
  formats: string[];
  speed?: { min: number; max: number };
  pricePerCharacter?: number;
  otherPricing?: boolean;
}

export interface GemsTimingChunk {
  text: string;
  startTime: number;
  duration: number;
}

export interface GemsTimingData {
  version: 1;
  voice: string;
  model: string;
  service?: string;
  voiceName?: string;
  speed?: number;
  modelLabel?: string;
  chatModel?: string;
  chunks: GemsTimingChunk[];
  totalDuration: number;
}

export interface ActivePlayback {
  type: 'tts' | 'gemplayer';
  label: string;
  pause(): void;
  resume(): void;
  stop(): void;
  skipForward(seconds: number): void;
  skipBackward(seconds: number): void;
  isPlaying(): boolean;
  isPaused(): boolean;
}

export interface ModelCapabilities {
  reasoning: boolean;
  vision: boolean;
  websearch: boolean;
  tools: boolean;
}

export interface ReasoningInfo {
  mandatory: boolean;
  efforts?: ReasoningEffort[];
}

export interface ModelConfig {
  id: string;
  modelName: string;
  displayName: string;
  provider: string;
  baseUrl: string;
  apiKey: string;
  capabilities: ModelCapabilities;
  tokenLimit: number;
  temperature: number;
  topP: number | null;
  frequencyPenalty: number | null;
  reasoningEffort: ReasoningLevel | null;
  reasoningInfo?: ReasoningInfo;
  contextTurns: number;
  autoCompactThreshold: number;
  enabled: boolean;
}

export interface CustomPrompt {
  id: string;
  name: string;
  content: string;
  category?: string;
  type: PromptType;
  fileName?: string;
}

export interface SystemPrompt {
  name: string;
  content: string;
}

export interface ImageAttachment {
  fileName: string;
  base64Data: string;
  mimeType: string;
  size: number;
  vaultPath?: string;
}

export type FileImages = 'none' | 'missing' | 'all';

export interface FileSelection {
  range: string;
  images: FileImages;
  total: number;
  unit: string;
}

export interface ContextItem {
  type: 'note' | 'folder' | 'web' | 'file';
  title: string;
  content: string;
  path?: string;
  file?: FileSelection;
  images?: ImageAttachment[];
  data?: ArrayBuffer;
  id?: string;
  missing?: boolean;
  isCurrent?: boolean;
}

export interface AnswerModel {
  id: string;
  name: string;
}

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  modelId?: string;
  modelName?: string;
  timestamp: number;
  attachedContexts?: ContextItem[];
  imageAttachments?: ImageAttachment[];
  versions?: string[];
  activeVersionIndex?: number;
  versionTimestamps?: number[];
  cutOff?: number[];
  versionModels?: AnswerModel[];
}

export interface ChatSession {
  id: string;
  messages: ChatMessage[];
  activeModels: string[];
  startTime: number;
  lastUpdated: number;
  title?: string;
  systemPrompt?: SystemPrompt;
}

export interface GemCitySettings {
  settingsVersion: number;

  // Per-module enable/disable toggles
  modules: ModuleToggles;

  // Folders & Chat Storage
  chatSaveFolder: string;
  audioSaveFolder: string;
  promptSaveFolder: string;
  chatFilenameTemplate: string;
  chatFilenameClock: ClockFormat;
  defaultTag: string;

  // GemAudio Player
  gemPlayerDefaultGain: number;

  // GemTTS
  speechProvider: SpeechProviderId;
  speechUses: Record<Exclude<SpeechUse, 'notes'>, SpeechChoice>;
  autoReadAnswers: boolean;
  speechOpenRouter: { model: SpeechModelInfo; voice: string };
  speechLocal: {
    mode: LocalTtsMode;
    voice: string;
    kokoroQuality: LocalKokoroQuality;
    serverUrl: string;
    serverModel: string;
    serverApiKey: string;
  };
  ttsVoice: string;
  ttsSpeed: number;
  ttsModel: string;
  audioControlsVisibility: AudioControlsVisibility;
  ttsCacheEnabled: boolean;
  ttsCacheMaxSize: number;
  ttsCacheTTL: number;
  ttsChunkStrategy: ChunkStrategy;
  ttsMaxChunkSize: number;
  readAlongEnabled: boolean;

  // AI Providers & Models
  openRouterApiKey: string;
  openAiApiKey: string;
  ollamaBaseUrl: string;
  lmStudioBaseUrl: string;
  lmStudioApiKey: string;
  models: ModelConfig[];
  defaultModelIds: string[];
  defaultModelId: string;
  reasoningLevel: ReasoningLevel;

  // Vision & Media
  visionEnabled: boolean;
  visionMaxImageSize: number;
  visionAutoResize: boolean;
  visionImageQuality: VisionImageQuality;
  showOnlineImages: boolean;
}

export const DEFAULT_CHAT_FILENAME = '{$topic} {$date} {$time}';
export const DEFAULT_CONTEXT_TURNS = 10;

const DEFAULT_SPEECH_MODEL: SpeechModelInfo = {
  id: 'hexgrad/kokoro-82m',
  name: 'hexgrad: Kokoro 82M',
  voices: (
    'af_alloy af_aoede af_bella af_heart af_jessica af_kore af_nicole af_nova af_river af_sarah ' +
    'af_sky am_adam am_echo am_eric am_fenrir am_liam am_michael am_onyx am_puck am_santa ' +
    'bf_alice bf_emma bf_isabella bf_lily bm_daniel bm_fable bm_george bm_lewis ef_dora em_alex ' +
    'em_santa ff_siwis hf_alpha hf_beta hm_omega hm_psi if_sara im_nicola jf_alpha jf_gongitsune ' +
    'jf_nezumi jf_tebukuro jm_kumo pf_dora pm_alex pm_santa zf_xiaobei zf_xiaoni zf_xiaoxiao zf_xiaoyi ' +
    'zm_yunjian zm_yunxi zm_yunxia zm_yunyang'
  ).split(' '),
  formats: ['mp3', 'pcm'],
  speed: { min: 0.25, max: 4 },
  pricePerCharacter: 0.00000099,
};

function defaultOpenRouterModel(
  id: string,
  modelName: string,
  displayName: string,
  reasoningInfo: ReasoningInfo,
  vision = false,
  contextLength = 128000
): ModelConfig {
  return {
    id,
    modelName,
    displayName: `or/${displayName}`,
    provider: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1/',
    apiKey: '',
    capabilities: { reasoning: true, vision, websearch: false, tools: true },
    tokenLimit: 6000,
    temperature: 0.1,
    topP: null,
    frequencyPenalty: null,
    reasoningEffort: null,
    reasoningInfo,
    contextTurns: DEFAULT_CONTEXT_TURNS,
    autoCompactThreshold: contextLength,
    enabled: true,
  };
}

export const DEFAULT_SETTINGS: GemCitySettings = {
  settingsVersion: 1,

  modules: {
    gemAudioPlayer: true,
    gemTts: true,
    ai: true,
  },

  chatSaveFolder: 'GemCity/Chats',
  audioSaveFolder: 'GemCity/Audio',
  promptSaveFolder: 'GemCity/Prompts',
  chatFilenameTemplate: DEFAULT_CHAT_FILENAME,
  chatFilenameClock: '24',
  defaultTag: 'gemnote',

  gemPlayerDefaultGain: 1.0,

  speechProvider: 'openrouter',
  speechUses: {
    answers: { provider: '', voice: '' },
    files: { provider: '', voice: '' },
  },
  autoReadAnswers: false,
  speechOpenRouter: {
    model: DEFAULT_SPEECH_MODEL,
    voice: 'af_heart',
  },
  speechLocal: {
    mode: 'kokoro',
    voice: 'af_heart',
    kokoroQuality: 'q8',
    serverUrl: 'http://127.0.0.1:8880/v1',
    serverModel: 'kokoro',
    serverApiKey: '',
  },
  ttsVoice: 'alloy',
  ttsSpeed: 1.0,
  ttsModel: 'tts-1-hd',
  audioControlsVisibility: 'while-playing',
  ttsCacheEnabled: true,
  ttsCacheMaxSize: 50,
  ttsCacheTTL: 24,
  ttsChunkStrategy: 'sentence',
  ttsMaxChunkSize: 4096,
  readAlongEnabled: true,

  openRouterApiKey: '',
  openAiApiKey: '',
  ollamaBaseUrl: 'http://localhost:11434',
  lmStudioBaseUrl: 'http://127.0.0.1:1234',
  lmStudioApiKey: '',
  models: [
    defaultOpenRouterModel('glm-4.7', 'z-ai/glm-4.7', 'GLM-4.7', { mandatory: false }),
    defaultOpenRouterModel('deepseek-v3.1', 'deepseek/deepseek-v3.1-terminus', 'DeepSeek V3.1 Terminus', { mandatory: false }),
    defaultOpenRouterModel('qwen-qwen3-8-flash', 'qwen/qwen3.8-flash', 'qwen/qwen3.8-flash', { mandatory: false }, true, 1000000),
  ],
  defaultModelIds: ['glm-4.7'],
  defaultModelId: 'glm-4.7',
  reasoningLevel: 'medium',

  visionEnabled: true,
  visionMaxImageSize: 10,
  visionAutoResize: true,
  visionImageQuality: 'high',
  showOnlineImages: false,
};
