import { asyncHandler, confirmAction, type PluginContext } from '../core';
import type {
  AudioControlsVisibility,
  ChunkStrategy,
  ClockFormat,
  LocalTtsMode,
  ModuleId,
  ReasoningLevel,
  SpeechProviderId,
  VisionImageQuality,
} from '../types';

type TabId = 'general' | 'player' | 'tts' | 'ai' | 'prompts';

const TABS: ReadonlyArray<{ id: TabId; label: string }> = [
  { id: 'general', label: 'General & modules' },
  { id: 'player', label: 'GemAudio Player' },
  { id: 'tts', label: 'GemTTS' },
  { id: 'ai', label: 'AI & models' },
  { id: 'prompts', label: 'Prompt library' },
];

export const PLUGIN_VERSION = '0.1.0';

/** Renders GemCity's tabbed settings view inside Noteriv's Settings tab container. */
export function renderSettingsTab(container: HTMLElement, ctx: PluginContext): () => void {
  let activeTab: TabId = 'general';

  const draw = () => {
    container.replaceChildren();

    const root = document.createElement('div');
    root.className = 'gc-settings';

    const header = document.createElement('div');
    header.className = 'gc-settings-header';

    const title = document.createElement('h2');
    title.className = 'gc-settings-title';
    title.textContent = 'GemCity';

    const version = document.createElement('span');
    version.className = 'gc-settings-version';
    version.textContent = `v${PLUGIN_VERSION}`;

    header.append(title, version);
    root.append(header);

    const tabBar = document.createElement('div');
    tabBar.className = 'gc-tabs';
    tabBar.setAttribute('role', 'tablist');

    for (const tab of TABS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = tab.id === activeTab ? 'gc-tab is-active' : 'gc-tab';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(tab.id === activeTab));
      btn.dataset.tab = tab.id;
      btn.textContent = tab.label;
      btn.addEventListener('click', () => {
        activeTab = tab.id;
        draw();
      });
      tabBar.append(btn);
    }

    root.append(tabBar);

    const content = document.createElement('div');
    content.className = 'gc-section';

    switch (activeTab) {
      case 'general':
        renderGeneralSection(content, ctx, draw);
        break;
      case 'player':
        renderPlayerSection(content, ctx);
        break;
      case 'tts':
        renderTtsSection(content, ctx, draw);
        break;
      case 'ai':
        renderAiSection(content, ctx);
        break;
      case 'prompts':
        renderPromptsSection(content, ctx);
        break;
    }

    root.append(content);
    container.append(root);
  };

  draw();

  const offModule = ctx.events.on('module-toggled', () => draw());
  return () => {
    offModule();
  };
}

