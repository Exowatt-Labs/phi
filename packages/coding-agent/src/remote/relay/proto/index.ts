// heliograph-proto: the contract surface (docs/PROTOCOL.md §6.3). Copied byte-identical into
// the phi hub (Node/Bun) and the phi remote app (React Native/Hermes).
export const PROTO_VERSION = 1;
export { HeliographCryptoError } from './errors.ts';
export { b64uDecode, b64uEncode } from './b64.ts';
export { generateKeypair, NkInitiator, NkResponder } from './noise.ts';
export type { Rng, Session } from './noise.ts';
export { FrameReader, FrameWriter } from './frame.ts';
export { openMail, sealMail } from './mail.ts';
