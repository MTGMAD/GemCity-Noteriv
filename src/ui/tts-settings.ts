import { asyncHandler, getErrorMessage, Modal, type PluginContext } from '../core';
import type { GemTtsModule } from '../modules/tts';
import { KOKORO_VOICES } from '../modules/tts/local/catalog';
import { formatBytes } from '../modules/tts/local/storage';
import {
  describeSpeechPrice,
  fetchOpenRouterSpeechModels,
  pickDefaultOpenRouterVoice,
} from '../modules/tts/providers/openrouter';
import type {
  AudioControlsVisibility,
  ChunkStrategy,
  LocalTtsMode,
  SpeechModelInfo,
  SpeechProviderId,
  SpeechUse,
} from '../types';
import { openLocalVoicesModal } from './local-voices-modal';

const SAMPLE_TEXT = 'Hello from GemCity for Noteriv. This is how your selected voice sounds.';

export interface TtsSettingHelpers {
  createBanner: (text: string) => HTMLDivElement;
  createRow: (label: string, description: string) => { row: HTMLDivElement; control: HTMLDivElement };
  createToggleSetting: (
    label: string,
    description: string,
    value: boolean,
    onChange: (checked: boolean) => void
  ) => HTMLDivElement;
  createTextSetting: (
    label: string,
    description: string,
    value: string,
    onChange: (value: string) => void,
    secret?: boolean
  ) => HTMLDivElement;
  createSelectSetting: <T extends string>(
    label: string,
    description: string,
    value: T,
    options: ReadonlyArray<{ value: T; label: string }>,
    onChange: (value: T) => void
  ) => HTMLDivElement;
  createRangeSetting: (
    label: string,
    description: string,
    value: number,
    min: number,
    max: number,
    step: number,
    format: (v: number) => string,
    onChange: (value: number) => void
  ) => HTMLDivElement;
}

function getTtsModule(ctx: PluginContext): GemTtsModule | null {
  const mod = ctx.modules.get('gemTts');
  return mod && mod.isLoaded() ? (mod as GemTtsModule) : null;
}