function renderGeneralSection(
  parent: HTMLElement,
  ctx: PluginContext,
  redraw: () => void
): void {
  const settings = ctx.settings.get();

  const modHeading = document.createElement('h3');
  modHeading.className = 'gc-section-title';
  modHeading.textContent = 'Modules';
  parent.append(modHeading);

  const grid = document.createElement('div');
  grid.className = 'gc-module-grid';

  for (const mod of ctx.modules.getStatuses()) {
    const card = document.createElement('div');
    card.className = 'gc-module-card';
    card.dataset.moduleId = mod.id;

    const info = document.createElement('div');
    info.className = 'gc-module-info';

    const hdr = document.createElement('div');
    hdr.className = 'gc-module-header';

    const nameEl = document.createElement('span');
    nameEl.className = 'gc-module-name';
    nameEl.textContent = mod.name;

    const badge = document.createElement('span');
    if (mod.error) {
      badge.className = 'gc-badge gc-badge-err';
      badge.textContent = 'Error';
      badge.title = mod.error;
    } else if (mod.enabled && mod.loaded) {
      badge.className = 'gc-badge gc-badge-on';
      badge.textContent = 'Active';
    } else {
      badge.className = 'gc-badge gc-badge-off';
      badge.textContent = 'Disabled';
    }

    hdr.append(nameEl, badge);

    const desc = document.createElement('div');
    desc.className = 'gc-module-desc';
    desc.textContent = mod.description;

    info.append(hdr, desc);

    const toggle = createToggleControl(
      mod.enabled,
      `Toggle ${mod.name}`,
      asyncHandler(async (checked: boolean) => {
        await ctx.modules.setEnabled(mod.id as ModuleId, checked);
        ctx.api.ui.showNotice(`${mod.name} ${checked ? 'enabled' : 'disabled'}.`, 2500);
      })
    );

    card.append(info, toggle);
    grid.append(card);
  }
  parent.append(grid);

  const folderHeading = document.createElement('h3');
  folderHeading.className = 'gc-section-title';
  folderHeading.textContent = 'Vault folders & chat files';
  parent.append(folderHeading);

  parent.append(
    createTextSetting(
      'Chat save folder',
      'Vault folder where saved Markdown chats are stored.',
      settings.chatSaveFolder,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.chatSaveFolder = val.trim() || 'GemCity/Chats';
        });
      })
    ),
    createTextSetting(
      'Audio save folder',
      'Vault folder where exported MP3s and .gems.json transcripts are stored.',
      settings.audioSaveFolder,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.audioSaveFolder = val.trim() || 'GemCity/Audio';
        });
      })
    ),
    createTextSetting(
      'Prompt library folder',
      'Vault folder where reusable user and system prompts (.md) are stored.',
      settings.promptSaveFolder,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.promptSaveFolder = val.trim() || 'GemCity/Prompts';
        });
      })
    ),
    createTextSetting(
      'Chat filename template',
      'Supports {$topic}, {$date}, and {$time}.',
      settings.chatFilenameTemplate,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.chatFilenameTemplate = val.trim() || '{$topic} {$date} {$time}';
        });
      })
    ),
    createSelectSetting<ClockFormat>(
      'Filename clock format',
      'How {$time} is formatted in saved chat filenames.',
      settings.chatFilenameClock,
      [
        { value: '24', label: '24-hour (14-30)' },
        { value: '12', label: '12-hour (2-30 PM)' },
      ],
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.chatFilenameClock = val;
        });
      })
    ),
    createTextSetting(
      'Default chat tag',
      'Tag added to newly saved chat notes.',
      settings.defaultTag,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.defaultTag = val.trim();
        });
      })
    )
  );

  // Reset settings button
  const resetRow = createRow(
    'Reset GemCity settings',
    'Restore all GemCity settings to their default values.'
  );
  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'gc-btn gc-btn-danger';
  resetBtn.textContent = 'Reset to defaults';
  resetBtn.addEventListener(
    'click',
    asyncHandler(async () => {
      const ok = await confirmAction({
        title: 'Reset GemCity settings?',
        paragraphs: [
          'All GemCity settings (including module toggles, API keys, and folder paths) will be reset to their defaults.',
          'Your notes, saved chats, prompts, and audio files in the vault will not be touched.',
        ],
        confirmLabel: 'Reset settings',
        destructive: true,
      });
      if (!ok) return;
      await ctx.settings.reset();
      await ctx.modules.loadEnabled();
      ctx.api.ui.showNotice('GemCity settings reset to defaults.', 3000);
      redraw();
    })
  );
  resetRow.control.append(resetBtn);
  parent.append(resetRow.row);
}

function renderPlayerSection(parent: HTMLElement, ctx: PluginContext): void {
  const settings = ctx.settings.get();
  if (!settings.modules.gemAudioPlayer) {
    parent.append(
      createBanner('GemAudio Player is currently disabled. Enable it in General & modules.')
    );
  }

  parent.append(
    createRangeSetting(
      'Default volume boost',
      'Default gain multiplier for GemAudio Player (50% to 300%).',
      settings.gemPlayerDefaultGain,
      0.5,
      3.0,
      0.1,
      (v) => `${Math.round(v * 100)}%`,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.gemPlayerDefaultGain = val;
        });
      })
    )
  );
}

