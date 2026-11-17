// base64url without padding (RFC 4648 §5). Decoding is strict: no padding, no whitespace,
// no foreign characters, and the unused trailing bits must be zero (one encoding per value).
import { fail } from './errors.ts';
import { codesToString } from './utf8.ts';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const ENC: number[] = [];
const DEC: number[] = new Array<number>(128).fill(-1);
for (let i = 0; i < 64; i++) {
  ENC.push(ALPHABET.charCodeAt(i));
  DEC[ALPHABET.charCodeAt(i)] = i;
}

export function b64uEncode(b: Uint8Array): string {
  if (!(b instanceof Uint8Array)) fail('b64uEncode: expected a Uint8Array');
  const parts: string[] = [];
  const codes: number[] = [];
  let i = 0;
  for (; i + 2 < b.length; i += 3) {
    const v = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2];
    codes.push(ENC[v >> 18], ENC[(v >> 12) & 63], ENC[(v >> 6) & 63], ENC[v & 63]);
    if (codes.length >= 16384) codesToString(codes, parts);
  }
  if (b.length - i === 1) {
    codes.push(ENC[b[i] >> 2], ENC[(b[i] & 3) << 4]);
  } else if (b.length - i === 2) {
    const v = (b[i] << 8) | b[i + 1];
    codes.push(ENC[v >> 10], ENC[(v >> 4) & 63], ENC[(v & 15) << 2]);
  }
  codesToString(codes, parts);
  return parts.join('');
}

export function b64uDecode(s: string): Uint8Array {
  if (typeof s !== 'string') fail('b64uDecode: expected a string');
  if (s.length % 4 === 1) fail('b64uDecode: invalid length');
  const out = new Uint8Array((s.length * 3) >> 2);
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const v = c < 128 ? DEC[c] : -1;
    if (v < 0) fail('b64uDecode: invalid character');
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = acc >> bits;
    }
    acc &= (1 << bits) - 1;
  }
  if (acc !== 0) fail('b64uDecode: non-canonical trailing bits');
  return out;
}
