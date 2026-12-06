import { asyncHandler, confirmAction, getErrorMessage, Modal, type PluginContext } from '../core';
import type { GemTtsModule } from '../modules/tts';
import {
  KOKORO_MODELS,
  KOKORO_VOICES,
  type KokoroVoiceInfo,
  type PiperVoiceInfo,
} from '../modules/tts/local/catalog';
import { formatBytes } from '../modules/tts/local/storage';
import type { LocalSpeech } from '../modules/tts/providers/local';
import type { LocalKokoroQuality } from '../types';

type LocalModalTab = 'kokoro' | 'piper';

const SAMPLE_SENTENCE = 'Hello! Here is how I sound.';

export function openLocalVoicesModal(
  ctx: PluginContext,
  _tts: GemTtsModule,
  local: LocalSpeech,
  initialTab: LocalModalTab,
  onClosed?: () => void
): void {
  let closed = false;
  let cleanupOnClose: (() => void) | null = null;
  const modal = new Modal({
    title: 'Manage & install local TTS voices',
    width: 680,
    onClose: () => {
      if (closed) return;
      closed = true;
      cleanupOnClose?.();
      onClosed?.();
    },
  });

  let activeTab: LocalModalTab = initialTab;
  let searchQuery = '';
  let languageFilter = 'all';
  let qualityFilter = 'all';
  let installedOnly = false;
  let previewingId: string | null = null;

  const progressBox = document.createElement('div');
  progressBox.className = 'gc-local-progress is-hidden';

  const progressText = document.createElement('div');
  progressText.className = 'gc-local-progress-text';

  const progressTrack = document.createElement('div');
  progressTrack.className = 'gc-local-progress-track';
  const progressFill = document.createElement('div');
  progressFill.className = 'gc-local-progress-fill';
  progressTrack.append(progressFill);

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'gc-btn gc-btn-danger';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', () => local.cancelInstall());

  const progressTop = document.createElement('div');
  progressTop.className = 'gc-local-progress-top';
  progressTop.append(progressText, cancelBtn);
  progressBox.append(progressTop, progressTrack);

  const tabBar = document.createElement('div');
  tabBar.className = 'gc-tabs';

  const contentHost = document.createElement('div');
  contentHost.className = 'gc-local-modal-content';

  const footerUsage = document.createElement('span');
  footerUsage.className = 'gc-setting-desc';
  footerUsage.style.marginRight = 'auto';

  const updateProgress = () => {
    const job = local.getInstallJob();
    if (!job) {
      progressBox.classList.add('is-hidden');
      return;
    }
    progressBox.classList.remove('is-hidden');
    const pct = job.total > 0 ? Math.min(100, Math.round((job.loaded / job.total) * 100)) : 0;
    const isCount = job.total > 0 && job.total <= 100 && job.loaded <= job.total;
    const detail = isCount
      ? `${job.loaded} / ${job.total}`
      : job.total > 0
        ? `${formatBytes(job.loaded)} / ${formatBytes(job.total)} (${pct}%)`
        : formatBytes(job.loaded);
    progressText.textContent = `${job.label} — ${detail}`;
    progressFill.style.width = `${pct}%`;
  };

  const updateFooterUsage = () => {
    const totalBytes = local.store.getTotalBytes();
    const kokoroCount = local.kokoro.getInstalledVoices().length;
    const piperCount = local.piper.getInstalledVoiceKeys().length;
    footerUsage.textContent = `Local storage: ${formatBytes(totalBytes)} · Kokoro: ${kokoroCount} voice(s) · Piper: ${piperCount} voice(s)`;
  };

  let activePreviewAudio: HTMLAudioElement | null = null;
  let activePreviewUrl: string | null = null;
  let previewAbort: AbortController | null = null;

  const stopPreviewAudio = () => {
    previewAbort?.abort();
    previewAbort = null;
    if (activePreviewAudio) {
      try {
        activePreviewAudio.pause();
      } catch {
        // Ignore pause errors
      }
      activePreviewAudio = null;
    }
    if (activePreviewUrl) {
      try {
        URL.revokeObjectURL(activePreviewUrl);
      } catch {
        // Ignore revoke errors
      }
      activePreviewUrl = null;
    }
  };

  const runPreview = async (mode: 'kokoro' | 'piper', voiceId: string, btn: HTMLButtonElement) => {
    if (previewingId === voiceId) {
      stopPreviewAudio();
      previewingId = null;
      if (btn.isConnected) {
        btn.disabled = local.getInstallJob() !== null;
        btn.textContent = '▶ Preview';
      }
      return;
    }
    stopPreviewAudio();
    previewingId = voiceId;
    btn.disabled = true;
    btn.textContent = '⏳…';
    const abort = new AbortController();
    previewAbort = abort;
    try {
      const audio = await local.previewVoice(mode, voiceId, SAMPLE_SENTENCE, abort.signal);
      if (abort.signal.aborted) return;
      if (btn.isConnected) {
        btn.disabled = false;
        btn.textContent = '■ Stop';
      }
      const blob = new Blob([audio.data], { type: audio.mimeType });
      const url = URL.createObjectURL(blob);
      activePreviewUrl = url;
      const el = new Audio(url);
      activePreviewAudio = el;
      await new Promise<void>((resolve) => {
        el.onended = () => resolve();
        el.onerror = () => resolve();
        el.onpause = () => resolve();
        const p = el.play();
        if (p && typeof p.catch === 'function') {
          p.catch(() => resolve());
        }
      });
    } catch (error: unknown) {
      if (!abort.signal.aborted) {
        ctx.notify(`Preview failed: ${getErrorMessage(error)}`, 5000);
      }
    } finally {
      if (previewingId === voiceId) {
        previewingId = null;
      }
      if (btn.isConnected) {
        btn.disabled = local.getInstallJob() !== null;
        btn.textContent = '▶ Preview';
      }
    }
  };

  const renderTabs = () => {
    tabBar.replaceChildren();
    const activeMode = ctx.settings.get().speechLocal.mode;
    const tabs: Array<{ id: LocalModalTab; label: string }> = [
      {
        id: 'kokoro',
        label: `Kokoro-82M (${KOKORO_VOICES.length})${activeMode === 'kokoro' ? ' ✓' : ''}`,
      },
      {
        id: 'piper',
        label: `Piper TTS (${local.piper.getCatalog().length})${activeMode === 'piper' ? ' ✓' : ''}`,
      },
    ];
    for (const t of tabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `gc-tab${activeTab === t.id ? ' is-active' : ''}`;
      btn.textContent = t.label;
      btn.addEventListener('click', () => {
        if (activeTab === t.id) return;
        activeTab = t.id;
        searchQuery = '';
        languageFilter = 'all';
        qualityFilter = 'all';
        render();
      });
      tabBar.append(btn);
    }
  };

  const renderKokoroTab = (host: HTMLElement) => {
    const busy = local.getInstallJob() !== null;
    const settings = ctx.settings.get();
    const quality = settings.speechLocal.kokoroQuality;
    const variant = KOKORO_MODELS[quality];
    const modelInstalled = local.kokoro.isModelInstalled(quality);

    // Engine header card
    const engineCard = document.createElement('div');
    engineCard.className = 'gc-local-engine-card';

    const engineInfo = document.createElement('div');
    engineInfo.className = 'gc-setting-info';
    const engineTitle = document.createElement('div');
    engineTitle.className = 'gc-setting-label';
    engineTitle.textContent = `Kokoro-82M Neural Engine — ${modelInstalled ? 'Installed ✓' : 'Not installed'}`;
    const engineDesc = document.createElement('div');
    engineDesc.className = 'gc-setting-desc';
    engineDesc.textContent = `${variant.description} Shared ONNX + eSpeak-NG WASM runtime (~28 MB) downloads once and works 100% offline.`;
    engineInfo.append(engineTitle, engineDesc);

    const engineControls = document.createElement('div');
    engineControls.className = 'gc-local-btn-group';

    const qualSelect = document.createElement('select');
    qualSelect.className = 'gc-select';
    qualSelect.disabled = busy;
    qualSelect.setAttribute('aria-label', 'Kokoro model precision');
    for (const q of ['q8', 'fp32'] as const) {
      const opt = document.createElement('option');
      opt.value = q;
      opt.textContent = KOKORO_MODELS[q].label;
      if (q === quality) opt.selected = true;
      qualSelect.append(opt);
    }
    qualSelect.addEventListener(
      'change',
      asyncHandler(async () => {
        await ctx.settings.update((s) => {
          s.speechLocal.kokoroQuality = qualSelect.value as LocalKokoroQuality;
        });
        render();
      })
    );

    const modelBtn = document.createElement('button');
    modelBtn.type = 'button';
    modelBtn.className = modelInstalled ? 'gc-btn' : 'gc-btn gc-btn-primary';
    modelBtn.disabled = busy;
    modelBtn.textContent = modelInstalled ? 'Remove engine' : `Install engine (${formatBytes(variant.sizeBytes)})`;
    modelBtn.addEventListener(
      'click',
      asyncHandler(async () => {
        if (modelInstalled) {
          await local.kokoro.removeModel(quality);
          ctx.notify(`Removed Kokoro-82M (${quality}) engine.`, 3000);
          render();
        } else {
          try {
            await local.installKokoroModel(quality);
            ctx.notify(`Kokoro-82M (${quality}) engine installed.`, 3500);
          } catch (error: unknown) {
            ctx.notify(`Kokoro install failed: ${getErrorMessage(error)}`, 5500);
          }
          render();
        }
      })
    );

    if (settings.speechLocal.mode !== 'kokoro' && local.kokoro.getInstalledVoices().length > 0) {
      const useKokoroBtn = document.createElement('button');
      useKokoroBtn.type = 'button';
      useKokoroBtn.className = 'gc-btn gc-btn-primary';
      useKokoroBtn.textContent = 'Use Kokoro-82M';
      useKokoroBtn.addEventListener(
        'click',
        asyncHandler(async () => {
          await local.switchMode('kokoro');
          ctx.notify('Switched Local TTS engine to Kokoro-82M.', 2500);
          render();
        })
      );
      engineControls.append(useKokoroBtn);
    }

    engineControls.append(qualSelect, modelBtn);
    engineCard.append(engineInfo, engineControls);
    host.append(engineCard);

    // Filter + Bulk Action toolbar
    const rawLanguages = Array.from(new Set(KOKORO_VOICES.map((v) => v.language)));
    const languages = ['English (All)', ...rawLanguages];
    const filterBar = buildFilterBar({
      searchQuery,
      onSearch: (q) => {
        searchQuery = q;
        renderList();
      },
      languages,
      languageFilter,
      onLanguage: (lang) => {
        languageFilter = lang;
        renderList();
      },
      installedOnly,
      onInstalledOnly: (checked) => {
        installedOnly = checked;
        renderList();
      },
    });
    host.append(filterBar);

    // Bulk install actions
    const bulkRow = document.createElement('div');
    bulkRow.className = 'gc-local-btn-group';

    const englishIds = KOKORO_VOICES.filter((v) => v.language.startsWith('English')).map((v) => v.id);
    const allIds = KOKORO_VOICES.map((v) => v.id);

    const installEngBtn = document.createElement('button');
    installEngBtn.type = 'button';
    installEngBtn.className = 'gc-btn gc-btn-primary';
    installEngBtn.disabled = busy;
    installEngBtn.textContent = `Install all English (${englishIds.length})`;
    installEngBtn.addEventListener(
      'click',
      asyncHandler(async () => {
        try {
          await local.installKokoroVoices(englishIds, quality);
          ctx.notify(`Installed all ${englishIds.length} English Kokoro voices!`, 4000);
        } catch (error: unknown) {
          ctx.notify(`Install failed: ${getErrorMessage(error)}`, 5500);
        }
        render();
      })
    );

    const installAllBtn = document.createElement('button');
    installAllBtn.type = 'button';
    installAllBtn.className = 'gc-btn';
    installAllBtn.disabled = busy;
    installAllBtn.textContent = `Install all ${allIds.length} voices`;
    installAllBtn.addEventListener(
      'click',
      asyncHandler(async () => {
        try {
          await local.installKokoroVoices(allIds, quality);
          ctx.notify(`Installed all ${allIds.length} Kokoro voices!`, 4000);
        } catch (error: unknown) {
          ctx.notify(`Install failed: ${getErrorMessage(error)}`, 5500);
        }
        render();
      })
    );

    const removeAllBtn = document.createElement('button');
    removeAllBtn.type = 'button';
    removeAllBtn.className = 'gc-btn';
    removeAllBtn.disabled = busy || local.kokoro.getInstalledVoices().length === 0;
    removeAllBtn.textContent = 'Remove all voices';
    removeAllBtn.addEventListener(
      'click',
      asyncHandler(async () => {
        await local.kokoro.removeAllVoices();
        ctx.notify('Removed all installed Kokoro voices.', 3000);
        render();
      })
    );

    bulkRow.append(installEngBtn, installAllBtn, removeAllBtn);
    host.append(bulkRow);

    const listEl = document.createElement('div');
    listEl.className = 'gc-local-voice-list';
    host.append(listEl);

    const renderList = () => {
      listEl.replaceChildren();
      const q = searchQuery.trim().toLowerCase();
      const filtered: KokoroVoiceInfo[] = KOKORO_VOICES.filter((v) => {
        if (languageFilter === 'English (All)') {
          if (!v.language.startsWith('English')) return false;
        } else if (languageFilter !== 'all' && v.language !== languageFilter) {
          return false;
        }
        if (installedOnly && !local.kokoro.isVoiceInstalled(v.id)) return false;
        if (
          q &&
          !v.name.toLowerCase().includes(q) &&
          !v.id.toLowerCase().includes(q) &&
          !v.language.toLowerCase().includes(q) &&
          !v.gender.toLowerCase().includes(q)
        ) {
          return false;
        }
        return true;
      });

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'gc-setting-desc';
        empty.style.padding = '16px';
        empty.textContent = 'No Kokoro voices match your filter.';
        listEl.append(empty);
        return;
      }

      for (const voice of filtered) {
        const installed = local.kokoro.isVoiceInstalled(voice.id);
        const row = document.createElement('div');
        row.className = 'gc-local-voice-row';

        const info = document.createElement('div');
        info.className = 'gc-local-voice-info';
        const title = document.createElement('div');
        title.className = 'gc-local-voice-title';
        title.textContent = `${voice.name} (${voice.id})`;
        if (installed) {
          const badge = document.createElement('span');
          badge.className = 'gc-badge gc-badge-on';
          badge.textContent = 'Installed';
          title.append(badge);
        }
        const meta = document.createElement('div');
        meta.className = 'gc-setting-desc';
        meta.textContent = `${voice.language} · ${voice.gender} · Grade ${voice.grade} · ${formatBytes(voice.sizeBytes)}`;
        info.append(title, meta);

        const actions = document.createElement('div');
        actions.className = 'gc-local-btn-group';

        if (installed && modelInstalled) {
          const prevBtn = document.createElement('button');
          prevBtn.type = 'button';
          prevBtn.className = 'gc-btn';
          prevBtn.disabled = busy || previewingId !== null;
          prevBtn.textContent = previewingId === voice.id ? '…' : '▶ Preview';
          prevBtn.addEventListener(
            'click',
            asyncHandler(() => runPreview('kokoro', voice.id, prevBtn))
          );
          actions.append(prevBtn);
        }

        const actBtn = document.createElement('button');
        actBtn.type = 'button';
        actBtn.className = installed ? 'gc-btn' : 'gc-btn gc-btn-primary';
        actBtn.disabled = busy;
        actBtn.textContent = installed ? 'Remove' : 'Install';
        actBtn.addEventListener(
          'click',
          asyncHandler(async () => {
            if (installed) {
              await local.kokoro.removeVoice(voice.id);
              ctx.notify(`Removed voice ${voice.name}.`, 2500);
            } else {
              try {
                await local.installKokoroVoices([voice.id], quality);
                ctx.notify(`Installed Kokoro voice ${voice.name}.`, 3000);
              } catch (error: unknown) {
                ctx.notify(`Install failed: ${getErrorMessage(error)}`, 5500);
              }
            }
            render();
          })
        );
        actions.append(actBtn);

        row.append(info, actions);
        listEl.append(row);
      }
    };

    renderList();
  };

  const renderPiperTab = (host: HTMLElement) => {
    const busy = local.getInstallJob() !== null;
    const settings = ctx.settings.get();
    const catalog = local.piper.getCatalog();

    // Header bar with live HuggingFace catalog refresh + explicit Use Piper button
    const engineCard = document.createElement('div');
    engineCard.className = 'gc-local-engine-card';

    const engineInfo = document.createElement('div');
    engineInfo.className = 'gc-setting-info';
    const engineTitle = document.createElement('div');
    engineTitle.className = 'gc-setting-label';
    engineTitle.textContent = `Piper VITS Neural TTS — ${catalog.length} voices available`;
    const engineDesc = document.createElement('div');
    engineDesc.className = 'gc-setting-desc';
    engineDesc.textContent =
      'Fast CPU neural voices across 35+ languages. Each voice downloads once (~15–65 MB) and runs 100% offline. Multi-speaker models unlock all speakers.';
    engineInfo.append(engineTitle, engineDesc);

    const piperControls = document.createElement('div');
    piperControls.className = 'gc-local-btn-group';

    if (settings.speechLocal.mode !== 'piper' && local.piper.getInstalledVoiceKeys().length > 0) {
      const usePiperBtn = document.createElement('button');
      usePiperBtn.type = 'button';
      usePiperBtn.className = 'gc-btn gc-btn-primary';
      usePiperBtn.textContent = 'Use Piper TTS';
      usePiperBtn.addEventListener(
        'click',
        asyncHandler(async () => {
          await local.switchMode('piper');
          ctx.notify('Switched Local TTS engine to Piper TTS.', 2500);
          render();
        })
      );
      piperControls.append(usePiperBtn);
    }

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'gc-btn';
    refreshBtn.disabled = busy;
    refreshBtn.textContent = 'Refresh full catalog';
    refreshBtn.addEventListener(
      'click',
      asyncHandler(async () => {
        refreshBtn.disabled = true;
        refreshBtn.textContent = 'Refreshing…';
        try {
          const refreshed = await local.piper.refreshCatalog();
          ctx.notify(`Loaded ${refreshed.length} Piper voices from HuggingFace.`, 3500);
          render();
        } catch (error: unknown) {
          ctx.notify(`Catalog refresh failed: ${getErrorMessage(error)}`, 5000);
          refreshBtn.disabled = false;
          refreshBtn.textContent = 'Refresh full catalog';
        }
      })
    );
    piperControls.append(refreshBtn);
    engineCard.append(engineInfo, piperControls);
    host.append(engineCard);

    // Filter bar with English (All) + specific language/country + quality dropdowns
    const specificLanguages = Array.from(
      new Set(catalog.map((v) => (v.country ? `${v.language} (${v.country})` : v.language)))
    ).sort();
    const languages = ['English (All)', ...specificLanguages];
    const qualities = ['high', 'medium', 'low', 'x_low'];

    const filterBar = buildFilterBar({
      searchQuery,
      onSearch: (q) => {
        searchQuery = q;
        renderList();
      },
      languages,
      languageFilter,
      onLanguage: (lang) => {
        languageFilter = lang;
        renderList();
      },
      qualities,
      qualityFilter,
      onQuality: (qual) => {
        qualityFilter = qual;
        renderList();
      },
      installedOnly,
      onInstalledOnly: (checked) => {
        installedOnly = checked;
        renderList();
      },
    });
    host.append(filterBar);

    const listEl = document.createElement('div');
    listEl.className = 'gc-local-voice-list';
    host.append(listEl);

    const renderList = () => {
      listEl.replaceChildren();
      const q = searchQuery.trim().toLowerCase();
      const filtered: PiperVoiceInfo[] = catalog.filter((v) => {
        const langLabel = v.country ? `${v.language} (${v.country})` : v.language;
        if (languageFilter === 'English (All)') {
          if (!v.language.toLowerCase().startsWith('english') && !v.langCode.toLowerCase().startsWith('en')) {
            return false;
          }
        } else if (languageFilter !== 'all' && langLabel !== languageFilter) {
          return false;
        }
        if (qualityFilter !== 'all' && v.quality !== qualityFilter) return false;
        if (installedOnly && !local.piper.isVoiceInstalled(v.key)) return false;
        if (
          q &&
          !v.key.toLowerCase().includes(q) &&
          !v.name.toLowerCase().includes(q) &&
          !langLabel.toLowerCase().includes(q)
        ) {
          return false;
        }
        return true;
      });

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'gc-setting-desc';
        empty.style.padding = '16px';
        empty.textContent = 'No Piper voices match your filter.';
        listEl.append(empty);
        return;
      }

      for (const voice of filtered) {
        const installed = local.piper.isVoiceInstalled(voice.key);
        const row = document.createElement('div');
        row.className = 'gc-local-voice-row';

        const info = document.createElement('div');
        info.className = 'gc-local-voice-info';
        const title = document.createElement('div');
        title.className = 'gc-local-voice-title';
        title.textContent = `${voice.name} (${voice.key})`;
        if (installed) {
          const badge = document.createElement('span');
          badge.className = 'gc-badge gc-badge-on';
          badge.textContent = 'Installed';
          title.append(badge);
        }
        const meta = document.createElement('div');
        meta.className = 'gc-setting-desc';
        const langText = voice.country ? `${voice.language} (${voice.country})` : voice.language;
        const speakerNote = voice.numSpeakers > 1 ? ` · ${voice.numSpeakers} speakers` : '';
        meta.textContent = `${langText} · ${voice.quality}${speakerNote} · ${formatBytes(voice.sizeBytes)}`;
        info.append(title, meta);

        const actions = document.createElement('div');
        actions.className = 'gc-local-btn-group';

        if (installed) {
          const prevBtn = document.createElement('button');
          prevBtn.type = 'button';
          prevBtn.className = 'gc-btn';
          prevBtn.disabled = busy || previewingId !== null;
          prevBtn.textContent = previewingId === voice.key ? '…' : '▶ Preview';
          prevBtn.addEventListener(
            'click',
            asyncHandler(() => runPreview('piper', voice.key, prevBtn))
          );
          actions.append(prevBtn);
        }

        const actBtn = document.createElement('button');
        actBtn.type = 'button';
        actBtn.className = installed ? 'gc-btn' : 'gc-btn gc-btn-primary';
        actBtn.disabled = busy;
        actBtn.textContent = installed ? 'Remove' : 'Install';
        actBtn.addEventListener(
          'click',
          asyncHandler(async () => {
            if (installed) {
              await local.piper.removeVoice(voice.key);
              ctx.notify(`Removed Piper voice ${voice.name}.`, 2500);
            } else {
              try {
                await local.installPiperVoice(voice);
                await local.switchMode('piper');
                ctx.notify(`Installed Piper voice ${voice.name} and switched to Piper TTS.`, 3500);
              } catch (error: unknown) {
                ctx.notify(`Install failed: ${getErrorMessage(error)}`, 5500);
              }
            }
            render();
          })
        );
        actions.append(actBtn);

        row.append(info, actions);
        listEl.append(row);
      }
    };

    renderList();
  };

  const render = () => {
    renderTabs();
    updateProgress();
    updateFooterUsage();
    contentHost.replaceChildren();
    if (activeTab === 'kokoro') {
      renderKokoroTab(contentHost);
    } else {
      renderPiperTab(contentHost);
    }
  };

  const unsub = local.onChange(() => {
    updateProgress();
    updateFooterUsage();
  });

  modal.bodyEl.append(tabBar, progressBox, contentHost);

  const clearAllBtn = document.createElement('button');
  clearAllBtn.type = 'button';
  clearAllBtn.className = 'gc-btn gc-btn-danger';
  clearAllBtn.textContent = 'Clear all local TTS data';
  clearAllBtn.addEventListener(
    'click',
    asyncHandler(async () => {
      const ok = await confirmAction({
        title: 'Clear all local TTS data?',
        paragraphs: [
          'This deletes all downloaded Kokoro & Piper models, voices, and cached WASM runtimes.',
        ],
        confirmLabel: 'Clear all',
        destructive: true,
      });
      if (!ok) return;
      await local.clearAllLocalStorage();
      ctx.notify('All local TTS data cleared.', 3000);
      render();
    })
  );

  cleanupOnClose = () => {
    stopPreviewAudio();
    unsub();
  };

  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  doneBtn.className = 'gc-btn gc-btn-primary';
  doneBtn.textContent = 'Done';
  doneBtn.addEventListener('click', () => {
    modal.close();
  });

  modal.footerEl.append(footerUsage, clearAllBtn, doneBtn);
  render();
  modal.open();
}