export function renderTtsSettingsSection(
  parent: HTMLElement,
  ctx: PluginContext,
  redraw: () => void,
  ui: TtsSettingHelpers
): void {
  const settings = ctx.settings.get();
  const tts = getTtsModule(ctx);

  if (!settings.modules.gemTts) {
    parent.append(ui.createBanner('GemTTS is currently disabled. Enable it in General & modules.'));
  }

  const renderProviderConfig = (providerId: SpeechProviderId) => {
    if (providerId === 'openrouter') {
      const orModel = settings.speechOpenRouter.model;
      const orDesc = [
        describeSpeechPrice(orModel),
        orModel.voices.length > 0 ? `${orModel.voices.length} voices` : 'voice list not published',
      ].join(' · ');
      const orRow = ui.createRow(`OpenRouter speech model: ${orModel.name}`, orDesc);
      const chooseOrBtn = document.createElement('button');
      chooseOrBtn.type = 'button';
      chooseOrBtn.className = 'gc-btn gc-btn-primary';
      chooseOrBtn.textContent = 'Choose model…';
      chooseOrBtn.addEventListener(
        'click',
        asyncHandler(async () => {
          chooseOrBtn.disabled = true;
          chooseOrBtn.textContent = 'Loading…';
          try {
            const models = await fetchOpenRouterSpeechModels();
            openSpeechModelModal(models, (picked) => {
              void ctx.settings
                .update((s) => {
                  const currentVoice = s.speechOpenRouter.voice;
                  s.speechOpenRouter = {
                    model: picked,
                    voice: picked.voices.includes(currentVoice)
                      ? currentVoice
                      : pickDefaultOpenRouterVoice(picked),
                  };
                })
                .then(() => {
                  ctx.notify(`OpenRouter speech model set to ${picked.name}.`, 3000);
                  redraw();
                });
            });
          } catch (error: unknown) {
            ctx.notify(`Could not load OpenRouter speech models: ${getErrorMessage(error)}`, 5000);
          } finally {
            chooseOrBtn.disabled = false;
            chooseOrBtn.textContent = 'Choose model…';
          }
        })
      );
      orRow.control.append(chooseOrBtn);
      parent.append(orRow.row);
      return;
    }

    if (providerId === 'openai') {
      parent.append(
        ui.createSelectSetting(
          'OpenAI TTS model',
          'Model used whenever OpenAI is chosen as speech provider.',
          settings.ttsModel,
          [
            { value: 'tts-1', label: 'TTS-1 (faster)' },
            { value: 'tts-1-hd', label: 'TTS-1-HD (higher quality)' },
            { value: 'gpt-4o-mini-tts', label: 'GPT-4o mini TTS (lowest cost)' },
          ],
          asyncHandler(async (val) => {
            await ctx.settings.update((s) => {
              s.ttsModel = val;
            });
            redraw();
          })
        )
      );
      return;
    }

    // Local TTS configuration (engine + installer/voices or server settings all together)
    const localProvider = tts?.getLocalProvider() ?? null;
    const piperCount = localProvider ? localProvider.piper.getCatalog().length : 124;

    const localEngineRow = ui.createSelectSetting<LocalTtsMode>(
      'Local TTS engine',
      'In-app offline neural engine (no server, full MP3 export), local HTTP server, or OS System Speech.',
      settings.speechLocal.mode,
      [
        { value: 'kokoro', label: `Kokoro-82M (${KOKORO_VOICES.length} voices, offline)` },
        { value: 'piper', label: `Piper TTS (${piperCount}+ voices, offline)` },
        { value: 'server', label: 'Local HTTP server' },
        { value: 'browser', label: 'System Speech (OS native)' },
      ],
      asyncHandler(async (val) => {
        if (localProvider) {
          await localProvider.switchMode(val);
        } else {
          await ctx.settings.update((s) => {
            s.speechLocal.mode = val;
          });
        }
        redraw();
      })
    );
    localEngineRow.classList.add('gc-setting-row-stacked');
    parent.append(localEngineRow);

    if (localProvider && (settings.speechLocal.mode === 'kokoro' || settings.speechLocal.mode === 'piper')) {
      const job = localProvider.getInstallJob();
      const kokoroInstalled = localProvider.kokoro.getInstalledVoices().length;
      const kokoroReady = localProvider.kokoro.getReadyQuality(settings.speechLocal.kokoroQuality);
      const piperInstalled = localProvider.piper.getInstalledVoiceKeys().length;
      const totalBytes = localProvider.store.getTotalBytes();

      const statusDesc = job
        ? `Downloading ${job.label}: ${formatBytes(job.loaded)}${job.total > 0 ? ` / ${formatBytes(job.total)}` : ''}…`
        : settings.speechLocal.mode === 'kokoro'
          ? kokoroReady && kokoroInstalled > 0
            ? `Kokoro-82M (${kokoroReady}) ready · ${kokoroInstalled}/${KOKORO_VOICES.length} voice(s) installed · ${formatBytes(totalBytes)}`
            : `No Kokoro voices installed yet. Install Kokoro-82M and any or all ${KOKORO_VOICES.length} voices.`
          : piperInstalled > 0
            ? `Piper TTS ready · ${piperInstalled} voice model(s) installed · ${formatBytes(totalBytes)}`
            : `No Piper voices installed yet. Browse and install from ${piperCount}+ voices across 35+ languages.`;

      const manageRow = ui.createRow('Local voices', statusDesc);
      const manageBtn = document.createElement('button');
      manageBtn.type = 'button';
      manageBtn.className = 'gc-btn gc-btn-primary';
      manageBtn.textContent = 'Manage & install voices…';
      manageBtn.addEventListener('click', () => {
        if (!tts) return;
        const tab = settings.speechLocal.mode === 'piper' ? 'piper' : 'kokoro';
        openLocalVoicesModal(ctx, tts, localProvider, tab, redraw);
      });
      manageRow.control.append(manageBtn);
      parent.append(manageRow.row);
    }

    if (settings.speechLocal.mode === 'browser' && localProvider) {
      const count = localProvider.getSystemVoiceCount();
      if (count === 0) {
        parent.append(
          ui.createBanner(
            'No OS System Speech voices detected in this WebView (common on Linux). Switch Local TTS engine to Kokoro-82M or Piper TTS above for offline neural voices & MP3 export.'
          )
        );
      }
    }

    if (settings.speechLocal.mode === 'server') {
      const presetRow = ui.createRow(
        'Server presets',
        'Pocket TTS (all 27 Kyutai voices), Kokoro-FastAPI (all 54 voices), or OpenedAI / Speaches.'
      );
      presetRow.row.classList.add('gc-setting-row-stacked');
      const presets: ReadonlyArray<{ label: string; url: string; model: string; voice: string }> = [
        { label: 'Pocket TTS', url: 'http://127.0.0.1:8000/tts', model: 'pocket-tts', voice: 'alba' },
        { label: 'Kokoro-FastAPI', url: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart' },
        { label: 'OpenedAI / Speaches', url: 'http://127.0.0.1:8000/v1', model: 'tts-1', voice: 'alloy' },
      ];
      for (const p of presets) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'gc-btn';
        btn.textContent = p.label;
        btn.addEventListener(
          'click',
          asyncHandler(async () => {
            await ctx.settings.update((s) => {
              s.speechLocal.serverUrl = p.url;
              s.speechLocal.serverModel = p.model;
              s.speechLocal.voice = p.voice;
            });
            ctx.notify(`Local TTS server preset applied: ${p.label}`, 2500);
            redraw();
          })
        );
        presetRow.control.append(btn);
      }
      parent.append(presetRow.row);

      parent.append(
        ui.createTextSetting(
          'Local TTS server URL',
          'Base URL of your local TTS server (e.g. http://127.0.0.1:8880/v1 or http://127.0.0.1:8000/tts).',
          settings.speechLocal.serverUrl,
          asyncHandler(async (val) => {
            await ctx.settings.update((s) => {
              s.speechLocal.serverUrl = val.trim();
            });
          })
        ),
        ui.createTextSetting(
          'Local TTS model',
          'Model identifier sent to your local server (e.g. kokoro, pocket-tts, tts-1).',
          settings.speechLocal.serverModel,
          asyncHandler(async (val) => {
            await ctx.settings.update((s) => {
              s.speechLocal.serverModel = val.trim() || 'kokoro';
            });
          })
        ),
        ui.createTextSetting(
          'Custom voice ID (optional)',
          'Override or enter any custom voice name supported by your server.',
          settings.speechLocal.voice,
          asyncHandler(async (val) => {
            await ctx.settings.update((s) => {
              s.speechLocal.voice = val.trim();
            });
            redraw();
          })
        ),
        ui.createTextSetting(
          'Local TTS API key (optional)',
          'Only needed if your local TTS server requires Bearer authentication.',
          settings.speechLocal.serverApiKey,
          asyncHandler(async (val) => {
            await ctx.settings.update((s) => {
              s.speechLocal.serverApiKey = val.trim();
            });
          }),
          true
        )
      );

      if (localProvider) {
        const testRow = ui.createRow(
          'Test server connection',
          'Verify your local TTS server is running and load its full voice list.'
        );
        const testConnBtn = document.createElement('button');
        testConnBtn.type = 'button';
        testConnBtn.className = 'gc-btn gc-btn-primary';
        testConnBtn.textContent = 'Test connection & load voices';
        testConnBtn.addEventListener(
          'click',
          asyncHandler(async () => {
            testConnBtn.disabled = true;
            testConnBtn.textContent = 'Testing…';
            try {
              const res = await localProvider.testConnection();
              ctx.notify(res.message, res.ok ? 4000 : 6000);
              redraw();
            } finally {
              testConnBtn.disabled = false;
              testConnBtn.textContent = 'Test connection & load voices';
            }
          })
        );
        testRow.control.append(testConnBtn);
        parent.append(testRow.row);
      }
    }
  };

  // ── 1. Primary Voice (Notes) — provider + its config + voice all together ─
  const notesHeading = document.createElement('h3');
  notesHeading.className = 'gc-section-title';
  notesHeading.textContent = 'Voice for notes';
  parent.append(notesHeading);

  parent.append(
    ui.createSelectSetting<SpeechProviderId>(
      'Speech provider',
      'Voice service used when reading notes aloud.',
      settings.speechProvider,
      [
        { value: 'openrouter', label: 'OpenRouter' },
        { value: 'openai', label: 'OpenAI' },
        { value: 'local', label: 'Local (offline / self-hosted)' },
      ],
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.speechProvider = val;
        });
        redraw();
      })
    )
  );

  // Active provider settings right under Speech provider (so Local TTS controls stay grouped together!)
  renderProviderConfig(settings.speechProvider);

  // Voice picker + Test voice button right below the active provider controls
  if (tts) {
    const speaker = tts.getSpeaker('notes');
    const problem = speaker.provider.getProblem();
    if (problem) {
      parent.append(ui.createBanner(problem));
    }

    const voices = speaker.provider.getVoices();
    const voiceRow = ui.createRow('Voice', `${speaker.provider.label} · ${speaker.provider.getModelLabel()}`);
    voiceRow.row.classList.add('gc-setting-row-stacked');

    if (voices.length > 0) {
      const sel = document.createElement('select');
      sel.className = 'gc-select';
      sel.setAttribute('aria-label', 'Notes voice');
      for (const v of voices) {
        const opt = document.createElement('option');
        opt.value = v.id;
        opt.textContent = v.label;
        if (v.id === speaker.voice) opt.selected = true;
        sel.append(opt);
      }
      sel.addEventListener(
        'change',
        asyncHandler(async () => {
          await tts.setSpeakerVoice('notes', sel.value);
        })
      );
      voiceRow.control.append(sel);
    } else if (
      speaker.provider.id === 'local' &&
      (settings.speechLocal.mode === 'kokoro' || settings.speechLocal.mode === 'piper')
    ) {
      const localProvider = tts.getLocalProvider();
      if (localProvider) {
        const installBtn = document.createElement('button');
        installBtn.type = 'button';
        installBtn.className = 'gc-btn gc-btn-primary';
        installBtn.textContent = 'Install voices…';
        installBtn.addEventListener('click', () => {
          const tab = settings.speechLocal.mode === 'piper' ? 'piper' : 'kokoro';
          openLocalVoicesModal(ctx, tts, localProvider, tab, redraw);
        });
        voiceRow.control.append(installBtn);
      }
    } else {
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'gc-input';
      inp.value = speaker.voice;
      inp.placeholder = 'Enter voice ID';
      inp.setAttribute('aria-label', 'Notes voice ID');
      inp.addEventListener(
        'change',
        asyncHandler(async () => {
          await tts.setSpeakerVoice('notes', inp.value.trim());
        })
      );
      voiceRow.control.append(inp);
    }

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'gc-btn';
    testBtn.textContent = '▶ Test';
    testBtn.addEventListener(
      'click',
      asyncHandler(async () => {
        await tts.readText(SAMPLE_TEXT, 'notes', 'Voice test');
      })
    );
    voiceRow.control.append(testBtn);
    parent.append(voiceRow.row);
  }

  // ── 2. Per-Use Voice Overrides (AI Answers & Audio Exports) ──────────────
  const usesHeading = document.createElement('h3');
  usesHeading.className = 'gc-section-title';
  usesHeading.textContent = 'Separate voices for AI answers & audio exports';
  parent.append(usesHeading);

  renderUseOverride(parent, ctx, tts, 'answers', 'AI answers voice', 'Voice used when reading AI chat replies.', redraw, ui);
  renderUseOverride(parent, ctx, tts, 'files', 'Audio exports voice', 'Voice used when exporting notes/selections to MP3.', redraw, ui);

  // If an override selects a different provider than Notes, render its configuration neatly here
  const extraProviders = new Set<SpeechProviderId>();
  for (const useKey of ['answers', 'files'] as const) {
    const p = settings.speechUses[useKey].provider;
    if (p && p !== settings.speechProvider) extraProviders.add(p);
  }
  for (const extra of extraProviders) {
    renderProviderConfig(extra);
  }

  // ── 4. Playback, Read-Along & Chunking ───────────────────────────────────
  const playHeading = document.createElement('h3');
  playHeading.className = 'gc-section-title';
  playHeading.textContent = 'Playback & chunking';
  parent.append(playHeading);

  parent.append(
    ui.createRangeSetting(
      'Speech speed',
      'Default playback and export speed multiplier (0.25x to 4.0x).',
      settings.ttsSpeed,
      0.25,
      4.0,
      0.05,
      (v) => `${v.toFixed(2)}x`,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.ttsSpeed = val;
        });
      })
    ),
    ui.createToggleSetting(
      'Read new AI answers automatically',
      'Automatically speak AI responses aloud when they finish streaming.',
      settings.autoReadAnswers,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.autoReadAnswers = val;
        });
      })
    ),
    ui.createToggleSetting(
      'Read-along text strip',
      'Show the currently spoken text live in the floating audio toolbar.',
      settings.readAlongEnabled,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.readAlongEnabled = val;
        });
      })
    ),
    ui.createSelectSetting<AudioControlsVisibility>(
      'Audio controls toolbar',
      'When to display the floating playback controls.',
      settings.audioControlsVisibility,
      [
        { value: 'while-playing', label: 'While playing' },
        { value: 'always', label: 'Always' },
        { value: 'never', label: 'Never' },
      ],
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.audioControlsVisibility = val;
        });
      })
    ),
    ui.createSelectSetting<ChunkStrategy>(
      'Text chunking strategy',
      'How long text is split before synthesis.',
      settings.ttsChunkStrategy,
      [
        { value: 'sentence', label: 'Sentence' },
        { value: 'paragraph', label: 'Paragraph' },
        { value: 'word', label: 'Word' },
        { value: 'none', label: 'None' },
      ],
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.ttsChunkStrategy = val;
        });
      })
    ),
    ui.createRangeSetting(
      'Max chunk size',
      'Maximum characters per synthesis request (capped by provider limit).',
      settings.ttsMaxChunkSize,
      200,
      4096,
      100,
      (v) => `${Math.round(v)} chars`,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.ttsMaxChunkSize = Math.round(val);
        });
      })
    )
  );

  // ── 5. Audio Cache ───────────────────────────────────────────────────────
  const cacheHeading = document.createElement('h3');
  cacheHeading.className = 'gc-section-title';
  cacheHeading.textContent = 'Audio cache';
  parent.append(cacheHeading);

  parent.append(
    ui.createToggleSetting(
      'Enable audio cache',
      'Cache synthesized audio chunks in memory to avoid re-paying for repeated text.',
      settings.ttsCacheEnabled,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.ttsCacheEnabled = val;
        });
        redraw();
      })
    )
  );

  if (settings.ttsCacheEnabled) {
    parent.append(
      ui.createRangeSetting(
        'Max cache size',
        'Maximum memory used by cached speech audio.',
        settings.ttsCacheMaxSize,
        10,
        250,
        10,
        (v) => `${Math.round(v)} MB`,
        asyncHandler(async (val) => {
          await ctx.settings.update((s) => {
            s.ttsCacheMaxSize = Math.round(val);
          });
        })
      )
    );

    if (tts) {
      const stats = tts.getCacheStats();
      const mb = (stats.bytes / (1024 * 1024)).toFixed(2);
      const cacheRow = ui.createRow(
        'Clear speech cache',
        `${stats.entries} cached chunk(s) (${mb} MB) · ${stats.hits} hits / ${stats.misses} misses`
      );
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'gc-btn';
      clearBtn.textContent = 'Clear cache';
      clearBtn.addEventListener('click', () => {
        tts.clearCache();
        ctx.notify('GemTTS audio cache cleared.', 2500);
        redraw();
      });
      cacheRow.control.append(clearBtn);
      parent.append(cacheRow.row);
    }
  }
}