function renderTtsSection(
  parent: HTMLElement,
  ctx: PluginContext,
  redraw: () => void
): void {
  const settings = ctx.settings.get();
  if (!settings.modules.gemTts) {
    parent.append(createBanner('GemTTS is currently disabled. Enable it in General & modules.'));
  }

  parent.append(
    createSelectSetting<SpeechProviderId>(
      'Speech provider for notes',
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
    ),
    createSelectSetting<LocalTtsMode>(
      'Local TTS engine',
      'Use built-in system voices offline or connect to a local OpenAI-compatible TTS server (e.g., Kokoro / Pocket TTS).',
      settings.speechLocal.mode,
      [
        { value: 'browser', label: 'System / Web Speech (offline, zero setup)' },
        { value: 'server', label: 'Local TTS HTTP server (OpenAI-compatible)' },
      ],
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.speechLocal.mode = val;
        });
        redraw();
      })
    )
  );

  if (settings.speechLocal.mode === 'server') {
    parent.append(
      createTextSetting(
        'Local TTS server URL',
        'Base URL of your local OpenAI-compatible speech endpoint.',
        settings.speechLocal.serverUrl,
        asyncHandler(async (val) => {
          await ctx.settings.update((s) => {
            s.speechLocal.serverUrl = val.trim();
          });
        })
      )
    );
  }

  parent.append(
    createRangeSetting(
      'Speech speed',
      'Playback speed multiplier (0.25x to 4.0x).',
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
    createToggleSetting(
      'Read new AI answers automatically',
      'Automatically speak AI responses aloud when they finish streaming.',
      settings.autoReadAnswers,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.autoReadAnswers = val;
        });
      })
    ),
    createToggleSetting(
      'Read-along highlighting',
      'Highlight text as it is spoken aloud.',
      settings.readAlongEnabled,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.readAlongEnabled = val;
        });
      })
    ),
    createSelectSetting<AudioControlsVisibility>(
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
    createSelectSetting<ChunkStrategy>(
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
    createToggleSetting(
      'Enable audio cache',
      'Cache synthesized audio chunks locally to avoid re-generating repeated text.',
      settings.ttsCacheEnabled,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.ttsCacheEnabled = val;
        });
      })
    )
  );
}

function renderAiSection(parent: HTMLElement, ctx: PluginContext): void {
  const settings = ctx.settings.get();
  if (!settings.modules.ai) {
    parent.append(createBanner('GemCity AI is currently disabled. Enable it in General & modules.'));
  }

  parent.append(
    createTextSetting(
      'OpenRouter API key',
      'Stored in .noteriv/plugins/gemcity/data.json inside your vault.',
      settings.openRouterApiKey,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.openRouterApiKey = val.trim();
        });
      }),
      true
    ),
    createTextSetting(
      'OpenAI API key',
      'Used for OpenAI chat models and OpenAI speech voices.',
      settings.openAiApiKey,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.openAiApiKey = val.trim();
        });
      }),
      true
    ),
    createTextSetting(
      'Ollama server URL',
      'Local Ollama address (default: http://localhost:11434).',
      settings.ollamaBaseUrl,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.ollamaBaseUrl = val.trim() || 'http://localhost:11434';
        });
      })
    ),
    createTextSetting(
      'LM Studio server URL',
      'Local LM Studio address (default: http://127.0.0.1:1234).',
      settings.lmStudioBaseUrl,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.lmStudioBaseUrl = val.trim() || 'http://127.0.0.1:1234';
        });
      })
    ),
    createSelectSetting<ReasoningLevel>(
      'Default reasoning effort',
      'How hard reasoning models think when no per-model override is set.',
      settings.reasoningLevel,
      [
        { value: 'off', label: 'Off' },
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
        { value: 'max', label: 'Max' },
      ],
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.reasoningLevel = val;
        });
      })
    ),
    createToggleSetting(
      'Enable vision attachments',
      'Allow sending images to vision-capable models.',
      settings.visionEnabled,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.visionEnabled = val;
        });
      })
    ),
    createSelectSetting<VisionImageQuality>(
      'Image compression quality',
      'Quality used when auto-resizing attached images.',
      settings.visionImageQuality,
      [
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ],
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.visionImageQuality = val;
        });
      })
    ),
    createToggleSetting(
      'Show online images in answers',
      'Allow AI answers to load external images from the internet (off by default for privacy).',
      settings.showOnlineImages,
      asyncHandler(async (val) => {
        await ctx.settings.update((s) => {
          s.showOnlineImages = val;
        });
      })
    )
  );
}