interface FilterBarOptions {
  searchQuery: string;
  onSearch: (q: string) => void;
  languages: string[];
  languageFilter: string;
  onLanguage: (lang: string) => void;
  qualities?: string[];
  qualityFilter?: string;
  onQuality?: (q: string) => void;
  installedOnly: boolean;
  onInstalledOnly: (checked: boolean) => void;
}

function buildFilterBar(opts: FilterBarOptions): HTMLDivElement {
  const bar = document.createElement('div');
  bar.className = 'gc-local-filter-bar';

  const search = document.createElement('input');
  search.type = 'text';
  search.className = 'gc-input';
  search.placeholder = 'Search voices or languages…';
  search.value = opts.searchQuery;
  search.addEventListener('input', () => opts.onSearch(search.value));
  bar.append(search);

  const langSel = document.createElement('select');
  langSel.className = 'gc-select';
  langSel.setAttribute('aria-label', 'Filter by language');
  const allLang = document.createElement('option');
  allLang.value = 'all';
  allLang.textContent = 'All languages';
  langSel.append(allLang);
  for (const lang of opts.languages) {
    const opt = document.createElement('option');
    opt.value = lang;
    opt.textContent = lang;
    if (lang === opts.languageFilter) opt.selected = true;
    langSel.append(opt);
  }
  langSel.addEventListener('change', () => opts.onLanguage(langSel.value));
  bar.append(langSel);

  if (opts.qualities && opts.onQuality) {
    const qualSel = document.createElement('select');
    qualSel.className = 'gc-select';
    qualSel.setAttribute('aria-label', 'Filter by quality');
    const allQual = document.createElement('option');
    allQual.value = 'all';
    allQual.textContent = 'All qualities';
    qualSel.append(allQual);
    for (const q of opts.qualities) {
      const opt = document.createElement('option');
      opt.value = q;
      opt.textContent = q;
      if (q === opts.qualityFilter) opt.selected = true;
      qualSel.append(opt);
    }
    qualSel.addEventListener('change', () => opts.onQuality?.(qualSel.value));
    bar.append(qualSel);
  }

  const instLabel = document.createElement('label');
  instLabel.className = 'gc-local-check';
  const instBox = document.createElement('input');
  instBox.type = 'checkbox';
  instBox.checked = opts.installedOnly;
  instBox.addEventListener('change', () => opts.onInstalledOnly(instBox.checked));
  instLabel.append(instBox, document.createTextNode('Installed only'));
  bar.append(instLabel);

  return bar;
}
