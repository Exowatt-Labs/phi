/**
 * `phi remote doctor`'s relay round trip: open a phone stream to this hub through the relay and run
 * the Noise NK handshake, exactly as the app does, then close it before `hello`. Proves relay →
 * hub link → hub → back, end to end, without a device token (the hub logs it as a spare
 * connection closed before hello).
 */

import { NkInitiator } from "./proto/index.ts";
import { createRuntimeSocket, phoneStreamUrl, type RelaySocketFactory } from "./ws-client.ts";

export interface RelaySelfTestResult {
	ok: boolean;
	/** Round trip of the handshake, ms. */
	ms?: number;
	/** Why it failed. */
	error?: string;
}

type SelfTestOptions = { url: string; hubId: string; phoneKey: string; hubKey: string; timeoutMs?: number };

/** One stream attempt; a `4409 retry` (the hub is linked to another node) is retried up to 5 times. */
export async function relaySelfTest(
	options: SelfTestOptions,
	factory: RelaySocketFactory = createRuntimeSocket,
): Promise<RelaySelfTestResult> {
	let result: RelaySelfTestResult & { retry?: boolean } = { ok: false, error: "not run" };
	for (let attempt = 0; attempt < 6; attempt++) {
		result = await attemptOnce(options, factory);
		if (!result.retry) break;
	}
	const { retry: _retry, ...rest } = result;
	return rest;
}

function attemptOnce(
	options: SelfTestOptions,
	factory: RelaySocketFactory,
): Promise<RelaySelfTestResult & { retry?: boolean }> {
	return new Promise((resolve) => {
		let done = false;
		let sentAt = 0;
		const finish = (result: RelaySelfTestResult & { retry?: boolean }) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			socket.close(1000, "doctor");
			resolve(result);
		};
		let initiator: NkInitiator;
		try {
			initiator = new NkInitiator(new Uint8Array(Buffer.from(options.hubKey, "base64url")), options.hubId);
		} catch (error) {
			resolve({ ok: false, error: error instanceof Error ? error.message : String(error) });
			return;
		}
		const timeoutMs = options.timeoutMs ?? 8000;
		const timer = setTimeout(
			() =>
				finish({
					ok: false,
					error: sentAt ? `the hub did not answer the handshake in ${timeoutMs / 1000} s` : "no connection",
				}),
			timeoutMs,
		);
		const socket = factory(phoneStreamUrl(options.url, options.hubId, options.phoneKey), {
			onOpen: () => {
				sentAt = performance.now();
				socket.sendBinary(initiator.writeHello(new TextEncoder().encode('{"v":1}')));
			},
			onText: () => {},
			onBinary: (data) => {
				try {
					initiator.readReply(data);
					finish({ ok: true, ms: Math.round(performance.now() - sentAt) });
				} catch (error) {
					finish({
						ok: false,
						error: `bad handshake reply: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
			},
			onClose: (code, reason) => {
				finish({
					ok: false,
					...(code === 4409 ? { retry: true } : {}),
					error:
						code === 4409
							? "the relay could not route the stream to this hub's node (4409)"
							: code === 4404
								? "the relay does not see this hub (no live link)"
								: code === 4403
									? "the relay refused the phone key"
									: `closed ${code}${reason ? ` ${reason}` : ""}`,
				});
			},
		});
	});
}
