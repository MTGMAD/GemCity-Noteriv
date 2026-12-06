import { normalizeVaultPath } from '../../core';
import type { GemsTimingChunk } from '../../types';

/**
 * Removes all embeds pointing to `audioRelativePath` (either `![[...]]` wiki-embeds or
 * ` ```gemplayer ... ``` ` fenced blocks) from a note's Markdown text.
 * Also cleans up empty lines left behind (and doubled blank lines), matching GemCity's delete-audio.
 */
export function removeAudioEmbedFromMarkdown(markdown: string, audioRelativePath: string): string {
  const cleanTarget = normalizeVaultPath(audioRelativePath).toLowerCase();
  const targetBase = cleanTarget.split('/').pop() || cleanTarget;
  if (!cleanTarget) return markdown;

  const matchesAudioTarget = (rawLink: string): boolean => {
    let link = rawLink.trim();
    const pipe = link.indexOf('|');
    if (pipe >= 0) link = link.slice(0, pipe);
    const hash = link.indexOf('#');
    if (hash >= 0) link = link.slice(0, hash);
    link = normalizeVaultPath(link).toLowerCase();
    if (!link) return false;
    return link === cleanTarget || link === targetBase || link.endsWith(`/${targetBase}`);
  };

  let text = markdown;

  // 1. Remove matching ```gemplayer fenced code blocks
  const fenceRegex = /(^|\n)```gemplayer[ \t]*\n([\s\S]*?)\n```[ \t]*(?=\n|$)/gi;
  text = text.replace(fenceRegex, (fullMatch, leadingBreak: string, body: string) => {
    const line = body
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#'));
    if (!line) return fullMatch;
    const cleaned = line.replace(/^path\s*:\s*/i, '').replace(/^["']|["']$/g, '');
    if (!matchesAudioTarget(cleaned)) return fullMatch;
    return leadingBreak ? '\n' : '';
  });

  // 2. Remove matching ![[...]] embeds (from end to start so offsets stay valid)
  const embedMatches: Array<{ start: number; end: number }> = [];
  const embedRegex = /!\[\[([^\]]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = embedRegex.exec(text)) !== null) {
    if (matchesAudioTarget(m[1])) {
      embedMatches.push({ start: m.index, end: m.index + m[0].length });
    }
  }

  for (const embed of [...embedMatches].sort((a, b) => b.start - a.start)) {
    const lineStart = text.lastIndexOf('\n', embed.start - 1) + 1;
    const nextBreak = text.indexOf('\n', embed.end);
    const lineEnd = nextBreak === -1 ? text.length : nextBreak;
    const rest = text.slice(lineStart, embed.start) + text.slice(embed.end, lineEnd);

    if (rest.trim()) {
      text = text.slice(0, embed.start) + text.slice(embed.end);
    } else if (nextBreak !== -1) {
      text = text.slice(0, lineStart) + text.slice(nextBreak + 1);
      // Collapse doubled blank line left behind
      const isAfterEmpty =
        lineStart >= 2 && text[lineStart - 1] === '\n' && text[lineStart - 2] === '\n';
      const nextLineEnd = text.indexOf('\n', lineStart);
      if (isAfterEmpty && nextLineEnd !== -1 && !text.slice(lineStart, nextLineEnd).trim()) {
        text = text.slice(0, lineStart) + text.slice(nextLineEnd + 1);
      }
    } else {
      text = text.slice(0, Math.max(0, lineStart - 1)) + text.slice(lineEnd);
    }
  }

  return text;
}

/**
 * Rewrites all embeds/links pointing to `oldRelativePath` (`![[...]]`, ` ```gemplayer `, and
 * Markdown `[...](...)` links) to `newRelativePath`, preserving any `#anchor` or `|alias`.
 */
function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function rewriteAudioEmbedInMarkdown(
  markdown: string,
  oldRelativePath: string,
  newRelativePath: string
): string {
  const cleanOld = normalizeVaultPath(safeDecodeUri(oldRelativePath));
  const cleanNew = normalizeVaultPath(safeDecodeUri(newRelativePath));
  if (!cleanOld || !cleanNew || cleanOld === cleanNew) return markdown;

  const cleanOldLower = cleanOld.toLowerCase();
  const oldBaseLower = cleanOldLower.split('/').pop() || cleanOldLower;

  const matchesOldTarget = (rawTarget: string): boolean => {
    const normalized = normalizeVaultPath(safeDecodeUri(rawTarget.trim())).toLowerCase();
    if (!normalized) return false;
    return (
      normalized === cleanOldLower ||
      normalized === oldBaseLower ||
      normalized.endsWith(`/${oldBaseLower}`)
    );
  };

  let text = markdown;

  // 1. Rewrite ```gemplayer fenced code blocks
  const fenceRegex = /(^|\n)(```gemplayer[ \t]*\n)([\s\S]*?)(\n```[ \t]*(?=\n|$))/gi;
  text = text.replace(
    fenceRegex,
    (fullMatch, leadingBreak: string, openFence: string, body: string, closeFence: string) => {
      let changed = false;
      const lines = body.split('\n').map((rawLine) => {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) return rawLine;
        const kvMatch = /^(\s*path\s*:\s*)(["']?)(.+?)(\2)(\s*)$/i.exec(rawLine);
        if (kvMatch) {
          const rawTarget = kvMatch[3].replace(/^!\[\[/, '').replace(/\]\]$/, '');
          if (matchesOldTarget(rawTarget)) {
            changed = true;
            return `${kvMatch[1]}${kvMatch[2]}${cleanNew}${kvMatch[4]}${kvMatch[5]}`;
          }
          return rawLine;
        }
        const bareMatch = /^(\s*)(["']?)(.+?)(\2)(\s*)$/.exec(rawLine);
        if (bareMatch) {
          const isWiki = bareMatch[3].startsWith('![[') && bareMatch[3].endsWith(']]');
          const rawTarget = isWiki ? bareMatch[3].slice(3, -2) : bareMatch[3];
          if (matchesOldTarget(rawTarget)) {
            changed = true;
            const replacement = isWiki ? `![[${cleanNew}]]` : cleanNew;
            return `${bareMatch[1]}${bareMatch[2]}${replacement}${bareMatch[4]}${bareMatch[5]}`;
          }
        }
        return rawLine;
      });
      return changed ? `${leadingBreak}${openFence}${lines.join('\n')}${closeFence}` : fullMatch;
    }
  );

  // 2. Rewrite ![[...]] wiki-embeds (preserving #anchor and |alias)
  text = text.replace(/!\[\[([^\]]+)\]\]/g, (fullMatch, inner: string) => {
    const trimmed = inner.trim();
    const pipeIdx = trimmed.indexOf('|');
    const hashIdx = trimmed.indexOf('#');
    const cutCandidates = [pipeIdx, hashIdx].filter((idx) => idx >= 0);
    const suffixStart = cutCandidates.length > 0 ? Math.min(...cutCandidates) : trimmed.length;
    const rawTarget = trimmed.slice(0, suffixStart);
    const suffix = trimmed.slice(suffixStart);
    if (!matchesOldTarget(rawTarget)) return fullMatch;
    return `![[${cleanNew}${suffix}]]`;
  });

  // 3. Rewrite Markdown audio links ![label](path) or [label](path)
  text = text.replace(/(!?\[[^\]]*\]\()([^)\n]+)(\))/g, (fullMatch, open: string, rawDest: string, close: string) => {
    const trimmed = rawDest.trim();
    const hasAngles = trimmed.startsWith('<') && trimmed.endsWith('>');
    const inner = hasAngles ? trimmed.slice(1, -1).trim() : trimmed;
    let decoded = inner;
    try {
      decoded = decodeURIComponent(inner);
    } catch {
      decoded = inner;
    }
    if (!matchesOldTarget(decoded)) return fullMatch;
    const wasEncoded = inner !== decoded && /%[0-9a-f]{2}/i.test(inner);
    const formatted = wasEncoded
      ? cleanNew
          .split('/')
          .map((seg) => encodeURIComponent(seg))
          .join('/')
      : cleanNew;
    return `${open}${hasAngles ? `<${formatted}>` : formatted}${close}`;
  });

  return text;
}

const MAX_SEGMENT_CHARS = 110;

/**
 * Subdivides long `.gems.json` timing chunks (e.g. 4000-char TTS chunks) into follow-along
 * sentence/clause segments proportionally across `[startTime, startTime + duration]`.
 * Short chunks (<= 110 chars) are kept intact.
 */
export function expandTimingChunks(chunks: GemsTimingChunk[]): GemsTimingChunk[] {
  const out: GemsTimingChunk[] = [];

  for (const chunk of chunks) {
    const raw = (chunk.text || '').replace(/\s+/g, ' ').trim();
    if (!raw) continue;
    const duration = Number.isFinite(chunk.duration) && chunk.duration > 0 ? chunk.duration : 0;
    const startTime = Number.isFinite(chunk.startTime) && chunk.startTime >= 0 ? chunk.startTime : 0;

    if (raw.length <= MAX_SEGMENT_CHARS || duration <= 0) {
      out.push({ text: raw, startTime, duration });
      continue;
    }

    const parts = splitIntoReadableSegments(raw, MAX_SEGMENT_CHARS);
    if (parts.length <= 1) {
      out.push({ text: raw, startTime, duration });
      continue;
    }

    const weights = parts.map((p) => Math.max(1, p.length));
    const totalWeight = weights.reduce((a, b) => a + b, 0);
    let cursor = startTime;

    for (let i = 0; i < parts.length; i++) {
      const segDuration =
        i === parts.length - 1
          ? Math.max(0.05, startTime + duration - cursor)
          : (weights[i] / totalWeight) * duration;
      out.push({ text: parts[i], startTime: cursor, duration: segDuration });
      cursor += segDuration;
    }
  }

  return out;
}

function splitIntoReadableSegments(text: string, maxChars: number): string[] {
  // First split at sentence boundaries (. ! ? …)
  const sentences = text
    .split(/(?<=[.!?…]["”’')\]]*)\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const segments: string[] = [];
  for (const sentence of sentences) {
    if (sentence.length <= maxChars) {
      segments.push(sentence);
      continue;
    }
    // Split overly long sentences at clause boundaries or word boundaries
    const words = sentence.split(/\s+/);
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length > maxChars && current) {
        segments.push(current);
        current = word;
      } else {
        current = candidate;
      }
      if (current.length >= maxChars * 0.65 && /[,;:—–]$/.test(word)) {
        segments.push(current);
        current = '';
      }
    }
    if (current) segments.push(current);
  }
  return segments;
}
