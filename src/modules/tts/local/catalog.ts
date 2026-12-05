import { isRecord } from '../../../core';
import type { LocalKokoroQuality } from '../../../types';
import type { SpeechVoice } from '../types';
import { COMPACT_PIPER_VOICES } from './piper-catalog-data';

// ── Kokoro-82M ONNX Catalog (ALL 54 official voices) ────────────────────────

export const KOKORO_HF_BASE =
  'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main';

export interface KokoroModelVariant {
  id: LocalKokoroQuality;
  label: string;
  description: string;
  onnxUrl: string;
  sizeBytes: number;
}

export const KOKORO_MODELS: Record<LocalKokoroQuality, KokoroModelVariant> = {
  q8: {
    id: 'q8',
    label: 'Quantized (q8)',
    description: 'Recommended for CPU (~92 MB). High quality and faster local generation.',
    onnxUrl: `${KOKORO_HF_BASE}/onnx/model_quantized.onnx`,
    sizeBytes: 92_400_000,
  },
  fp32: {
    id: 'fp32',
    label: 'Full precision (fp32)',
    description: 'Unquantized weights (~326 MB). Maximum fidelity, uses more RAM.',
    onnxUrl: `${KOKORO_HF_BASE}/onnx/model.onnx`,
    sizeBytes: 326_000_000,
  },
};

export const KOKORO_TOKENIZER_URL = `${KOKORO_HF_BASE}/tokenizer.json`;

export interface KokoroVoiceInfo {
  id: string;
  name: string;
  language: string;
  langPrefix: string;
  espeakLang: string;
  gender: 'Female' | 'Male';
  grade: string;
  url: string;
  sizeBytes: number;
}

const KOKORO_VOICE_SIZE = 522_240;

type KokoroVoiceTuple = readonly [
  id: string,
  name: string,
  language: string,
  espeakLang: string,
  gender: 'Female' | 'Male',
  grade: string,
];

const RAW_KOKORO_VOICES: ReadonlyArray<KokoroVoiceTuple> = [
  // American English (20 voices)
  ['af_heart', 'Heart', 'English (US)', 'en-us', 'Female', 'A'],
  ['af_bella', 'Bella', 'English (US)', 'en-us', 'Female', 'A-'],
  ['af_nicole', 'Nicole', 'English (US)', 'en-us', 'Female', 'B-'],
  ['af_aoede', 'Aoede', 'English (US)', 'en-us', 'Female', 'C+'],
  ['af_kore', 'Kore', 'English (US)', 'en-us', 'Female', 'C+'],
  ['af_sarah', 'Sarah', 'English (US)', 'en-us', 'Female', 'C+'],
  ['af_alloy', 'Alloy', 'English (US)', 'en-us', 'Female', 'C'],
  ['af_nova', 'Nova', 'English (US)', 'en-us', 'Female', 'C'],
  ['af_sky', 'Sky', 'English (US)', 'en-us', 'Female', 'C-'],
  ['af_jessica', 'Jessica', 'English (US)', 'en-us', 'Female', 'D'],
  ['af_river', 'River', 'English (US)', 'en-us', 'Female', 'D'],
  ['am_fenrir', 'Fenrir', 'English (US)', 'en-us', 'Male', 'C+'],
  ['am_michael', 'Michael', 'English (US)', 'en-us', 'Male', 'C+'],
  ['am_puck', 'Puck', 'English (US)', 'en-us', 'Male', 'C+'],
  ['am_echo', 'Echo', 'English (US)', 'en-us', 'Male', 'D'],
  ['am_eric', 'Eric', 'English (US)', 'en-us', 'Male', 'D'],
  ['am_liam', 'Liam', 'English (US)', 'en-us', 'Male', 'D'],
  ['am_onyx', 'Onyx', 'English (US)', 'en-us', 'Male', 'D'],
  ['am_santa', 'Santa', 'English (US)', 'en-us', 'Male', 'D-'],
  ['am_adam', 'Adam', 'English (US)', 'en-us', 'Male', 'F+'],

  // British English (8 voices)
  ['bf_emma', 'Emma', 'English (UK)', 'en-gb-x-rp', 'Female', 'B-'],
  ['bf_isabella', 'Isabella', 'English (UK)', 'en-gb-x-rp', 'Female', 'C'],
  ['bf_alice', 'Alice', 'English (UK)', 'en-gb-x-rp', 'Female', 'D'],
  ['bf_lily', 'Lily', 'English (UK)', 'en-gb-x-rp', 'Female', 'D'],
  ['bm_fable', 'Fable', 'English (UK)', 'en-gb-x-rp', 'Male', 'C'],
  ['bm_george', 'George', 'English (UK)', 'en-gb-x-rp', 'Male', 'C'],
  ['bm_lewis', 'Lewis', 'English (UK)', 'en-gb-x-rp', 'Male', 'D+'],
  ['bm_daniel', 'Daniel', 'English (UK)', 'en-gb-x-rp', 'Male', 'D'],

  // Spanish (3 voices)
  ['ef_dora', 'Dora', 'Spanish', 'es', 'Female', 'B'],
  ['em_alex', 'Alex', 'Spanish', 'es', 'Male', 'B'],
  ['em_santa', 'Santa (ES)', 'Spanish', 'es', 'Male', 'C'],

  // French (1 voice)
  ['ff_siwis', 'Siwis', 'French', 'fr', 'Female', 'B-'],

  // Hindi (4 voices)
  ['hf_alpha', 'Alpha', 'Hindi', 'hi', 'Female', 'C'],
  ['hf_beta', 'Beta', 'Hindi', 'hi', 'Female', 'C'],
  ['hm_omega', 'Omega', 'Hindi', 'hi', 'Male', 'C'],
  ['hm_psi', 'Psi', 'Hindi', 'hi', 'Male', 'C'],

  // Italian (2 voices)
  ['if_sara', 'Sara', 'Italian', 'it', 'Female', 'C'],
  ['im_nicola', 'Nicola', 'Italian', 'it', 'Male', 'C'],

  // Japanese (5 voices)
  ['jf_alpha', 'Alpha (JA)', 'Japanese', 'ja', 'Female', 'C+'],
  ['jf_gongitsune', 'Gongitsune', 'Japanese', 'ja', 'Female', 'C'],
  ['jf_nezumi', 'Nezumi', 'Japanese', 'ja', 'Female', 'C-'],
  ['jf_tebukuro', 'Tebukuro', 'Japanese', 'ja', 'Female', 'C'],
  ['jm_kumo', 'Kumo', 'Japanese', 'ja', 'Male', 'C-'],

  // Portuguese (3 voices)
  ['pf_dora', 'Dora (PT)', 'Portuguese', 'pt-br', 'Female', 'C'],
  ['pm_alex', 'Alex (PT)', 'Portuguese', 'pt-br', 'Male', 'C'],
  ['pm_santa', 'Santa (PT)', 'Portuguese', 'pt-br', 'Male', 'C'],

  // Chinese (8 voices)
  ['zf_xiaobei', 'Xiaobei', 'Chinese', 'cmn', 'Female', 'D'],
  ['zf_xiaoni', 'Xiaoni', 'Chinese', 'cmn', 'Female', 'D'],
  ['zf_xiaoxiao', 'Xiaoxiao', 'Chinese', 'cmn', 'Female', 'D'],
  ['zf_xiaoyi', 'Xiaoyi', 'Chinese', 'cmn', 'Female', 'D'],
  ['zm_yunjian', 'Yunjian', 'Chinese', 'cmn', 'Male', 'D'],
  ['zm_yunxi', 'Yunxi', 'Chinese', 'cmn', 'Male', 'D'],
  ['zm_yunxia', 'Yunxia', 'Chinese', 'cmn', 'Male', 'D'],
  ['zm_yunyang', 'Yunyang', 'Chinese', 'cmn', 'Male', 'D'],
];

