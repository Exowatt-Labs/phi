/**
 * Live inline displays: the VT screen emulator that turns a full-screen program's output into rows, and the pty
 * runner that streams it (docs/remote-protocol.md, "Inline displays").
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveApp, ptyAvailable, scriptArgs } from "../src/extensions/inline-display/pty.ts";
import { VtScreen } from "../src/extensions/inline-display/vt.ts";

const ESC = "\x1b";

describe("VtScreen", () => {
	it("prints, wraps at the right edge and scrolls", () => {
		const screen = new VtScreen(5, 3);
		screen.write("abcdefg\r\nxy\r\nz\r\nq");
		expect(screen.text()).toEqual(["xy", "z", "q"]);
		const wrapped = new VtScreen(5, 3);
		wrapped.write("abcdefg");
		expect(wrapped.text()).toEqual(["abcde", "fg", ""]);
	});

	it("moves the cursor, erases and overwrites", () => {
		const screen = new VtScreen(10, 3);
		screen.write(`${ESC}[2J${ESC}[1;1Hhello${ESC}[2;3Hworld${ESC}[1;3H${ESC}[K`);
		expect(screen.text()).toEqual(["he", "  world", ""]);
		screen.write(`${ESC}[2;1H${ESC}[2K${ESC}[3;5Hx${ESC}[1D${ESC}[1P`);
		expect(screen.text()).toEqual(["he", "", ""]);
	});

	it("keeps SGR colors and attributes per cell and re-emits them per row", () => {
		const screen = new VtScreen(20, 2);
		screen.write(`${ESC}[1;38;2;10;20;30mAB${ESC}[22;4;48;5;196mC${ESC}[0m D${ESC}[2;1H${ESC}[7;91mz${ESC}[m`);
		expect(screen.rowAnsi(0)).toBe(`${ESC}[1;38;2;10;20;30mAB${ESC}[0m${ESC}[4;38;2;10;20;30;48;5;196mC${ESC}[0m D`);
		expect(screen.rowAnsi(1)).toBe(`${ESC}[7;91mz${ESC}[0m`);
	});

	it("handles wide characters, box drawing and combining marks", () => {
		const screen = new VtScreen(6, 2);
		screen.write("日本x\r\n┌─é┐");
		expect(screen.text()).toEqual(["日本x", "┌─é┐"]);
		// A wide character that does not fit in the last column wraps whole.
		const narrow = new VtScreen(3, 2);
		narrow.write("ab日");
		expect(narrow.text()).toEqual(["ab", "日"]);
	});

	it("uses the alternate screen, scroll regions and insert/delete lines", () => {
		const screen = new VtScreen(4, 4);
		screen.write("main");
		screen.write(`${ESC}[?1049h${ESC}[H1\r\n2\r\n3\r\n4`);
		expect(screen.text()).toEqual(["1", "2", "3", "4"]);
		screen.write(`${ESC}[2;3r${ESC}[3;1H\n`);
		expect(screen.text()).toEqual(["1", "3", "", "4"]);
		screen.write(`${ESC}[r${ESC}[1;1H${ESC}[L`);
		expect(screen.text()).toEqual(["", "1", "3", ""]);
		screen.write(`${ESC}[?1049l`);
		expect(screen.text()[0]).toBe("main");
		// After the program left the alternate screen, its last frame is still what it showed.
		expect(screen.frameRows()).toEqual(["", "1", "3", ""]);
	});

	it("reports the end of a synchronized update as a frame", () => {
		const screen = new VtScreen(10, 2);
		let frames = 0;
		screen.onFrameEnd = () => frames++;
		screen.write(`${ESC}[?2026h${ESC}[2Jone${ESC}[?20`);
		expect(screen.syncing).toBe(true);
		screen.write(`26l${ESC}[?2026h${ESC}[1;1Htwo`);
		expect(frames).toBe(1);
		screen.write(`${ESC}[?2026l`);
		expect(frames).toBe(2);
		expect(screen.text()[0]).toBe("two");
	});

	it("ignores mouse, paste and keyboard modes, titles and hyperlinks", () => {
		const screen = new VtScreen(10, 1);
		screen.write(
			`${ESC}[?1000h${ESC}[?1006h${ESC}[?2004h${ESC}[>1u${ESC}]0;title\x07${ESC}]8;;https://x${ESC}\\ok${ESC}]8;;${ESC}\\${ESC}[0 q`,
		);
		expect(screen.text()).toEqual(["ok"]);
	});

	it("answers terminal queries only when asked to", () => {
		const replies: string[] = [];
		const screen = new VtScreen(10, 2, { onReply: (data) => replies.push(data) });
		screen.write(`${ESC}[2;4H${ESC}[6n${ESC}[c${ESC}[?2026$p`);
		expect(replies).toEqual([`${ESC}[2;4R`, `${ESC}[?62;22c`, `${ESC}[?2026;2$y`]);
		const silent = new VtScreen(10, 2);
		silent.write(`${ESC}[6n`);
		expect(silent.text()).toEqual(["", ""]);
	});

	it("resizes keeping the top-left", () => {
		const screen = new VtScreen(6, 3);
		screen.write("abcdef\r\nghi");
		screen.resize(3, 2);
		expect(screen.text()).toEqual(["abc", "ghi"]);
		screen.resize(5, 4);
		expect(screen.text()).toEqual(["abc", "ghi", "", ""]);
	});
});

describe("scriptArgs", () => {
	it("runs the program through sh on macOS and as one quoted string on Linux", () => {
		expect(scriptArgs("darwin", "/t/tty", 40, 10, "/bin/app", ["a b"])).toEqual([
			"-q",
			"/dev/null",
			"/bin/sh",
			"-c",
			expect.stringContaining("stty cols"),
			"sh",
			"/t/tty",
			"40",
			"10",
			"/bin/app",
			"a b",
		]);
		const linux = scriptArgs("linux", "/t/tty", 40, 10, "/bin/app", ["it's"]);
		expect(linux.slice(0, 4)).toEqual(["-q", "-f", "-e", "-c"]);
		expect(linux[4]).toContain("/bin/app 'it'\\''s'");
		expect(linux[5]).toBe("/dev/null");
	});
});

describe.skipIf(!ptyAvailable())("LiveApp", () => {
	let dir: string | undefined;
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	it("streams the screen of a program on a pty and types keys into it", async () => {
		dir = mkdtempSync(join(tmpdir(), "phi-live-test-"));
		const app = join(dir, "app.sh");
		// A tiny full-screen program: draws its size, then echoes one line of input, then exits on "q".
		writeFileSync(
			app,
			[
				"#!/bin/sh",
				"printf '\\033[?1049h\\033[?2026h\\033[2J\\033[1;1Hsize %s\\033[?2026l' \"$(stty size)\"",
				"stty -echo",
				"while read -r line; do",
				'  [ "$line" = q ] && break',
				"  printf '\\033[?2026h\\033[2;1H\\033[2Kgot \\033[1;32m%s\\033[0m\\033[?2026l' \"$line\"",
				"done",
				"printf '\\033[?1049l'",
			].join("\n"),
		);
		chmodSync(app, 0o755);
		const frames: string[][] = [];
		const live = new LiveApp({
			command: app,
			args: [],
			cwd: dir,
			env: { ...process.env, TERM: "xterm-256color" },
			cols: 30,
			rows: 5,
			frameIntervalMs: 10,
			onFrame: (screen) => frames.push(screen.frameRows()),
		});
		const waitFor = async (predicate: () => boolean) => {
			for (let i = 0; i < 200 && !predicate(); i++) await new Promise((r) => setTimeout(r, 20));
			expect(predicate()).toBe(true);
		};
		await waitFor(() => frames.some((rows) => rows[0] === "size 5 30"));
		live.write("hello\r");
		await waitFor(() => frames.some((rows) => rows[1] === `got ${ESC}[1;32mhello${ESC}[0m`));
		live.write("q\r");
		expect(await live.exited).toBe(0);
		// The last frame is the program's screen, not the shell screen it returned to.
		expect(frames.at(-1)?.[1]).toBe(`got ${ESC}[1;32mhello${ESC}[0m`);
	}, 15_000);

	it("mirrors the program to the user's terminal in proxy mode", async () => {
		const written: string[] = [];
		const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			written.push(String(chunk));
			return true;
		});
		try {
			const live = new LiveApp({
				command: "/bin/sh",
				args: ["-c", "printf 'on the terminal'"],
				cwd: tmpdir(),
				env: process.env,
				cols: 30,
				rows: 3,
				terminal: true,
			});
			expect(await live.exited).toBe(0);
			expect(written.join("")).toContain("on the terminal");
			expect(live.screen.text()[0]).toBe("on the terminal");
		} finally {
			spy.mockRestore();
		}
	});

	it("stops a program that ignores input", async () => {
		const live = new LiveApp({
			command: "/bin/sh",
			args: ["-c", "trap '' INT; sleep 30"],
			cwd: tmpdir(),
			env: process.env,
			cols: 20,
			rows: 5,
		});
		live.stop();
		const code = await live.exited;
		expect(code).not.toBe(0);
	}, 15_000);
});
