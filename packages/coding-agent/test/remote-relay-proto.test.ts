/**
 * The Heliograph contract's test vectors (~/src/heliograph/proto/test) against phi's byte-identical
 * copy of proto/ (src/remote/relay/proto): published Noise NK/N vectors plus the Heliograph ones.
 * `heliograph-check-vectors.ts` is the contract's `check-vectors.ts` with its imports pointed here.
 */

import { describe, expect, it } from "vitest";
import heliograph from "./fixtures/heliograph/vectors.json" with { type: "json" };
import published from "./fixtures/heliograph/vectors-noise.json" with { type: "json" };
import {
	checkHeliographVectors,
	checkNoiseVector,
	type HeliographVectors,
	type NoiseVector,
} from "./heliograph-check-vectors.ts";

describe("heliograph proto vectors", () => {
	for (const v of published.vectors as NoiseVector[]) {
		it(`${v.source} ${v.protocol_name} byte for byte`, () => {
			checkNoiseVector(v);
		});
	}

	it("every Heliograph vector (NK channel, framing, sealed mail)", () => {
		expect(checkHeliographVectors(heliograph as unknown as HeliographVectors)).toBeGreaterThan(0);
	});
});