function renderUseOverride(
  parent: HTMLElement,
  ctx: PluginContext,
  tts: GemTtsModule | null,
  use: Exclude<SpeechUse, 'notes'>,
  label: string,
  description: string,
  redraw: () => void,
  ui: TtsSettingHelpers
): void {
  const settings = ctx.settings.get();
  const choice = settings.speechUses[use];

  const row = ui.createRow(label, description);
  if (choice.provider) {
    row.row.classList.add('gc-setting-row-stacked');
  }

  const provSelect = document.createElement('select');
  provSelect.className = 'gc-select';
  provSelect.style.minWidth = '150px';
  provSelect.setAttribute('aria-label', `${label} provider`);
  const provOptions: ReadonlyArray<{ value: SpeechProviderId | ''; label: string }> = [
    { value: '', label: 'Same as notes' },
    { value: 'openrouter', label: 'OpenRouter' },
    { value: 'openai', label: 'OpenAI' },
    { value: 'local', label: 'Local' },
  ];
  for (const opt of provOptions) {
    const el = document.createElement('option');
    el.value = opt.value;
    el.textContent = opt.label;
    if (opt.value === choice.provider) el.selected = true;
    provSelect.append(el);
  }
  provSelect.addEventListener(
    'change',
    asyncHandler(async () => {
      const nextProv = provSelect.value as SpeechProviderId | '';
      await ctx.settings.update((s) => {
        s.speechUses[use] = { provider: nextProv, voice: '' };
      });
      redraw();
    })
  );
  row.control.append(provSelect);

  if (choice.provider && tts) {
    const speaker = tts.getSpeaker(use);
    const voices = speaker.provider.getVoices();
    if (voices.length > 0) {
      const voiceSelect = document.createElement('select');
      voiceSelect.className = 'gc-select';
      voiceSelect.style.minWidth = '150px';
      voiceSelect.setAttribute('aria-label', `${label} voice`);
      for (const v of voices) {
        const el = document.createElement('option');
        el.value = v.id;
        el.textContent = v.label;
        if (v.id === speaker.voice) el.selected = true;
        voiceSelect.append(el);
      }
      voiceSelect.addEventListener(
        'change',
        asyncHandler(async () => {
          await tts.setSpeakerVoice(use, voiceSelect.value);
        })
      );
      row.control.append(voiceSelect);
    }
  }

  parent.append(row.row);
}

