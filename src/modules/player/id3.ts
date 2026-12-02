/**
 * ID3v2.3 writer and ID3v2.3/2.4 reader for MP3 audiobook metadata.
 * Supports title (TIT2), album/book (TALB), artists/authors (TPE1),
 * narrator (TCOM), year (TYER/TDRC), comment (COMM), lyrics/text (USLT), and software (TSSE).
 */

export interface AudioTags {
  title?: string;
  album?: string;
  artists?: string[];
  narrator?: string;
  year?: string;
  comment?: string;
  text?: string;
  software?: string;
}

const HEADER_SIZE = 10;

export function addTags(audio: ArrayBuffer, tags: AudioTags): ArrayBuffer {
  const frames: Uint8Array[] = [];
  const pushText = (id: string, value: string | undefined) => {
    if (value) frames.push(buildFrame(id, concatBytes([Uint8Array.of(1), encodeUtf16(value)])));
  };

  pushText('TIT2', tags.title);
  pushText('TALB', tags.album);
  pushText('TPE1', tags.artists?.filter(Boolean).join('/'));
  pushText('TCOM', tags.narrator);
  pushText('TYER', tags.year);
  pushText('TSSE', tags.software);

  const pushLong = (id: string, value: string | undefined) => {
    if (value) {
      frames.push(
        buildFrame(
          id,
          concatBytes([
            Uint8Array.of(1),
            encodeAscii('eng'),
            encodeUtf16(''),
            Uint8Array.of(0, 0),
            encodeUtf16(value),
          ])
        )
      );
    }
  };
  pushLong('COMM', tags.comment);
  pushLong('USLT', tags.text);

  const body = concatBytes(frames);
  const header = concatBytes([encodeAscii('ID3'), Uint8Array.of(3, 0, 0), toSyncsafe(body.length)]);
  const audioBytes = new Uint8Array(audio);
  const sound = audioBytes.subarray(getTagSize(audioBytes) ?? 0);
  const out = concatBytes([header, body, sound]);
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
}

export function getTagSize(start: Uint8Array): number | null {
  if (start.length < HEADER_SIZE || start[0] !== 0x49 || start[1] !== 0x44 || start[2] !== 0x33) {
    return null;
  }
  if (start.slice(6, 10).some((b) => b > 0x7f)) return null;
  const size = (start[6] << 21) | (start[7] << 14) | (start[8] << 7) | start[9];
  const hasFooter = start[3] === 4 && (start[5] & 0x10) !== 0;
  return HEADER_SIZE + size + (hasFooter ? HEADER_SIZE : 0);
}

export function readTags(data: Uint8Array): AudioTags | null {
  const size = getTagSize(data);
  const version = data[3];
  if (size === null || (version !== 3 && version !== 4)) return null;

  const flags = data[5];
  let body = data.subarray(HEADER_SIZE, Math.min(size, data.length));
  if ((flags & 0x80) !== 0 && version === 3) body = resync(body);

  let at = 0;
  if ((flags & 0x40) !== 0) {
    if (body.length < 4) return null;
    const view = new DataView(body.buffer, body.byteOffset, body.length);
    at = version === 4 ? readSyncsafe(body, 0) : view.getUint32(0) + 4;
  }

  const tags: AudioTags = {};
  while (at + HEADER_SIZE <= body.length) {
    const id = fromCodes(Array.from(body.subarray(at, at + 4)));
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const frameSize =
      version === 4
        ? readSyncsafe(body, at + 4)
        : new DataView(body.buffer, body.byteOffset + at + 4, 4).getUint32(0);
    const frameFlags = body[at + 9];
    const content = body.subarray(at + HEADER_SIZE, at + HEADER_SIZE + frameSize);
    at += HEADER_SIZE + frameSize;

    if ((frameFlags & (version === 4 ? 0x0e : 0xc0)) !== 0) continue;
    if (content.length < frameSize || frameSize < 1) continue;
    parseFrame(tags, id, content, version);
  }

  return Object.keys(tags).length > 0 ? tags : null;
}

