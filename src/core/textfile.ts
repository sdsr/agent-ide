// Reading and writing a project's text files in the encoding they have. Korean Windows files are often CP949 (Visual
// Studio, old tools): written back as UTF-8 text decoded from the wrong bytes, every Korean letter in them would be lost.
import { isUtf8 } from 'node:buffer';

export interface TextFile {
  text: string;
  encoding: 'utf8' | 'cp949';
}

/** A file's text, or undefined when it isn't text this can write back byte for byte (a binary, UTF-16). */
export function decodeText(bytes: Buffer): TextFile | undefined {
  if (bytes.includes(0)) return undefined;
  if (isUtf8(bytes)) return { text: bytes.toString('utf8'), encoding: 'utf8' };
  const text = decodeCp949(bytes);
  // Only when nothing is lost: another old encoding decodes to something too.
  return encodeCp949(text)?.equals(bytes) ? { text, encoding: 'cp949' } : undefined;
}

/** The bytes of a text in an encoding, or undefined when it has a character the encoding lacks (an emoji in CP949). */
export function encodeText(text: string, encoding: TextFile['encoding']): Buffer | undefined {
  return encoding === 'utf8' ? Buffer.from(text, 'utf8') : encodeCp949(text);
}

/** Characters by code: (lead - 0x81) * 190 + trail - 0x41, 0 where there is none. */
let codes: Uint16Array | undefined;
let byChar: Map<number, number> | undefined;

/**
 * Node's own "euc-kr" knows only the older half of CP949: 8,822 syllables (똠, 뷁, 햏) are missing. Those fill the places
 * it leaves free, in the order Unicode has them. € and ® came later.
 */
export function cp949Codes(): Uint16Array {
  if (codes) return codes;
  const out = new Uint16Array(126 * 190);
  const dec = new TextDecoder('euc-kr');
  const known = new Set<number>();
  for (let lead = 0xa1; lead <= 0xfe; lead++) {
    for (let trail = 0xa1; trail <= 0xfe; trail++) {
      const ch = dec.decode(Uint8Array.of(lead, trail));
      if (ch.length !== 1 || ch === '\ufffd') continue;
      out[(lead - 0x81) * 190 + trail - 0x41] = ch.charCodeAt(0);
      known.add(ch.charCodeAt(0));
    }
  }
  out[(0xa2 - 0x81) * 190 + 0xe6 - 0x41] = 0x20ac;
  out[(0xa2 - 0x81) * 190 + 0xe7 - 0x41] = 0xae;
  let next = 0xac00;
  for (let lead = 0x81; lead <= 0xc6; lead++) {
    for (let trail = 0x41; trail <= (lead < 0xa1 ? 0xfe : 0xa0); trail++) {
      if ((trail > 0x5a && trail < 0x61) || (trail > 0x7a && trail < 0x81)) continue;
      while (known.has(next)) next++;
      if (next > 0xd7a3) return (codes = out);
      out[(lead - 0x81) * 190 + trail - 0x41] = next++;
    }
  }
  return (codes = out);
}

/** CP949 bytes as text; what is not a character there becomes U+FFFD. */
export function decodeCp949(b: Uint8Array): string {
  const table = cp949Codes();
  const out = new Uint16Array(b.length);
  let n = 0;
  for (let i = 0; i < b.length; i++) {
    const c = b[i];
    const code = c > 0x80 && c < 0xff && b[i + 1] >= 0x41 && b[i + 1] < 0xff ? table[(c - 0x81) * 190 + b[i + 1] - 0x41] : 0;
    if (code) i++;
    out[n++] = c < 0x80 ? c : code || 0xfffd;
  }
  return Buffer.from(out.buffer, 0, n * 2).toString('utf16le');
}

function encodeCp949(text: string): Buffer | undefined {
  if (!byChar) {
    byChar = new Map();
    for (const [i, c] of cp949Codes().entries()) if (c) byChar.set(c, i);
  }
  const out = Buffer.alloc(text.length * 2);
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) {
      out[n++] = c;
      continue;
    }
    const at = byChar.get(c);
    if (at === undefined) return undefined;
    out[n++] = Math.floor(at / 190) + 0x81;
    out[n++] = (at % 190) + 0x41;
  }
  return out.subarray(0, n);
}
