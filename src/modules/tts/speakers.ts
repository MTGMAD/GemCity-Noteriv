import type { GemCitySettings, SpeechUse } from '../../types';
import type { SpeechProvider } from './types';

export interface Speaker {
  provider: SpeechProvider;
  voice: string;
}

/** Resolve which speech provider and voice handle notes, AI answers, or exported audio files. */
export function getSpeaker(
  use: SpeechUse,
  settings: GemCitySettings,
  providers: SpeechProvider[]
): Speaker {
  const notesProvider = providers.find((p) => p.id === settings.speechProvider) ?? providers[0];
  const choice = use === 'notes' ? null : settings.speechUses[use];
  const customProvider = choice?.provider
    ? providers.find((p) => p.id === choice.provider)
    : undefined;

  if (!choice || !customProvider) {
    return { provider: notesProvider, voice: notesProvider.getVoice() };
  }

  const voices = customProvider.getVoices();
  const isValid =
    choice.voice !== '' && (voices.length === 0 || voices.some((v) => v.id === choice.voice));
  return {
    provider: customProvider,
    voice: isValid ? choice.voice : customProvider.getVoice(),
  };
}

/** Update the voice for a specific use (notes, answers, or files). */
export async function setSpeakerVoice(
  use: SpeechUse,
  voice: string,
  settings: GemCitySettings,
  providers: SpeechProvider[],
  save: () => Promise<unknown>
): Promise<void> {
  if (use !== 'notes' && settings.speechUses[use].provider) {
    settings.speechUses[use].voice = voice;
    await save();
  } else {
    await getSpeaker('notes', settings, providers).provider.setVoice(voice);
  }
}
