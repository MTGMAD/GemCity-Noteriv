import type { ChunkStrategy } from '../../types';

const BREAKS: Record<Exclude<ChunkStrategy, 'none'>, RegExp> = {
  sentence: /[.!?…]+["'”’)\]]*\s+|\n+/g,
  paragraph: /\n\s*\n+/g,
  word: /\s+/g,
};

/**
 * Splits text for speech synthesis. Every chunk is a clean slice of the original text,
 * never exceeding `maxSize`.
 */
export class TextChunker {
  static chunkText(text: string, strategy: ChunkStrategy, maxSize: number): string[] {
    const cleanMax = Math.max(50, maxSize);
    const pieces = this.split(text, strategy, cleanMax);

    const chunks: string[] = [];
    let start = 0;
    let end = 0;
    for (const piece of pieces) {
      const pieceEnd = end + piece.length;
      if (end > start && text.slice(start, pieceEnd).trim().length > cleanMax) {
        chunks.push(text.slice(start, end));
        start = end;
      }
      end = pieceEnd;
    }
    chunks.push(text.slice(start, end));
    return chunks.map((c) => c.trim()).filter(Boolean);
  }

  private static split(text: string, strategy: ChunkStrategy, maxSize: number): string[] {
    if (strategy === 'none') {
      return text.length <= maxSize ? [text] : this.split(text, 'sentence', maxSize);
    }

    const pieces: string[] = [];
    let start = 0;
    for (const match of text.matchAll(BREAKS[strategy])) {
      const end = (match.index ?? 0) + match[0].length;
      pieces.push(text.slice(start, end));
      start = end;
    }
    if (start < text.length) pieces.push(text.slice(start));

    return pieces.flatMap((piece) => {
      if (piece.trim().length <= maxSize) return [piece];
      if (strategy === 'paragraph') return this.split(piece, 'sentence', maxSize);
      if (strategy === 'sentence') return this.split(piece, 'word', maxSize);
      const parts: string[] = [];
      for (let i = 0; i < piece.length; i += maxSize) {
        parts.push(piece.slice(i, i + maxSize));
      }
      return parts;
    });
  }
}

/**
 * Cleans raw Markdown into natural spoken text (strips YAML frontmatter, fenced code blocks,
 * embeds, raw URLs, heading hashes, and emphasis syntax while preserving readable text).
 */
export function prepareMarkdownForSpeech(markdown: string): string {
  let text = markdown.replace(/\r\n/g, '\n');

  // Remove YAML frontmatter
  text = text.replace(/^---\n[\s\S]*?\n---\n?/, '');
  // Remove fenced code blocks
  text = text.replace(/```[\s\S]*?```/g, '');
  // Remove embeds ![[...]] and ![alt](url)
  text = text.replace(/!\[\[[^\]]+\]\]/g, '');
  text = text.replace(/!\[[^\]]*\]\([^)]+\)/g, '');
  // Convert wiki links [[target|alias]] -> alias or target
  text = text.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target: string, alias?: string) => alias || target);
  // Convert markdown links [label](url) -> label
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  // Strip heading markers, blockquote markers, and horizontal rules
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  text = text.replace(/^\s*>\s?/gm, '');
  text = text.replace(/^\s*(?:---|\*\*\*|___)\s*$/gm, '');
  // Strip inline code backticks & emphasis markers
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(/(\*\*|__|\*|_|~~)/g, '');
  // Collapse excessive blank lines
  text = text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

  return text;
}
