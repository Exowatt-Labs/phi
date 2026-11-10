/**
 * The boards above the editor (loop, overseer threads, waiting on, subagents) keep a pinned
 * order. They re-call setWidget on every tick; before, each call moved the caller to the bottom
 * of the stack, so the boards bounced with recent activity.
 */
import { Container } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import { BOARD_WIDGET_KEY } from "../src/extensions/overseer/tui.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { LAST_WIDGET_ORDER, PINNED_WIDGET_ORDER, WidgetOrder } from "../src/modes/interactive/widget-order.ts";

type Widget = { render: (width: number) => string[]; invalidate(): void; key: string };

function widget(key: string) {
	return (): Widget => ({ key, render: () => [key], invalidate() {} });
}

function makeFake() {
	const fake: Record<string, unknown> = {
		extensionWidgetsAbove: new Map<string, unknown>(),
		extensionWidgetsBelow: new Map<string, unknown>(),
		widgetOrder: new WidgetOrder(),
		widgetContainerAbove: new Container(),
		widgetContainerBelow: new Container(),
		ui: { requestRender: vi.fn() },
	};
	const proto = InteractiveMode.prototype as unknown as Record<string, unknown>;
	for (const name of ["setExtensionWidget", "renderWidgets", "renderWidgetContainer"]) {
		fake[name] = (proto[name] as (...args: unknown[]) => unknown).bind(fake);
	}
	return fake as {
		setExtensionWidget: (key: string, content: unknown, options?: { placement?: string }) => void;
		widgetContainerAbove: Container;
		widgetContainerBelow: Container;
	};
}

function stack(container: Container): string[] {
	return container.children.flatMap((child) => ("key" in child ? [(child as unknown as Widget).key] : []));
}

describe("pinned widget order", () => {
	test("built-in boards stack loop → overseer → waiting → subagents, then others, then /btw", () => {
		expect(PINNED_WIDGET_ORDER).toEqual(["loop", BOARD_WIDGET_KEY, "waiting", "subagents"]);
		expect(LAST_WIDGET_ORDER).toEqual(["btw"]);
		const order = new WidgetOrder();
		expect(order.sort(["btw", "custom", "subagents", "waiting", "overseer", "loop"])).toEqual([
			"loop",
			"overseer",
			"waiting",
			"subagents",
			"custom",
			"btw",
		]);
	});

	test("unknown widgets keep their first-seen order no matter how the keys are listed later", () => {
		const order = new WidgetOrder();
		expect(order.sort(["b", "a"])).toEqual(["b", "a"]);
		expect(order.sort(["a", "b"])).toEqual(["b", "a"]);
		expect(order.sort(["c", "a", "subagents", "b"])).toEqual(["subagents", "b", "a", "c"]);
	});

	test("re-setting a board on every tick never moves it", () => {
		const fake = makeFake();
		fake.setExtensionWidget("subagents", widget("subagents"));
		fake.setExtensionWidget("waiting", widget("waiting"));
		fake.setExtensionWidget("overseer", widget("overseer"));
		expect(stack(fake.widgetContainerAbove)).toEqual(["overseer", "waiting", "subagents"]);

		// Ticks: each board re-sets itself, most recent last. The stack does not change.
		for (const key of ["subagents", "waiting", "subagents", "overseer", "waiting"]) {
			fake.setExtensionWidget(key, widget(key));
			expect(stack(fake.widgetContainerAbove)).toEqual(["overseer", "waiting", "subagents"]);
		}

		// A board that goes away and comes back returns to its own slot.
		fake.setExtensionWidget("waiting", undefined);
		expect(stack(fake.widgetContainerAbove)).toEqual(["overseer", "subagents"]);
		fake.setExtensionWidget("waiting", widget("waiting"));
		expect(stack(fake.widgetContainerAbove)).toEqual(["overseer", "waiting", "subagents"]);
	});

	test("below-editor widgets are pinned the same way", () => {
		const fake = makeFake();
		fake.setExtensionWidget("x", widget("x"), { placement: "belowEditor" });
		fake.setExtensionWidget("overseer-thread", widget("overseer-thread"), { placement: "belowEditor" });
		fake.setExtensionWidget("x", widget("x"), { placement: "belowEditor" });
		expect(stack(fake.widgetContainerBelow)).toEqual(["x", "overseer-thread"]);
	});
});
