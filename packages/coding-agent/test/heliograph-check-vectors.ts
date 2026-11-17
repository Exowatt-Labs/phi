// Runner-agnostic vector checks: plain functions that throw on any mismatch, so every copy of
// proto/ can assert the same vectors from its own test runner (vitest in phi, jest in the app):
//   import vectors from './vectors.json';
//   import { checkHeliographVectors } from './check-vectors.ts';
//   test('heliograph vectors', () => { checkHeliographVectors(vectors); });
import type { Rng } from "../src/remote/relay/proto/index.ts";
import {
	b64uDecode,
	FrameReader,
	FrameWriter,
	generateKeypair,
	NkInitiator,
	NkResponder,
	openMail,
	sealMail,
} from "../src/remote/relay/proto/index.ts";
import { HandshakeState, N, NK, NoiseSession } from "../src/remote/relay/proto/noise.ts";
import { utf8Encode } from "../src/remote/relay/proto/utf8.ts";

export function hex(s: string): Uint8Array {
	if (s.length % 2 !== 0 || /[^0-9a-f]/i.test(s)) throw new Error(`bad hex: ${s}`);
	const out = new Uint8Array(s.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
	return out;
}

export function toHex(b: Uint8Array): string {
	let s = "";
	for (let i = 0; i < b.length; i++) s += (b[i] < 16 ? "0" : "") + b[i].toString(16);
	return s;
}

export function assertBytes(got: Uint8Array, want: Uint8Array, what: string): void {
	let same = got.length === want.length;
	for (let i = 0; same && i < got.length; i++) same = got[i] === want[i];
	if (!same) {
		const g = toHex(got);
		const w = toHex(want);
		throw new Error(
			`${what}: mismatch (len ${got.length} vs ${want.length})\n got  ${g.slice(0, 160)}\n want ${w.slice(0, 160)}`,
		);
	}
}

function assertEqual<T>(got: T, want: T, what: string): void {
	if (got !== want) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}

/** An Rng that hands out exactly the given byte strings, in order, then refuses. */
export function fixedRng(...chunks: Uint8Array[]): Rng {
	const queue = chunks.slice();
	return (n) => {
		const next = queue.shift();
		if (!next || next.length !== n) throw new Error(`fixedRng: unexpected request for ${n} bytes`);
		return next.slice();
	};
}

// ---------------------------------------------------------------- published Noise vectors

export interface NoiseVector {
	source: string;
	protocol_name: string;
	init_prologue: string;
	init_ephemeral: string;
	init_remote_static: string;
	resp_prologue: string;
	resp_static: string;
	resp_ephemeral?: string;
	handshake_hash?: string;
	messages: { payload: string; ciphertext: string }[];
}

/** Replays one cacophony/snow vector through HandshakeState + NoiseSession, byte for byte. */
export function checkNoiseVector(v: NoiseVector): void {
	const pattern = v.protocol_name === NK.name ? NK : v.protocol_name === N.name ? N : null;
	if (!pattern) throw new Error(`unsupported protocol ${v.protocol_name}`);
	const hubKey = generateKeypair(fixedRng(hex(v.resp_static)));
	assertBytes(hubKey.pub, hex(v.init_remote_static), `${v.source} ${pattern.name}: responder static pub`);
	const hs = {
		i: new HandshakeState(pattern, {
			initiator: true,
			prologue: hex(v.init_prologue),
			rs: hex(v.init_remote_static),
			rng: fixedRng(hex(v.init_ephemeral)),
		}),
		r: new HandshakeState(pattern, {
			initiator: false,
			prologue: hex(v.resp_prologue),
			s: hubKey,
			rng: v.resp_ephemeral ? fixedRng(hex(v.resp_ephemeral)) : fixedRng(),
		}),
	};
	const sessions: { i?: NoiseSession; r?: NoiseSession } = {};
	const hsLen = pattern.messages.length;
	v.messages.forEach((m, idx) => {
		const what = `${v.source} ${pattern.name} message ${idx}`;
		const payload = hex(m.payload);
		const cipher = hex(m.ciphertext);
		if (idx < hsLen) {
			const [w, r] = idx % 2 === 0 ? (["i", "r"] as const) : (["r", "i"] as const);
			const out = hs[w].writeMessage(payload);
			assertBytes(out.msg, cipher, what);
			const got = hs[r].readMessage(cipher);
			assertBytes(got.payload, payload, `${what} (decrypted)`);
			for (const [side, step] of [
				[w, out],
				[r, got],
			] as const) {
				if (step.done) sessions[side] = new NoiseSession(step.done);
			}
		} else {
			const fromInitiator = hsLen === 1 || idx % 2 === 0; // one-way patterns: initiator only
			const tx = fromInitiator ? sessions.i : sessions.r;
			const rx = fromInitiator ? sessions.r : sessions.i;
			if (!tx || !rx) throw new Error(`${what}: handshake not complete`);
			assertBytes(tx.encrypt(payload), cipher, what);
			assertBytes(rx.decrypt(cipher), payload, `${what} (decrypted)`);
		}
	});
	if (!sessions.i || !sessions.r) throw new Error(`${v.source} ${pattern.name}: handshake never completed`);
	if (v.handshake_hash) {
		assertBytes(
			sessions.i.handshakeHash,
			hex(v.handshake_hash),
			`${v.source} ${pattern.name}: initiator handshake hash`,
		);
		assertBytes(
			sessions.r.handshakeHash,
			hex(v.handshake_hash),
			`${v.source} ${pattern.name}: responder handshake hash`,
		);
	}
}

// ---------------------------------------------------------------- heliograph vectors (vectors.json)

export interface TextSpec {
	prefix: string;
	repeat: string;
	times: number;
	suffix: string;
}
export interface HeliographVectors {
	hubId: string;
	hubKey: { priv: string; pub: string };
	nk: {
		prologue: string;
		phoneEphemeral: string;
		hubEphemeral: string;
		helloPayload: string;
		hello: string;
		reply: string;
		handshakeHash: string;
		frames: { from: "phone" | "hub"; text: string | TextSpec; utf8Length: number; messages: string[] }[];
	};
	mail: { prologue: string; ephemeral: string; payload: string; blob: string };
}

export function frameText(t: string | TextSpec): string {
	return typeof t === "string" ? t : t.prefix + t.repeat.repeat(t.times) + t.suffix;
}

/** Asserts every heliograph vector from both ends; returns the number of Noise messages checked. */
export function checkHeliographVectors(v: HeliographVectors): number {
	const d = b64uDecode;
	const hubKey = { priv: d(v.hubKey.priv), pub: d(v.hubKey.pub) };
	assertBytes(generateKeypair(fixedRng(hubKey.priv)).pub, hubKey.pub, "hub static pub");
	assertEqual(v.nk.prologue, `heliograph/1:${v.hubId}`, "nk prologue");
	assertEqual(v.mail.prologue, `heliograph-mail/1:${v.hubId}`, "mail prologue");
	let checked = 0;

	const phone = new NkInitiator(hubKey.pub, v.hubId, fixedRng(d(v.nk.phoneEphemeral)));
	const hub = new NkResponder(hubKey, v.hubId, fixedRng(d(v.nk.hubEphemeral)));
	assertBytes(phone.writeHello(utf8Encode(v.nk.helloPayload)), d(v.nk.hello), "NK hello");
	assertBytes(hub.readHello(d(v.nk.hello)), utf8Encode(v.nk.helloPayload), "NK hello payload");
	const reply = hub.writeReply();
	assertBytes(reply.msg, d(v.nk.reply), "NK reply");
	const phoneSession = phone.readReply(d(v.nk.reply));
	checked += 2;
	for (const s of [phoneSession, reply.session]) {
		assertBytes((s as NoiseSession).handshakeHash, d(v.nk.handshakeHash), "NK handshake hash");
	}
	const ends: Record<"phone" | "hub", { w: FrameWriter; r: FrameReader }> = {
		phone: { w: new FrameWriter(phoneSession), r: new FrameReader(phoneSession) },
		hub: { w: new FrameWriter(reply.session), r: new FrameReader(reply.session) },
	};
	v.nk.frames.forEach((f, i) => {
		const text = frameText(f.text);
		assertEqual(utf8Encode(text).length, f.utf8Length, `frame ${i} utf8 length`);
		const msgs = ends[f.from].w.encode(text);
		assertEqual(msgs.length, f.messages.length, `frame ${i} message count`);
		const reader = ends[f.from === "phone" ? "hub" : "phone"].r;
		f.messages.forEach((m, j) => {
			assertBytes(msgs[j], d(m), `frame ${i} message ${j}`);
			const done = reader.push(d(m));
			const last = j === f.messages.length - 1;
			assertEqual(done.length, last ? 1 : 0, `frame ${i} message ${j} completes`);
			if (last) assertEqual(done[0], text, `frame ${i} text`);
			checked++;
		});
	});

	const payload = utf8Encode(v.mail.payload);
	assertBytes(sealMail(hubKey.pub, v.hubId, payload, fixedRng(d(v.mail.ephemeral))), d(v.mail.blob), "mail blob");
	assertBytes(openMail(hubKey, v.hubId, d(v.mail.blob)), payload, "mail payload");
	return checked + 1;
}