function openSpeechModelModal(
  models: SpeechModelInfo[],
  onSelect: (model: SpeechModelInfo) => void
): void {
  const modal = new Modal({ title: 'Choose OpenRouter speech model', width: 580 });

  const search = document.createElement('input');
  search.type = 'text';
  search.className = 'gc-input';
  search.style.width = '100%';
  search.placeholder = 'Search speech models (lowest price first)…';

  const list = document.createElement('div');
  list.className = 'gc-model-picker-list';

  const renderList = (query: string) => {
    list.replaceChildren();
    const q = query.trim().toLowerCase();
    const filtered = q
      ? models.filter(
          (m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q)
        )
      : models;

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'gc-setting-desc';
      empty.style.padding = '16px';
      empty.textContent = 'No matching speech models found.';
      list.append(empty);
      return;
    }

    for (const model of filtered) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'gc-model-picker-item';

      const title = document.createElement('div');
      title.className = 'gc-model-picker-name';
      title.textContent = model.name;

      const meta = document.createElement('div');
      meta.className = 'gc-model-picker-meta';
      const voicesLabel =
        model.voices.length > 0 ? `${model.voices.length} voices` : 'voices not listed';
      meta.textContent = `${describeSpeechPrice(model)} · ${voicesLabel} · ${model.formats.join('/')}`;

      item.append(title, meta);
      item.addEventListener('click', () => {
        onSelect(model);
        modal.close();
      });
      list.append(item);
    }
  };

  search.addEventListener('input', () => renderList(search.value));
  renderList('');

  modal.bodyEl.append(search, list);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gc-btn';
  closeBtn.textContent = 'Cancel';
  closeBtn.addEventListener('click', () => modal.close());
  modal.footerEl.append(closeBtn);

  modal.open();
  window.setTimeout(() => search.focus(), 0);
}
