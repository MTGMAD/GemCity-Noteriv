import { getErrorMessage, normalizeVaultPath, type PluginContext } from '../../core';
import type { ClockFormat } from '../../types';
import { makeExportTags, type ExportSource } from '../player/audio-details';
import { addTags } from '../player/id3';
import { arrayBufferToBase64 } from './audio-format';
import type { SpeechPlayer } from './speech-player';
import { prepareMarkdownForSpeech } from './text-chunker';

export interface ExportAudioOptions {
  chatModel?: string;
  insertIntoActiveNote?: boolean;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatDayKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatClock(date: Date, clock: ClockFormat): string {
  const h = date.getHours();
  const m = pad2(date.getMinutes());
  const s = pad2(date.getSeconds());
  if (clock === '12') {
    const suffix = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 || 12;
    return `${pad2(h12)}-${m}-${s}-${suffix}`;
  }
  return `${pad2(h)}-${m}-${s}`;
}

/** Extract frontmatter `author`/`authors` and nearest heading above the selection from Markdown. */
export function extractExportSourceFromMarkdown(
  markdown: string | null,
  notePath: string | null,
  selection: string
): ExportSource {
  const source: ExportSource = {};

  if (notePath) {
    const base = notePath.replace(/\\/g, '/').split('/').pop() || '';
    const book = base.replace(/\.(md|markdown)$/i, '').trim();
    if (book) source.book = book;
  }

  if (!markdown) return source;

  // Parse simple YAML frontmatter author / authors
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (fmMatch) {
    const authors: string[] = [];
    const lines = fmMatch[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = /^authors?\s*:\s*(.*)$/i.exec(lines[i].trim());
      if (!m) continue;
      const inlineVal = m[1].trim();
      if (inlineVal) {
        const cleaned = cleanAuthorValue(inlineVal);
        if (cleaned) authors.push(...cleaned);
      } else {
        // YAML list items underneath
        while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) {
          i++;
          const item = lines[i].replace(/^\s*-\s+/, '').trim();
          authors.push(...cleanAuthorValue(item));
        }
      }
    }
    const unique = Array.from(new Set(authors.filter(Boolean)));
    if (unique.length > 0) source.authors = unique;
  }

  // Find last heading above the selected text
  const selPos = selection ? markdown.indexOf(selection) : -1;
  const before = selPos >= 0 ? markdown.slice(0, selPos) : markdown;
  let heading: string | undefined;
  for (const line of before.split(/\r?\n/)) {
    const hm = /^\s{0,3}#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (hm) heading = hm[1].trim();
  }
  if (heading) source.heading = heading;

  return source;
}

function cleanAuthorValue(raw: string): string[] {
  const unbracketed = raw.replace(/^\[|\]$/g, '');
  return unbracketed
    .split(',')
    .map((part) =>
      part
        .trim()
        .replace(/^["']|["']$/g, '')
        .replace(/^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/, (_, link: string, alias?: string) => alias || link)
        .trim()
    )
    .filter(Boolean);
}

function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `~${Math.max(1, Math.round(seconds))}s left`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return secs > 0 ? `~${mins}m ${secs}s left` : `~${mins}m left`;
}

interface ExportProgressUi {
  setStart: (info: {
    providerLabel: string;
    modelLabel: string;
    totalChunks: number;
    concurrency: number;
    isLocalCpu: boolean;
  }) => void;
  setProgress: (completed: number, total: number, stage?: string) => void;
  destroy: () => void;
}

function createExportProgressUi(onCancel: () => void): ExportProgressUi {
  if (typeof document === 'undefined' || !document.body) {
    return { setStart: () => undefined, setProgress: () => undefined, destroy: () => undefined };
  }

  const card = document.createElement('div');
  card.className = 'gc-export-progress';
  card.setAttribute('role', 'status');

  const header = document.createElement('div');
  header.className = 'gc-export-progress-header';

  const titleEl = document.createElement('span');
  titleEl.className = 'gc-export-progress-title';
  titleEl.textContent = 'Exporting audio…';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'gc-btn gc-export-cancel-btn';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', () => {
    cancelBtn.disabled = true;
    cancelBtn.textContent = 'Cancelling…';
    onCancel();
  });

  header.append(titleEl, cancelBtn);

  const barTrack = document.createElement('div');
  barTrack.className = 'gc-export-progress-track';
  const barFill = document.createElement('div');
  barFill.className = 'gc-export-progress-fill';
  barFill.style.width = '4%';
  barTrack.append(barFill);

  const detailEl = document.createElement('div');
  detailEl.className = 'gc-export-progress-detail';
  detailEl.textContent = 'Preparing audio…';

  const tipEl = document.createElement('div');
  tipEl.className = 'gc-export-progress-tip is-hidden';

  card.append(header, barTrack, detailEl, tipEl);
  document.body.append(card);

  let startedAt = Date.now();
  let firstChunkDoneAt = 0;

  return {
    setStart: (info) => {
      startedAt = Date.now();
      firstChunkDoneAt = 0;
      titleEl.textContent = `Exporting · ${info.providerLabel} · ${info.modelLabel}`;
      detailEl.textContent = `Chunk 0 / ${info.totalChunks} (0%)`;
      if (info.isLocalCpu && info.totalChunks > 4) {
        tipEl.classList.remove('is-hidden');
        tipEl.textContent =
          'Running locally on CPU WebAssembly. For faster exports on long notes, try Piper TTS, Local Server, or OpenRouter under Settings → Speech.';
      }
    },
    setProgress: (completed, total, stage) => {
      const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
      barFill.style.width = `${Math.max(4, pct)}%`;
      if (stage) {
        detailEl.textContent = stage;
        return;
      }
      const now = Date.now();
      if (completed === 1 && firstChunkDoneAt === 0) {
        firstChunkDoneAt = now;
      }
      let eta = '';
      if (completed > 0 && completed < total) {
        // After chunk 2+, compute steady rate excluding chunk-1 model warm-up so ETA never jumps wildly.
        const secPerChunk =
          completed >= 2 && firstChunkDoneAt > 0
            ? (now - firstChunkDoneAt) / 1000 / (completed - 1)
            : (now - startedAt) / 1000 / completed;
        eta = formatEta(secPerChunk * (total - completed));
      }
      detailEl.textContent = `Chunk ${completed} / ${total} (${pct}%)${eta ? ` · ${eta}` : ''}`;
    },
    destroy: () => {
      card.remove();
    },
  };
}

