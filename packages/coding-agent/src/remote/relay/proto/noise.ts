// Noise Protocol Framework, revision 34 (https://noiseprotocol.org/noise.html), reduced to what
// Heliograph uses: DH 25519, cipher ChaChaPoly, hash SHA256, and the two patterns whose only
// pre-message is "<- s" (the initiator already knows the responder's static key):
//   NK:  <- s  ...  -> e, es   <- e, ee        (live phone <-> hub channel)
//   N:   <- s  ...  -> e, es                   (one-way sealed mail)
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { fail, guard } from './errors.ts';
import { utf8Encode } from './utf8.ts';

export type Rng = (n: number) => Uint8Array;
export interface KeyPair { priv: Uint8Array; pub: Uint8Array }
export interface Session {
  encrypt(plain: Uint8Array): Uint8Array;
  decrypt(cipher: Uint8Array): Uint8Array;
}

/** Largest Noise message (handshake or transport) in bytes. */
export const MAX_MESSAGE = 65535;
export const DHLEN = 32;
export const TAGLEN = 16;
const EMPTY = new Uint8Array(0);

/** globalThis.crypto.getRandomValues, looked up per call so a polyfill installed after import works. */
export const defaultRng: Rng = (n) => {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => unknown } }).crypto;
  if (!c || typeof c.getRandomValues !== 'function') fail('no secure randomness: globalThis.crypto.getRandomValues is missing');
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) c.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
  return out;
};

export function checkBytes(x: unknown, what: string, len?: number): Uint8Array {
  if (!(x instanceof Uint8Array)) fail(`${what} must be a Uint8Array`);
  if (len !== undefined && x.length !== len) fail(`${what} must be ${len} bytes`);
  return x;
}

const random = (rng: Rng, n: number) => checkBytes(guard('rng', () => rng(n)), `rng(${n}) result`, n).slice();
const dh = (priv: Uint8Array, pub: Uint8Array) => guard('x25519', () => x25519.getSharedSecret(priv, pub));
const pubOf = (priv: Uint8Array) => guard('x25519', () => x25519.getPublicKey(priv));

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function generateKeypair(rng: Rng = defaultRng): KeyPair {
  const priv = random(rng, DHLEN);
  return { priv, pub: pubOf(priv) };
}

/** Validates a {priv, pub} X25519 pair: both 32 bytes and pub really is priv's public key. */
export function checkKeyPair(k: KeyPair, what = 'hubKey'): KeyPair {
  if (typeof k !== 'object' || k === null) fail(`${what} must be {priv, pub}`);
  const priv = checkBytes(k.priv, `${what}.priv`, DHLEN);
  const pub = checkBytes(k.pub, `${what}.pub`, DHLEN);
  const derived = pubOf(priv);
  for (let i = 0; i < DHLEN; i++) if (derived[i] !== pub[i]) fail(`${what}.pub does not match ${what}.priv`);
  return { priv, pub };
}

export function prologue(prefix: string, hubId: string): Uint8Array {
  if (typeof hubId !== 'string' || hubId === '') fail('hubId must be a non-empty string');
  return utf8Encode(prefix + hubId);
}

/** Noise §5.1. The 64-bit nonce n is kept as two uint32 halves (n = hi * 2^32 + lo; no BigInt). */
export class CipherState {
  private readonly k: Uint8Array | null;
  lo = 0;
  hi = 0;
  constructor(k: Uint8Array | null = null) {
    this.k = k;
  }
  encryptWithAd(ad: Uint8Array, plain: Uint8Array): Uint8Array {
    const k = this.k;
    if (k === null) return plain;
    const out = guard('encrypt', () => chacha20poly1305(k, this.nonce(), ad).encrypt(plain));
    this.advance();
    return out;
  }
  /** On failure n is not advanced (Noise §5.1). */
  decryptWithAd(ad: Uint8Array, cipher: Uint8Array): Uint8Array {
    const k = this.k;
    if (k === null) return cipher;
    const what = 'decryption failed (bad tag, wrong key, or replayed / out-of-order message)';
    const out = guard(what, () => chacha20poly1305(k, this.nonce(), ad).decrypt(cipher));
    this.advance();
    return out;
  }
  /** ChaChaPoly nonce: 4 zero bytes, then n as 8-byte little-endian. n = 2^64-1 is reserved. */
  private nonce(): Uint8Array {
    if (this.lo === 0xffffffff && this.hi === 0xffffffff) fail('nonce exhausted');
    const n = new Uint8Array(12);
    const v = new DataView(n.buffer);
    v.setUint32(4, this.lo, true);
    v.setUint32(8, this.hi, true);
    return n;
  }
  private advance(): void {
    this.lo = (this.lo + 1) >>> 0;
    if (this.lo === 0) this.hi++;
  }
}

