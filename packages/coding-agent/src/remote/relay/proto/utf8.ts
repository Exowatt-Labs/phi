// UTF-8 without TextEncoder/TextDecoder (Hermes has no TextDecoder). Semantics match the
// WHATWG Encoding Standard: lone surrogates encode as U+FFFD, and invalid byte sequences
// decode to U+FFFD per maximal subpart (same output as `new TextDecoder().decode()`).

/** Builds a string from UTF-16 code units in bounded slices (no huge `apply` argument lists). */
export function codesToString(codes: number[], parts: string[]): void {
  for (let i = 0; i < codes.length; i += 8192) {
    parts.push(String.fromCharCode.apply(null, codes.slice(i, i + 8192)));
  }
  codes.length = 0;
}

export function utf8Encode(s: string): Uint8Array {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c <= 0xdbff && c >= 0xd800 && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3; // rest of the BMP, and lone surrogates (-> U+FFFD)
  }
  const out = new Uint8Array(n);
  let p = 0;
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c < 0x80) {
      out[p++] = c;
    } else if (c < 0x800) {
      out[p++] = 0xc0 | (c >> 6);
      out[p++] = 0x80 | (c & 63);
    } else {
      if ((c & 0xf800) === 0xd800) {
        const d = s.charCodeAt(i + 1); // NaN past the end, and NaN & x === 0
        if (c <= 0xdbff && (d & 0xfc00) === 0xdc00) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
          out[p++] = 0xf0 | (c >> 18);
          out[p++] = 0x80 | ((c >> 12) & 63);
          out[p++] = 0x80 | ((c >> 6) & 63);
          out[p++] = 0x80 | (c & 63);
          continue;
        }
        c = 0xfffd; // lone surrogate
      }
      out[p++] = 0xe0 | (c >> 12);
      out[p++] = 0x80 | ((c >> 6) & 63);
      out[p++] = 0x80 | (c & 63);
    }
  }
  return out;
}

export function utf8Decode(b: Uint8Array): string {
  const parts: string[] = [];
  const codes: number[] = [];
  let need = 0; // continuation bytes still expected
  let cp = 0;
  let lower = 0x80;
  let upper = 0xbf;
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    if (need === 0) {
      if (x < 0x80) codes.push(x);
      else if (x >= 0xc2 && x <= 0xdf) {
        need = 1;
        cp = x & 0x1f;
      } else if (x >= 0xe0 && x <= 0xef) {
        if (x === 0xe0) lower = 0xa0; // no overlongs
        if (x === 0xed) upper = 0x9f; // no surrogates
        need = 2;
        cp = x & 0x0f;
      } else if (x >= 0xf0 && x <= 0xf4) {
        if (x === 0xf0) lower = 0x90; // no overlongs
        if (x === 0xf4) upper = 0x8f; // nothing above U+10FFFF
        need = 3;
        cp = x & 0x07;
      } else codes.push(0xfffd);
    } else if (x < lower || x > upper) {
      // Truncated sequence: emit U+FFFD and reprocess this byte as a fresh start.
      need = 0;
      lower = 0x80;
      upper = 0xbf;
      codes.push(0xfffd);
      i--;
    } else {
      lower = 0x80;
      upper = 0xbf;
      cp = (cp << 6) | (x & 0x3f);
      if (--need === 0) {
        if (cp < 0x10000) codes.push(cp);
        else codes.push(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff));
      }
    }
    if (codes.length >= 16384) codesToString(codes, parts);
  }
  if (need !== 0) codes.push(0xfffd);
  codesToString(codes, parts);
  return parts.join('');
}