function buildFrame(id: string, content: Uint8Array): Uint8Array {
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, content.length);
  return concatBytes([encodeAscii(id), size, Uint8Array.of(0, 0), content]);
}

function encodeUtf16(value: string): Uint8Array {
  const out = new Uint8Array(2 + value.length * 2);
  out[0] = 0xff;
  out[1] = 0xfe;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out[2 + i * 2] = code & 0xff;
    out[3 + i * 2] = code >> 8;
  }
  return out;
}

function encodeAscii(value: string): Uint8Array {
  return Uint8Array.from(value, (c) => c.charCodeAt(0));
}

function toSyncsafe(n: number): Uint8Array {
  return Uint8Array.of((n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function parseFrame(tags: AudioTags, id: string, content: Uint8Array, version: number): void {
  const encoding = content[0];
  if (id === 'COMM' || id === 'USLT') {
    const rest = content.subarray(4);
    const end = findTerminatorEnd(rest, encoding);
    const value = decodeText(rest.subarray(end), encoding);
    if (id === 'COMM' && value) tags.comment ??= value;
    if (id === 'USLT' && value) tags.text ??= value;
    return;
  }
  if (!id.startsWith('T')) return;
  const values = decodeText(content.subarray(1), encoding)
    .split('\0')
    .map((v) => v.trim())
    .filter(Boolean);
  if (values.length === 0) return;

  const joined = values.join(', ');
  if (id === 'TIT2') tags.title = joined;
  else if (id === 'TALB') tags.album = joined;
  else if (id === 'TPE1') {
    tags.artists =
      version === 3
        ? values.flatMap((v) => v.split('/')).map((v) => v.trim()).filter(Boolean)
        : values;
  } else if (id === 'TCOM') tags.narrator = joined;
  else if (id === 'TYER' || id === 'TDRC') tags.year ??= joined.slice(0, 4);
  else if (id === 'TSSE') tags.software = joined;
}

function findTerminatorEnd(data: Uint8Array, encoding: number): number {
  const wide = encoding === 1 || encoding === 2;
  for (let i = 0; i + (wide ? 1 : 0) < data.length; i += wide ? 2 : 1) {
    if (data[i] === 0 && (!wide || data[i + 1] === 0)) return i + (wide ? 2 : 1);
  }
  return data.length;
}

function decodeText(data: Uint8Array, encoding: number): string {
  let text: string;
  if (encoding === 0) {
    text = fromCodes(Array.from(data));
  } else if (encoding === 3) {
    text = new TextDecoder('utf-8').decode(data);
  } else {
    let littleEndian = false;
    let start = 0;
    if (encoding === 1 && data.length >= 2) {
      if (data[0] === 0xff && data[1] === 0xfe) littleEndian = true;
      if ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff)) {
        start = 2;
      }
    }
    const codes: number[] = [];
    for (let i = start; i + 1 < data.length; i += 2) {
      const code = littleEndian ? data[i] | (data[i + 1] << 8) : (data[i] << 8) | data[i + 1];
      if (code === 0xfeff) continue;
      codes.push(code);
    }
    text = fromCodes(codes);
  }
  return text.replace(/\0+$/, '');
}

function fromCodes(codes: number[]): string {
  let out = '';
  for (let i = 0; i < codes.length; i += 8192) {
    out += String.fromCharCode(...codes.slice(i, i + 8192));
  }
  return out;
}

function readSyncsafe(data: Uint8Array, at: number): number {
  return (data[at] << 21) | (data[at + 1] << 14) | (data[at + 2] << 7) | data[at + 3];
}

function resync(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < data.length; i++) {
    out.push(data[i]);
    if (data[i] === 0xff && data[i + 1] === 0) i++;
  }
  return Uint8Array.from(out);
}
