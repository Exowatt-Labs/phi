// Sealed mail: one Noise_N message (`-> e, es` + payload) to the hub's static key.
// blob = e.pub (32) || ChaChaPoly(payload) (payload + 16), so payload <= 65535 - 48 = 65487 bytes.
import type { KeyPair, Rng } from './noise.ts';
import { HandshakeState, N, prologue } from './noise.ts';

const MAIL_PREFIX = 'heliograph-mail/1:';

export function sealMail(hubPub: Uint8Array, hubId: string, payload: Uint8Array, rng?: Rng): Uint8Array {
  const hs = new HandshakeState(N, { initiator: true, prologue: prologue(MAIL_PREFIX, hubId), rs: hubPub, rng });
  return hs.writeMessage(payload).msg;
}

export function openMail(hubKey: KeyPair, hubId: string, blob: Uint8Array): Uint8Array {
  const hs = new HandshakeState(N, { initiator: false, prologue: prologue(MAIL_PREFIX, hubId), s: hubKey });
  return hs.readMessage(blob).payload;
}