export const KOKORO_VOICES: ReadonlyArray<KokoroVoiceInfo> = RAW_KOKORO_VOICES.map(
  ([id, name, language, espeakLang, gender, grade]) => ({
    id,
    name,
    language,
    langPrefix: id[0],
    espeakLang,
    gender,
    grade,
    url: `${KOKORO_HF_BASE}/voices/${id}.bin`,
    sizeBytes: KOKORO_VOICE_SIZE,
  })
);

export function formatKokoroVoiceLabel(v: KokoroVoiceInfo): string {
  return `${v.name} — ${v.language}, ${v.gender} (${v.id})`;
}

// ── Piper VITS ONNX Catalog (ALL 124+ official voices across 35+ languages) ──

export const PIPER_HF_BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0';
export const PIPER_VOICES_JSON_URL = `${PIPER_HF_BASE}/voices.json`;

export interface PiperVoiceInfo {
  key: string;
  name: string;
  langCode: string;
  language: string;
  country: string;
  quality: string;
  numSpeakers: number;
  speakerNames: string[];
  onnxPath: string;
  onnxUrl: string;
  configUrl: string;
  sizeBytes: number;
}

function titleCaseVoiceName(raw: string): string {
  return raw
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(' ');
}

export const DEFAULT_PIPER_VOICES: ReadonlyArray<PiperVoiceInfo> = COMPACT_PIPER_VOICES.map(
  ([key, name, langCode, language, country, quality, numSpeakers, onnxPath, sizeBytes]) => ({
    key,
    name,
    langCode,
    language,
    country,
    quality,
    numSpeakers,
    speakerNames: [],
    onnxPath,
    onnxUrl: `${PIPER_HF_BASE}/${onnxPath}`,
    configUrl: `${PIPER_HF_BASE}/${onnxPath}.json`,
    sizeBytes,
  })
);

