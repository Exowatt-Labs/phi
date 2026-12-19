import { describe, expect, it } from "vitest";
import {
	AGENT_CHANNEL_CUSTOM_TYPES,
	AGENT_CHANNEL_MESSAGE_TYPE,
	isAgentChannelCustomType,
	isAgentChannelText,
} from "../src/core/agent-channel.ts";
import { mailContent } from "../src/extensions/agent-mail/transport.ts";
import { OVERSEER_EVENT_TYPE } from "../src/extensions/overseer/types.ts";
import {
	SUBAGENT_COMPACTION_NOTE_MESSAGE_TYPE,
	SUBAGENT_LOST_MESSAGE_TYPE,
	SUBAGENT_MESSAGE_TYPE,
	SUBAGENT_RESULTS_MESSAGE_TYPE,
	SUBAGENT_STALL_NOTE_MESSAGE_TYPE,
} from "../src/extensions/subagents/types.ts";

// phi agent channel (2026-12-19): core lists the extensions' custom types as literals.
describe("agent channel contract", () => {
	it("covers every extension custom type that carries agent traffic", () => {
		expect([...AGENT_CHANNEL_CUSTOM_TYPES].sort()).toEqual(
			[
				AGENT_CHANNEL_MESSAGE_TYPE,
				"agent_mail",
				OVERSEER_EVENT_TYPE,
				SUBAGENT_MESSAGE_TYPE,
				SUBAGENT_RESULTS_MESSAGE_TYPE,
				SUBAGENT_STALL_NOTE_MESSAGE_TYPE,
				SUBAGENT_LOST_MESSAGE_TYPE,
				SUBAGENT_COMPACTION_NOTE_MESSAGE_TYPE,
			].sort(),
		);
		expect(isAgentChannelCustomType("agent-channel")).toBe(true);
		expect(isAgentChannelCustomType("my-extension-note")).toBe(false);
		expect(isAgentChannelCustomType(undefined)).toBe(false);
	});

	it("recognises the legacy user-text prefixes of agent traffic, and nothing a user would type", () => {
		const mail = mailContent({
			v: 1,
			from: { id: "abcd1234", name: "peer", cwd: "/tmp/work" },
			message: "hello",
		});
		for (const text of [
			"[remote-overseer] 3 remote thread updates",
			"[overseer api thread (0123abcd)]\ncontinue with v2",
			mail,
			"[message from your parent agent] focus on tests",
			"  [remote-overseer]\nupdates",
		])
			expect(isAgentChannelText(text), text).toBe(true);
		for (const text of [
			"fix the [remote-overseer] watcher",
			"[overseer] what is this",
			"[message from your parent agent]",
			"please check the overseer",
			"",
		])
			expect(isAgentChannelText(text), text).toBe(false);
	});
});
