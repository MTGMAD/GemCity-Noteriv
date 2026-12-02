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