/** Noise §5.2. HKDF(ck, ikm, 2) is RFC 5869 HKDF-SHA256 with salt = ck, empty info, 64 bytes. */
export class SymmetricState {
  ck: Uint8Array;
  h: Uint8Array;
  cs = new CipherState();
  constructor(protocolName: string) {
    const name = utf8Encode(protocolName); // zero-padded to HASHLEN, or hashed if longer
    this.h = name.length <= 32 ? concat([name, new Uint8Array(32 - name.length)]) : sha256(name);
    this.ck = this.h.slice();
  }
  mixKey(ikm: Uint8Array): void {
    const out = hkdf(sha256, ikm, this.ck, EMPTY, 64);
    this.ck = out.slice(0, 32);
    this.cs = new CipherState(out.slice(32, 64));
  }
  mixHash(data: Uint8Array): void {
    this.h = sha256.create().update(this.h).update(data).digest();
  }
  encryptAndHash(plain: Uint8Array): Uint8Array {
    const c = this.cs.encryptWithAd(this.h, plain);
    this.mixHash(c);
    return c;
  }
  decryptAndHash(cipher: Uint8Array): Uint8Array {
    const p = this.cs.decryptWithAd(this.h, cipher);
    this.mixHash(cipher);
    return p;
  }
  split(): [CipherState, CipherState] {
    const out = hkdf(sha256, EMPTY, this.ck, EMPTY, 64);
    return [new CipherState(out.slice(0, 32)), new CipherState(out.slice(32, 64))];
  }
}

type Token = 'e' | 'es' | 'ee';
export interface Pattern {
  readonly name: string;
  readonly messages: readonly (readonly Token[])[];
}
export const NK: Pattern = { name: 'Noise_NK_25519_ChaChaPoly_SHA256', messages: [['e', 'es'], ['e', 'ee']] };
export const N: Pattern = { name: 'Noise_N_25519_ChaChaPoly_SHA256', messages: [['e', 'es']] };

export interface HandshakeConfig {
  initiator: boolean;
  prologue: Uint8Array;
  s?: KeyPair; // responder: its static key pair
  rs?: Uint8Array; // initiator: the responder's static public key (pre-message "<- s")
  rng?: Rng; // ephemeral private keys (inject fixed bytes for test vectors)
}

export interface HandshakeStep {
  msg: Uint8Array;
  payload: Uint8Array;
  /** Set after the last handshake message (Split), oriented to this side. */
  done?: { tx: CipherState; rx: CipherState; hash: Uint8Array };
}

/** Noise §5.3. Single use: an error inside a message leaves it failed. */
export class HandshakeState {
  private readonly ss: SymmetricState;
  private readonly pattern: Pattern;
  private readonly initiator: boolean;
  private readonly rng: Rng;
  private readonly s?: KeyPair;
  private readonly rs?: Uint8Array;
  private e?: KeyPair;
  private re?: Uint8Array;
  private step = 0;
  private broken = false;

  constructor(pattern: Pattern, cfg: HandshakeConfig) {
    if (cfg.rng !== undefined && typeof cfg.rng !== 'function') fail('rng must be a function');
    this.pattern = pattern;
    this.initiator = cfg.initiator;
    this.rng = cfg.rng ?? defaultRng;
    this.ss = new SymmetricState(pattern.name);
    this.ss.mixHash(checkBytes(cfg.prologue, 'prologue'));
    if (cfg.initiator) {
      this.rs = checkBytes(cfg.rs, 'responder static key', DHLEN);
      this.ss.mixHash(this.rs);
    } else {
      this.s = checkKeyPair(cfg.s as KeyPair);
      this.ss.mixHash(this.s.pub);
    }
  }

  writeMessage(payload: Uint8Array): HandshakeStep {
    const tokens = this.turn(true);
    checkBytes(payload, 'payload');
    // Every message of NK and N carries a DH token, so the payload is always encrypted (+16).
    const room = MAX_MESSAGE - tokens.filter((t) => t === 'e').length * DHLEN - TAGLEN;
    if (payload.length > room) fail(`handshake payload too large (max ${room} bytes)`);
    const parts: Uint8Array[] = [];
    for (const t of tokens) {
      if (t === 'e') {
        const priv = random(this.rng, DHLEN);
        this.e = { priv, pub: pubOf(priv) };
        parts.push(this.e.pub);
        this.ss.mixHash(this.e.pub);
      } else this.mixDh(t);
    }
    parts.push(this.ss.encryptAndHash(payload));
    return this.finish(concat(parts), payload);
  }