export function formatPiperVoiceLabel(v: PiperVoiceInfo, speakerName?: string): string {
  const prettyName = titleCaseVoiceName(v.name);
  const langLabel = v.country ? `${v.language} (${v.country})` : v.language;
  const speakerSuffix = speakerName ? ` · Speaker ${speakerName}` : '';
  return `${prettyName}${speakerSuffix} — ${langLabel} [${v.quality}]`;
}

/** Parse official HuggingFace `rhasspy/piper-voices` `voices.json` into typed PiperVoiceInfo entries. */
export function parsePiperVoicesJson(raw: unknown): PiperVoiceInfo[] {
  if (!isRecord(raw)) return [];
  const voices: PiperVoiceInfo[] = [];

  for (const [entryKey, entry] of Object.entries(raw)) {
    if (!isRecord(entry)) continue;
    const key = typeof entry.key === 'string' && entry.key ? entry.key : entryKey;
    const name = typeof entry.name === 'string' && entry.name ? entry.name : key;
    const quality = typeof entry.quality === 'string' ? entry.quality : 'medium';
    const numSpeakers = typeof entry.num_speakers === 'number' ? entry.num_speakers : 1;

    const langObj = isRecord(entry.language) ? entry.language : {};
    const langCode = typeof langObj.code === 'string' ? langObj.code : '';
    const language = typeof langObj.name_english === 'string' ? langObj.name_english : langCode;
    const country = typeof langObj.country_english === 'string' ? langObj.country_english : '';

    const filesObj = isRecord(entry.files) ? entry.files : {};
    let onnxPath = '';
    let sizeBytes = 0;
    for (const [filePath, meta] of Object.entries(filesObj)) {
      if (filePath.endsWith('.onnx')) {
        onnxPath = filePath;
        if (isRecord(meta) && typeof meta.size_bytes === 'number') {
          sizeBytes = meta.size_bytes;
        }
        break;
      }
    }
    if (!onnxPath) continue;

    const speakerMap = isRecord(entry.speaker_id_map) ? entry.speaker_id_map : {};
    const speakerNames = Object.keys(speakerMap);

    voices.push({
      key,
      name,
      langCode,
      language,
      country,
      quality,
      numSpeakers: Math.max(1, numSpeakers, speakerNames.length),
      speakerNames,
      onnxPath,
      onnxUrl: `${PIPER_HF_BASE}/${onnxPath}`,
      configUrl: `${PIPER_HF_BASE}/${onnxPath}.json`,
      sizeBytes,
    });
  }

  voices.sort(
    (a, b) =>
      a.language.localeCompare(b.language) ||
      a.country.localeCompare(b.country) ||
      a.name.localeCompare(b.name) ||
      a.quality.localeCompare(b.quality)
  );
  return voices;
}

export async function fetchFullPiperCatalog(signal?: AbortSignal): Promise<PiperVoiceInfo[]> {
  const res = await fetch(PIPER_VOICES_JSON_URL, { signal });
  if (!res.ok) {
    throw new Error(`Could not fetch Piper voice catalog (HTTP ${res.status}).`);
  }
  const parsed: unknown = await res.json();
  const list = parsePiperVoicesJson(parsed);
  if (list.length === 0) {
    throw new Error('Piper voice catalog response was empty.');
  }
  return list;
}

// ── Kyutai Pocket TTS Server Catalog (ALL 27 official Kyutai voices) ────────

export const POCKET_TTS_VOICES: ReadonlyArray<SpeechVoice> = [
  { id: 'alba', label: 'Alba (English)' },
  { id: 'anna', label: 'Anna (English)' },
  { id: 'azelma', label: 'Azelma (English)' },
  { id: 'bill_boerst', label: 'Bill Boerst (English)' },
  { id: 'caro_davy', label: 'Caro Davy (English)' },
  { id: 'charles', label: 'Charles (English)' },
  { id: 'cosette', label: 'Cosette (English)' },
  { id: 'daan', label: 'Daan (Dutch)' },
  { id: 'eponine', label: 'Eponine (English)' },
  { id: 'estelle', label: 'Estelle (French)' },
  { id: 'eve', label: 'Eve (English)' },
  { id: 'fantine', label: 'Fantine (English)' },
  { id: 'george', label: 'George (English)' },
  { id: 'giovanni', label: 'Giovanni (Italian)' },
  { id: 'jane', label: 'Jane (English)' },
  { id: 'javert', label: 'Javert (English)' },
  { id: 'jean', label: 'Jean (English)' },
  { id: 'juergen', label: 'Juergen (German)' },
  { id: 'lola', label: 'Lola (Spanish)' },
  { id: 'marius', label: 'Marius (English)' },
  { id: 'mary', label: 'Mary (English)' },
  { id: 'michael', label: 'Michael (English)' },
  { id: 'paul', label: 'Paul (English)' },
  { id: 'peter_yearsley', label: 'Peter Yearsley (English)' },
  { id: 'rafael', label: 'Rafael (Portuguese)' },
  { id: 'stuart_bell', label: 'Stuart Bell (English)' },
  { id: 'vera', label: 'Vera (English)' },
];