/**
 * Exports spoken text to a fully tagged ID3v2.3 MP3 + companion `.gems.json` transcript
 * in `audioSaveFolder` (`GemCity/Audio`), and embeds `![[...]]` into the active note.
 */
export async function exportSelectionToAudio(
  ctx: PluginContext,
  player: SpeechPlayer,
  rawText: string,
  options: ExportAudioOptions = {}
): Promise<string | null> {
  const cleanText = prepareMarkdownForSpeech(rawText);
  if (!cleanText) {
    ctx.notify('GemTTS: No speakable text to export.', 3500);
    return null;
  }

  const settings = ctx.settings.get();
  const folder = normalizeVaultPath(settings.audioSaveFolder || 'GemCity/Audio');
  await ctx.vault.ensureFolder(folder);

  const words = cleanText
    .replace(/[^\w\s-]/g, '')
    .trim()
    .split(/\s+/)
    .slice(0, 5)
    .join('-')
    .toLowerCase();
  const now = new Date();
  const baseName = `${words || 'audio'}-${formatDayKey(now)}-${formatClock(now, settings.chatFilenameClock)}`;

  const noteContent = ctx.api.editor.getContent();
  const source = extractExportSourceFromMarkdown(noteContent, ctx.api.app.currentFile, rawText);

  const placeholder = `> ⏳ GemCity: Exporting audio (${baseName})…`;
  const shouldInsert = options.insertIntoActiveNote !== false && noteContent !== null;
  if (shouldInsert && noteContent !== null) {
    const idx = rawText ? noteContent.indexOf(rawText) : -1;
    if (idx >= 0) {
      const lineStart = noteContent.lastIndexOf('\n', idx - 1) + 1;
      const updated = `${noteContent.slice(0, lineStart)}${placeholder}\n${noteContent.slice(lineStart)}`;
      ctx.api.editor.setContent(updated);
    } else {
      ctx.api.editor.insertAtCursor(`\n${placeholder}\n`);
    }
  }

  const abort = new AbortController();
  const progressUi = createExportProgressUi(() => abort.abort());

  try {
    const { audio, timings } = await player.export(
      cleanText,
      (completed, total, stage) => {
        progressUi.setProgress(completed, total, stage);
      },
      {
        signal: abort.signal,
        onStart: (info) => progressUi.setStart(info),
      }
    );

    if (options.chatModel) {
      timings.chatModel = options.chatModel;
    }

    const tagged = addTags(audio.data, makeExportTags(source, cleanText, timings, now));

    let mp3Path = `${folder}/${baseName}.mp3`;
    for (let i = 1; i <= 999 && (await ctx.vault.exists(mp3Path)); i++) {
      mp3Path = `${folder}/${baseName}-${i}.mp3`;
    }
    const gemsPath = mp3Path.replace(/\.[^.]+$/, '.gems.json');

    const wroteAudio = await ctx.vault.writeBinaryBase64(mp3Path, arrayBufferToBase64(tagged));
    if (!wroteAudio) {
      throw new Error(`Could not write MP3 file to "${mp3Path}".`);
    }
    await ctx.vault.writeText(gemsPath, JSON.stringify(timings, null, 2));

    if (shouldInsert) {
      const latest = ctx.api.editor.getContent();
      if (latest !== null && latest.includes(placeholder)) {
        ctx.api.editor.setContent(latest.replace(placeholder, `![[${mp3Path}]]`));
      } else {
        ctx.api.editor.insertAtCursor(`\n![[${mp3Path}]]\n`);
      }
    }

    ctx.notify(`GemTTS: Exported audio to ${mp3Path}`, 4500);
    return mp3Path;
  } catch (error: unknown) {
    if (shouldInsert) {
      const latest = ctx.api.editor.getContent();
      if (latest !== null && latest.includes(placeholder)) {
        ctx.api.editor.setContent(latest.replace(`\n${placeholder}\n`, '').replace(placeholder, ''));
      }
    }
    if (abort.signal.aborted) {
      ctx.notify('GemTTS: Export cancelled.', 3000);
      return null;
    }
    console.error('GemTTS export failed:', error);
    ctx.notify(`GemTTS export failed: ${getErrorMessage(error)}`, 6000);
    return null;
  } finally {
    progressUi.destroy();
  }
}