function renderPromptsSection(parent: HTMLElement, ctx: PluginContext): void {
  const settings = ctx.settings.get();
  parent.append(
    createBanner(
      `Prompt library folder: "${settings.promptSaveFolder}". Vault-backed user & system prompt management (.md files with {selection} support) arrives in Phase 5.`
    )
  );
}

// ── Reusable Setting Row Builders ────────────────────────────────────────────

function createBanner(text: string): HTMLDivElement {
  const el = document.createElement('div');
  el.className = 'gc-banner gc-banner-warn';
  el.textContent = text;
  return el;
}

function createRow(label: string, description: string) {
  const row = document.createElement('div');
  row.className = 'gc-setting-row';

  const info = document.createElement('div');
  info.className = 'gc-setting-info';

  const labelEl = document.createElement('div');
  labelEl.className = 'gc-setting-label';
  labelEl.textContent = label;

  const descEl = document.createElement('div');
  descEl.className = 'gc-setting-desc';
  descEl.textContent = description;

  info.append(labelEl, descEl);

  const control = document.createElement('div');
  control.className = 'gc-setting-control';

  row.append(info, control);
  return { row, control };
}

function createToggleControl(
  checked: boolean,
  ariaLabel: string,
  onChange: (checked: boolean) => void
): HTMLLabelElement {
  const label = document.createElement('label');
  label.className = 'gc-toggle';

  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.setAttribute('aria-label', ariaLabel);
  input.addEventListener('change', () => onChange(input.checked));

  const track = document.createElement('span');
  track.className = 'gc-toggle-track';

  label.append(input, track);
  return label;
}

function createToggleSetting(
  label: string,
  description: string,
  value: boolean,
  onChange: (checked: boolean) => void
): HTMLDivElement {
  const { row, control } = createRow(label, description);
  control.append(createToggleControl(value, label, onChange));
  return row;
}

function createTextSetting(
  label: string,
  description: string,
  value: string,
  onChange: (value: string) => void,
  secret = false
): HTMLDivElement {
  const { row, control } = createRow(label, description);
  const input = document.createElement('input');
  input.type = secret ? 'password' : 'text';
  input.className = 'gc-input';
  input.value = value;
  input.setAttribute('aria-label', label);
  input.addEventListener('change', () => onChange(input.value));
  control.append(input);
  return row;
}

function createSelectSetting<T extends string>(
  label: string,
  description: string,
  value: T,
  options: ReadonlyArray<{ value: T; label: string }>,
  onChange: (value: T) => void
): HTMLDivElement {
  const { row, control } = createRow(label, description);
  const select = document.createElement('select');
  select.className = 'gc-select';
  select.setAttribute('aria-label', label);
  for (const opt of options) {
    const el = document.createElement('option');
    el.value = opt.value;
    el.textContent = opt.label;
    if (opt.value === value) el.selected = true;
    select.append(el);
  }
  select.addEventListener('change', () => onChange(select.value as T));
  control.append(select);
  return row;
}

function createRangeSetting(
  label: string,
  description: string,
  value: number,
  min: number,
  max: number,
  step: number,
  format: (v: number) => string,
  onChange: (value: number) => void
): HTMLDivElement {
  const { row, control } = createRow(label, description);
  const wrap = document.createElement('div');
  wrap.className = 'gc-range-wrap';

  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.setAttribute('aria-label', label);

  const readout = document.createElement('span');
  readout.className = 'gc-range-value';
  readout.textContent = format(value);

  input.addEventListener('input', () => {
    readout.textContent = format(Number(input.value));
  });
  input.addEventListener('change', () => {
    onChange(Number(input.value));
  });

  wrap.append(input, readout);
  control.append(wrap);
  return row;
}