  readMessage(msg: Uint8Array): HandshakeStep {
    const tokens = this.turn(false);
    checkBytes(msg, 'handshake message');
    if (msg.length > MAX_MESSAGE) fail('handshake message too large');
    let off = 0;
    for (const t of tokens) {
      if (t === 'e') {
        if (msg.length < off + DHLEN) fail('handshake message too short');
        this.re = msg.slice(off, off + DHLEN);
        off += DHLEN;
        this.ss.mixHash(this.re);
      } else this.mixDh(t);
    }
    if (msg.length - off < TAGLEN) fail('handshake message too short');
    return this.finish(msg, this.ss.decryptAndHash(msg.subarray(off)));
  }

  private turn(writing: boolean): readonly Token[] {
    if (this.broken) fail('handshake failed earlier; start a new one');
    const tokens = this.pattern.messages[this.step];
    if (!tokens) fail('handshake already complete');
    const initiatorsTurn = this.step % 2 === 0;
    if ((initiatorsTurn === this.initiator) !== writing) fail(`handshake out of order: not our turn to ${writing ? 'write' : 'read'}`);
    this.broken = true; // cleared by finish(); a throw before then leaves the handshake failed
    return tokens;
  }

  /** ee = DH(e, re); es = DH(e, rs) on the initiator, DH(s, re) on the responder. */
  private mixDh(t: 'es' | 'ee'): void {
    const mine = t === 'es' && !this.initiator ? this.s : this.e;
    const theirs = t === 'es' && this.initiator ? this.rs : this.re;
    if (!mine || !theirs) fail(`${t}: missing key`);
    this.ss.mixKey(dh(mine.priv, theirs));
  }

  private finish(msg: Uint8Array, payload: Uint8Array): HandshakeStep {
    this.broken = false;
    this.step++;
    if (this.step < this.pattern.messages.length) return { msg, payload };
    const [c1, c2] = this.ss.split();
    this.e = undefined;
    const hash = this.ss.h.slice();
    return { msg, payload, done: this.initiator ? { tx: c1, rx: c2, hash } : { tx: c2, rx: c1, hash } };
  }
}

/** Transport phase: one Noise transport message per call, empty associated data. */
export class NoiseSession implements Session {
  /** Noise handshake hash h, identical on both ends (usable for channel binding). */
  readonly handshakeHash: Uint8Array;
  private readonly tx: CipherState;
  private readonly rx: CipherState;
  constructor(done: { tx: CipherState; rx: CipherState; hash: Uint8Array }) {
    this.tx = done.tx;
    this.rx = done.rx;
    this.handshakeHash = done.hash;
  }
  encrypt(plain: Uint8Array): Uint8Array {
    checkBytes(plain, 'plaintext');
    if (plain.length > MAX_MESSAGE - TAGLEN) fail(`plaintext too large (max ${MAX_MESSAGE - TAGLEN} bytes)`);
    return this.tx.encryptWithAd(EMPTY, plain);
  }
  decrypt(cipher: Uint8Array): Uint8Array {
    checkBytes(cipher, 'ciphertext');
    if (cipher.length < TAGLEN || cipher.length > MAX_MESSAGE) fail('transport message has an invalid length');
    return this.rx.decryptWithAd(EMPTY, cipher);
  }
}

function sessionOf(step: HandshakeStep): Session {
  if (!step.done) fail('handshake incomplete');
  return new NoiseSession(step.done);
}

const LIVE_PREFIX = 'heliograph/1:';

/** Phone side of the live channel (Noise_NK initiator). */
export class NkInitiator {
  private readonly hs: HandshakeState;
  constructor(hubPub: Uint8Array, hubId: string, rng?: Rng) {
    this.hs = new HandshakeState(NK, { initiator: true, prologue: prologue(LIVE_PREFIX, hubId), rs: hubPub, rng });
  }
  /** `-> e, es`; payload defaults to UTF-8 `{"v":1}`. */
  writeHello(payload: Uint8Array = utf8Encode('{"v":1}')): Uint8Array {
    return this.hs.writeMessage(payload).msg;
  }
  /** `<- e, ee`; the reply payload (empty in v1) is ignored. */
  readReply(msg: Uint8Array): Session {
    return sessionOf(this.hs.readMessage(msg));
  }
}

/** Hub side of the live channel (Noise_NK responder). */
export class NkResponder {
  private readonly hs: HandshakeState;
  constructor(hubKey: KeyPair, hubId: string, rng?: Rng) {
    this.hs = new HandshakeState(NK, { initiator: false, prologue: prologue(LIVE_PREFIX, hubId), s: hubKey, rng });
  }
  /** Reads `-> e, es` and returns its payload. */
  readHello(msg: Uint8Array): Uint8Array {
    return this.hs.readMessage(msg).payload;
  }
  /** `<- e, ee` with an empty payload. */
  writeReply(): { msg: Uint8Array; session: Session } {
    const step = this.hs.writeMessage(EMPTY);
    return { msg: step.msg, session: sessionOf(step) };
  }
}
