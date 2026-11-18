// Logical messages (UTF-8 text) over a Session. Each transport plaintext is
// [1 byte flags][data], flags bit0 = FIN (last chunk of the logical message); other bits are 0.
import { HeliographCryptoError, fail } from './errors.ts';
import type { Session } from './noise.ts';
import { MAX_MESSAGE, TAGLEN, concat } from './noise.ts';
import { utf8Decode, utf8Encode } from './utf8.ts';

/** Max data bytes per chunk: 65535 - 16 (tag) - 1 (flags) = 65518. */
export const MAX_CHUNK = MAX_MESSAGE - TAGLEN - 1;
/** Max UTF-8 bytes in one logical message (16 MiB). */
export const MAX_LOGICAL = 16 * 1024 * 1024;
const FIN = 1;

export class FrameWriter {
  private readonly s: Session;
  constructor(s: Session) {
    this.s = s;
  }
  /** Splits one logical message into Noise transport messages (always at least one). */
  encode(text: string): Uint8Array[] {
    if (typeof text !== 'string') fail('FrameWriter.encode: expected a string');
    if (text.length > MAX_LOGICAL) fail('logical message exceeds 16 MiB');
    const data = utf8Encode(text);
    if (data.length > MAX_LOGICAL) fail('logical message exceeds 16 MiB');
    const out: Uint8Array[] = [];
    let off = 0;
    do {
      const n = Math.min(MAX_CHUNK, data.length - off);
      const plain = new Uint8Array(n + 1);
      plain[0] = off + n === data.length ? FIN : 0;
      plain.set(data.subarray(off, off + n), 1);
      out.push(this.s.encrypt(plain));
      off += n;
    } while (off < data.length);
    return out;
  }
}

export class FrameReader {
  private readonly s: Session;
  private parts: Uint8Array[] = [];
  private size = 0;
  private broken = false;
  constructor(s: Session) {
    this.s = s;
  }
  /** Decrypts one transport message; returns the logical message it completes, if any.
   *  Any error poisons the reader (close the stream). */
  push(msg: Uint8Array): string[] {
    if (this.broken) fail('FrameReader failed earlier; the stream must be closed');
    try {
      const plain = this.s.decrypt(msg);
      if (plain.length < 1) fail('empty transport frame');
      const flags = plain[0];
      if ((flags & ~FIN) !== 0) fail('unknown frame flags');
      if (this.size + plain.length - 1 > MAX_LOGICAL) fail('logical message exceeds 16 MiB');
      this.parts.push(plain.subarray(1));
      this.size += plain.length - 1;
      if ((flags & FIN) === 0) return [];
      const all = concat(this.parts);
      this.parts = [];
      this.size = 0;
      return [utf8Decode(all)];
    } catch (e) {
      this.broken = true;
      throw e instanceof HeliographCryptoError ? e : new HeliographCryptoError(`FrameReader: ${String(e)}`);
    }
  }
}
