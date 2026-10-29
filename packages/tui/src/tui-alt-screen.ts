import { AltScreenFlashContainer } from "./components/alt-screen-flash.ts";
import { ScrollView } from "./components/scroll-view.ts";
import { getKeybindings } from "./keybindings.ts";
import { isKeyRelease } from "./keys.ts";
import {
	getScrollbarGeometry,
	getScrollViewBox,
	getScrollViewsAt,
	type LayoutFrame,
	type LayoutRenderCache,
	renderLayoutFrame,
	type ScrollbarGeometry,
} from "./layout.ts";
import type { Terminal } from "./terminal.ts";
import {
	deleteAllKittyImages,
	deleteAllKittyPlacements,
	deleteKittyImage,
	getCapabilities,
	getKittyImagePlacement,
	type ImageProtocol,
	isImageLine,
	setCapabilities,
	type TerminalCapabilities,
} from "./terminal-image.ts";
import {
	type Component,
	CURSOR_MARKER,
	compositeTuiLine,
	TuiBase,
	type TuiStopOptions,
	VIEWPORT_TUI,
	type ViewportTUI,
} from "./tui.ts";
import {
	extractAnsiCode,
	getGraphemeCellRange,
	getOsc8LinkAtColumn,
	sliceByColumn,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
} from "./utils.ts";

const ENTER_ALT_SCREEN = "\x1b[?1049h";
const EXIT_ALT_SCREEN = "\x1b[?1049l";
const DISABLE_AUTOWRAP = "\x1b[?7l";
const ENABLE_AUTOWRAP = "\x1b[?7h";
const ENABLE_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h\x1b[?1006h";
const DISABLE_MOUSE = "\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l";
const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";
const BEGIN_SYNCHRONIZED_OUTPUT = "\x1b[?2026h";
const END_SYNCHRONIZED_OUTPUT = "\x1b[?2026l";
const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const OSC133_PROMPT_START = /^\x1b\]133;A(?:\x07|\x1b\\)/;
const PAGE_SCROLL_OVERLAP = 4;
const MAX_CACHED_OFFSCREEN_KITTY_IMAGES = 16;
const MAX_CACHED_OFFSCREEN_KITTY_TRANSMISSION_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES = 64 * 1024 * 1024;

interface CachedKittyImage {
	transmissionGeneration: number;
	transmissionBytes: number;
	estimatedDecodedBytes: number;
}

interface SelectionPoint {
	row: number;
	col: number;
	scrollView?: ScrollView;
}

interface SgrMouseEvent {
	button: number;
	x: number;
	y: number;
	release: boolean;
}

interface WheelEvent {
	direction: -1 | 1;
	x: number;
	y: number;
}

interface ScrollbarDrag {
	scrollView: ScrollView;
	grabOffset: number;
}

interface ScrollbarTarget {
	scrollView: ScrollView;
	geometry: ScrollbarGeometry;
}

interface JumpToBottomRect {
	x: number;
	y: number;
	width: number;
}

interface ScrollShift {
	top: number;
	bottom: number;
	delta: number;
	scrollbarColumn?: number;
	expectedScreen: string[];
}

export interface JumpToBottomOptions {
	/** Disable the pill entirely. */
	enabled?: boolean;
	/** Lines scrolled up from the end before the pill appears. */
	threshold?: number;
	/** Pill label; defaults to "↓ jump to bottom" plus the bound key hint. */
	label?: string;
	/** Style applied to the pill label (default: inverse video). */
	style?: (text: string) => string;
}

export interface TuiAltScreenOptions {
	/** Number of logical lines moved for each mouse-wheel event. */
	wheelScrollLines?: number;
	/** Capture mouse events for viewport scrolling and application-owned text selection. */
	mouse?: boolean;
	/** Open an OSC 8 hyperlink activated with a primary-button click. */
	openUrl?: (url: string) => void;
	/** Floating, clickable "jump to bottom" pill shown when the primary scroll view is scrolled up. */
	jumpToBottom?: JumpToBottomOptions;
}

/** Alternate-screen TUI with a scrollable, application-owned viewport. */
export class TuiAltScreen extends TuiBase implements ViewportTUI {
	readonly mode = "fullscreen" as const;
	readonly [VIEWPORT_TUI] = true as const;
	private previousScreen: string[] = [];
	private lastDocument: string[] = [];
	private previousScreenWidth = 0;
	private previousScreenHeight = 0;
	private previousPrimaryScrollTop?: number;
	private layoutRoot: Component | undefined;
	private currentLayout: LayoutFrame | undefined;
	private readonly layoutRenderCache: LayoutRenderCache = new Map();
	private readonly implicitDocument: Component;
	private readonly implicitScrollView: ScrollView;
	private readonly flashes: AltScreenFlashContainer;
	private altScreenActive = false;
	private imageProtocol: ImageProtocol = null;
	private savedCapabilities?: TerminalCapabilities;
	private readonly uploadedKittyImages = new Map<number, CachedKittyImage>();
	private selectionAnchor?: SelectionPoint;
	private selectionFocus?: SelectionPoint;
	private selectionDragPointer?: { x: number; y: number };
	private selectionAutoScrollDirection: -1 | 0 | 1 = 0;
	private selectionAutoScrollTimer?: NodeJS.Timeout;
	private selectionPressActive = false;
	private scrollbarDrag?: ScrollbarDrag;
	private scrollbarHover?: ScrollView;
	private pressedUrl?: string;
	private selectionDragged = false;
	private wheelScrollLines: number;
	private readonly mouseEnabled: boolean;
	private readonly openUrl?: (url: string) => void;
	private readonly jumpToBottomEnabled: boolean;
	private readonly jumpToBottomThreshold: number;
	private readonly jumpToBottomLabel: string | undefined;
	private readonly jumpToBottomStyle: (text: string) => string;
	private jumpToBottomRect?: JumpToBottomRect;

	constructor(
		terminal: Terminal,
		showHardwareCursor?: boolean,
		logDirectory?: string,
		options: TuiAltScreenOptions = {},
	) {
		super(terminal, showHardwareCursor, logDirectory);
		this.implicitDocument = {
			render: (width) => super.render(width),
			invalidate: () => {
				for (const child of this.children) child.invalidate();
			},
		};
		this.implicitScrollView = new ScrollView(this.implicitDocument, { follow: "end", primary: true });
		this.flashes = new AltScreenFlashContainer(() => this.requestRender());
		this.wheelScrollLines = Math.max(1, Math.floor(options.wheelScrollLines ?? 1));
		this.mouseEnabled = options.mouse ?? true;
		this.openUrl = options.openUrl;
		this.jumpToBottomEnabled = options.jumpToBottom?.enabled ?? true;
		this.jumpToBottomThreshold = Math.max(1, Math.floor(options.jumpToBottom?.threshold ?? 3));
		this.jumpToBottomLabel = options.jumpToBottom?.label;
		this.jumpToBottomStyle = options.jumpToBottom?.style ?? ((text) => `\x1b[7m${text}\x1b[27m`);
		this.addInputListener((data) => this.handleViewportInput(data));
	}

	get viewportTop(): number {
		return this.getPrimaryScrollView().scrollTop;
	}

	get isFollowingOutput(): boolean {
		return this.getPrimaryScrollView().isFollowingEnd;
	}

	setLayoutRoot(component: Component | undefined): void {
		if (this.layoutRoot === component) return;
		this.layoutRoot = component;
		this.currentLayout = undefined;
		this.layoutRenderCache.clear();
		this.requestRender();
	}

	override render(width: number): string[] {
		return this.layoutRoot?.render(width) ?? super.render(width);
	}

	override invalidate(): void {
		super.invalidate();
		this.layoutRoot?.invalidate();
		this.layoutRenderCache.clear();
	}

	protected override getMountedRoots(): readonly Component[] {
		return this.layoutRoot ? [this.layoutRoot] : this.children;
	}

	private getPrimaryScrollView(): ScrollView {
		return this.currentLayout?.primaryScrollView ?? this.implicitScrollView;
	}

	protected override beforeTerminalStart(): void {
		this.stopSelectionAutoScroll();
		this.selectionPressActive = false;
		this.stopScrollbarHover();
		this.stopScrollbarDrag();
		this.flashes.dispose();
		this.altScreenActive = true;
		const capabilities = getCapabilities();
		this.imageProtocol = capabilities.images;
		this.uploadedKittyImages.clear();
		if (capabilities.images === "iterm2") {
			this.savedCapabilities = capabilities;
			setCapabilities({ ...capabilities, images: null });
			this.invalidate();
		}
		this.lastDocument = [];
		this.selectionAnchor = undefined;
		this.selectionFocus = undefined;
		this.pressedUrl = undefined;
		this.selectionDragged = false;
		this.resetRenderState();
		this.terminal.write(
			`${ENTER_ALT_SCREEN}${DISABLE_AUTOWRAP}${this.mouseEnabled ? ENABLE_MOUSE : ""}\x1b[2J\x1b[H\x1b[?25l`,
		);
	}

	protected override beforeTerminalStop(_options: TuiStopOptions): void {
		this.stopSelectionAutoScroll();
		this.selectionPressActive = false;
		this.stopScrollbarHover();
		this.stopScrollbarDrag();
		this.flashes.dispose();
		if (!this.altScreenActive) return;
		this.terminal.write(
			`${BEGIN_SYNCHRONIZED_OUTPUT}${this.deleteKittyImages()}${this.mouseEnabled ? DISABLE_MOUSE : ""}${ENABLE_AUTOWRAP}${END_SYNCHRONIZED_OUTPUT}`,
		);
		this.uploadedKittyImages.clear();
	}

	protected override afterTerminalStop(options: TuiStopOptions): void {
		if (!this.altScreenActive) return;
		this.altScreenActive = false;
		if (options.preserveScreen) {
			this.terminal.write(`${BEGIN_SYNCHRONIZED_OUTPUT}${EXIT_ALT_SCREEN}\x1b[?25h${END_SYNCHRONIZED_OUTPUT}`);
		} else {
			const width = Math.max(1, this.terminal.columns);
			const documentLines = this.render(width).map((line) => line.replace(OSC133_ZONE_PREFIX, ""));
			this.lastDocument = this.applyLineResets(documentLines.map((line) => line.replaceAll(CURSOR_MARKER, ""))).map(
				(line) => (isImageLine(line) || visibleWidth(line) <= width ? line : sliceByColumn(line, 0, width, true)),
			);
			let buffer = `${BEGIN_SYNCHRONIZED_OUTPUT}${EXIT_ALT_SCREEN}${DISABLE_AUTOWRAP}`;
			for (let row = 0; row < this.lastDocument.length; row++) {
				if (row > 0) buffer += "\r\n";
				buffer += `\r\x1b[2K${this.lastDocument[row] ?? ""}`;
			}
			buffer += `\x1b[0m${ENABLE_AUTOWRAP}\r\n\x1b[?25h${END_SYNCHRONIZED_OUTPUT}`;
			this.terminal.write(buffer);
		}
		if (this.savedCapabilities) {
			setCapabilities(this.savedCapabilities);
			this.savedCapabilities = undefined;
		}
	}

	private deleteKittyImages(): string {
		return this.imageProtocol === "kitty" ? deleteAllKittyImages() : "";
	}

	private prepareKittyScreen(screen: string[]): { lines: string[]; evictedImageDeletion: string } {
		const visibleImageIds = new Set<number>();
		const lines = screen.map((line) => {
			const placement = getKittyImagePlacement(line);
			if (!placement) return line;
			visibleImageIds.add(placement.imageId);

			const cachedImage = this.uploadedKittyImages.get(placement.imageId);
			const nextCachedImage = {
				transmissionGeneration: placement.transmissionGeneration,
				transmissionBytes: placement.transmissionBytes,
				estimatedDecodedBytes: placement.estimatedDecodedBytes,
			};
			if (cachedImage) this.uploadedKittyImages.delete(placement.imageId);
			this.uploadedKittyImages.set(placement.imageId, nextCachedImage);

			return cachedImage?.transmissionGeneration === placement.transmissionGeneration
				? placement.replacementLine
				: line;
		});

		let cachedOffscreenImageCount = 0;
		let cachedOffscreenTransmissionBytes = 0;
		let cachedOffscreenDecodedBytes = 0;
		for (const [imageId, cachedImage] of this.uploadedKittyImages) {
			if (visibleImageIds.has(imageId)) continue;
			cachedOffscreenImageCount += 1;
			cachedOffscreenTransmissionBytes += cachedImage.transmissionBytes;
			cachedOffscreenDecodedBytes += cachedImage.estimatedDecodedBytes;
		}

		let evictedImageDeletion = "";
		for (const [imageId, cachedImage] of this.uploadedKittyImages) {
			if (
				cachedOffscreenImageCount <= MAX_CACHED_OFFSCREEN_KITTY_IMAGES &&
				cachedOffscreenTransmissionBytes <= MAX_CACHED_OFFSCREEN_KITTY_TRANSMISSION_BYTES &&
				cachedOffscreenDecodedBytes <= MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES
			) {
				break;
			}
			if (visibleImageIds.has(imageId)) continue;
			evictedImageDeletion += deleteKittyImage(imageId);
			this.uploadedKittyImages.delete(imageId);
			cachedOffscreenImageCount -= 1;
			cachedOffscreenTransmissionBytes -= cachedImage.transmissionBytes;
			cachedOffscreenDecodedBytes -= cachedImage.estimatedDecodedBytes;
		}
		return { lines, evictedImageDeletion };
	}

	protected override resetRenderState(): void {
		this.previousScreen = [];
		this.previousScreenWidth = 0;
		this.previousScreenHeight = 0;
		this.previousPrimaryScrollTop = undefined;
		this.currentLayout = undefined;
		this.layoutRenderCache.clear();
		this.jumpToBottomRect = undefined;
	}

	/** Scroll-only invalidation keeps the immutable transcript lines cached. */
	private requestScrollRender(): void {
		super.requestRender();
	}

	/** Any ordinary render request may reflect content/state changes, so drop cached layout lines. */
	override requestRender(force = false): void {
		this.layoutRenderCache.clear();
		super.requestRender(force);
	}

	setWheelScrollLines(lines: number): void {
		this.wheelScrollLines = Math.max(1, Math.floor(lines));
	}

	scrollBy(lines: number): void {
		this.getPrimaryScrollView().scrollBy(lines);
		this.requestScrollRender();
	}

	scrollToTop(): void {
		this.getPrimaryScrollView().scrollToStart();
		this.requestScrollRender();
	}

	scrollToBottom(): void {
		this.getPrimaryScrollView().scrollToEnd();
		this.requestScrollRender();
	}

	private scrollToPrompt(direction: -1 | 1): void {
		if (!this.currentLayout) return;
		const scrollView = this.getPrimaryScrollView();
		const lines = getScrollViewBox(this.currentLayout, scrollView)?.scrollContentLines;
		if (!lines) return;

		for (let row = scrollView.scrollTop + direction; row >= 0 && row < lines.length; row += direction) {
			if (!OSC133_PROMPT_START.test(lines[row] ?? "")) continue;
			scrollView.scrollTo(row);
			this.requestScrollRender();
			return;
		}
	}

	/** Show a transient message in the alternate-screen flash stack. */
	flash(message: string, durationMs?: number): void {
		this.flashes.flash(message, durationMs);
	}

	private handleViewportInput(data: string): { consume?: boolean } | undefined {
		if (data === FOCUS_OUT) {
			const hadActiveSelection = this.selectionPressActive;
			this.selectionPressActive = false;
			this.stopSelectionAutoScroll();
			this.stopScrollbarHover();
			this.stopScrollbarDrag();
			this.pressedUrl = undefined;
			this.selectionDragged = false;
			if (hadActiveSelection) {
				this.selectionAnchor = undefined;
				this.selectionFocus = undefined;
			}
			this.requestRender();
			return { consume: true };
		}
		if (data === FOCUS_IN) return { consume: true };

		const wheelEvents = this.parseWheelEvents(data);
		if (wheelEvents) {
			this.routeWheel(wheelEvents);
			return { consume: true };
		}
		const mouseEvent = this.parseSgrMouseEvent(data);
		if (mouseEvent) {
			if (this.handleJumpToBottomMouseEvent(mouseEvent)) return { consume: true };
			const handled = this.handleScrollbarMouseEvent(mouseEvent);
			if (!this.scrollbarDrag) this.updateScrollbarHover(mouseEvent.x, mouseEvent.y);
			if (!handled) this.handleSelectionMouseEvent(mouseEvent);
			return { consume: true };
		}
		if (this.isMouseSequence(data)) return { consume: true };

		const keybindings = getKeybindings();
		const isRelease = isKeyRelease(data);
		if (keybindings.matches(data, "tui.altScreen.pageUp")) {
			if (!isRelease) {
				this.scrollBy(-Math.max(1, this.getPrimaryScrollView().viewportHeight - PAGE_SCROLL_OVERLAP));
			}
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.pageDown")) {
			if (!isRelease) {
				this.scrollBy(Math.max(1, this.getPrimaryScrollView().viewportHeight - PAGE_SCROLL_OVERLAP));
			}
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.previousPrompt")) {
			if (!isRelease) this.scrollToPrompt(-1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.nextPrompt")) {
			if (!isRelease) this.scrollToPrompt(1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.top")) {
			if (!isRelease) this.scrollToTop();
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.bottom")) {
			if (!isRelease) this.scrollToBottom();
			return { consume: true };
		}
		return undefined;
	}

	private parseWheelEvent(data: string): WheelEvent | undefined {
		const sgr = /^\x1b\[<(\d+);(\d+);(\d+)[Mm]$/.exec(data);
		if (sgr) {
			const button = Number.parseInt(sgr[1], 10);
			if ((button & 64) === 0) return undefined;
			const direction = button & 3;
			if (direction !== 0 && direction !== 1) return undefined;
			return {
				direction: direction === 0 ? -1 : 1,
				x: Number.parseInt(sgr[2], 10) - 1,
				y: Number.parseInt(sgr[3], 10) - 1,
			};
		}
		if (data.length === 6 && data.startsWith("\x1b[M")) {
			const button = data.charCodeAt(3) - 32;
			if ((button & 64) === 0) return undefined;
			const direction = button & 3;
			if (direction !== 0 && direction !== 1) return undefined;
			return {
				direction: direction === 0 ? -1 : 1,
				x: data.charCodeAt(4) - 33,
				y: data.charCodeAt(5) - 33,
			};
		}
		return undefined;
	}

	private parseWheelEvents(data: string): WheelEvent[] | undefined {
		const events: WheelEvent[] = [];
		let offset = 0;
		while (offset < data.length) {
			const remaining = data.slice(offset);
			const sgr = /^\x1b\[<\d+;\d+;\d+[Mm]/.exec(remaining);
			if (sgr) {
				const event = this.parseWheelEvent(sgr[0]);
				if (!event) return undefined;
				events.push(event);
				offset += sgr[0].length;
				continue;
			}
			if (remaining.startsWith("\x1b[M")) {
				if (remaining.length < 6) return undefined;
				const event = this.parseWheelEvent(remaining.slice(0, 6));
				if (!event) return undefined;
				events.push(event);
				offset += 6;
				continue;
			}
			return undefined;
		}
		return events.length > 0 ? events : undefined;
	}

	private routeWheel(events: readonly WheelEvent[]): void {
		const grouped: Array<{ x: number; y: number; delta: number }> = [];
		for (const event of events) {
			const previous = grouped[grouped.length - 1];
			const delta = event.direction * this.wheelScrollLines;
			if (previous && previous.x === event.x && previous.y === event.y) {
				previous.delta += delta;
			} else {
				grouped.push({ x: event.x, y: event.y, delta });
			}
		}

		for (const event of grouped) {
			let remaining = event.delta;
			const seen = new Set<ScrollView>();
			for (const scrollView of this.currentLayout ? getScrollViewsAt(this.currentLayout, event.x, event.y) : []) {
				seen.add(scrollView);
				remaining = scrollView.scrollBy(remaining);
				if (remaining === 0 || scrollView.overscroll === "contain") break;
			}
			const primary = this.getPrimaryScrollView();
			if (remaining !== 0 && !seen.has(primary)) primary.scrollBy(remaining);
			this.updateScrollbarHover(event.x, event.y);
		}
		this.requestScrollRender();
	}

	private parseSgrMouseEvent(data: string): SgrMouseEvent | undefined {
		const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
		if (!match) return undefined;
		return {
			button: Number.parseInt(match[1], 10),
			x: Number.parseInt(match[2], 10) - 1,
			y: Number.parseInt(match[3], 10) - 1,
			release: match[4] === "m",
		};
	}

	private getScrollbarTargetAt(x: number, y: number): ScrollbarTarget | undefined {
		if (this.hasOverlay() || !this.currentLayout) return undefined;
		for (const scrollView of getScrollViewsAt(this.currentLayout, x, y)) {
			const box = getScrollViewBox(this.currentLayout, scrollView);
			const geometry = box ? getScrollbarGeometry(box) : undefined;
			if (
				geometry &&
				x === geometry.column &&
				y >= geometry.thumbTop &&
				y < geometry.thumbTop + geometry.thumbHeight
			) {
				return { scrollView, geometry };
			}
		}
		return undefined;
	}

	private setScrollbarHover(scrollView: ScrollView | undefined): void {
		if (scrollView === this.scrollbarHover) return;
		this.scrollbarHover?.setScrollbarActive(false);
		this.scrollbarHover = scrollView;
		this.scrollbarHover?.setScrollbarActive(true);
		this.requestScrollRender();
	}

	private updateScrollbarHover(x: number, y: number): void {
		this.setScrollbarHover(this.getScrollbarTargetAt(x, y)?.scrollView);
	}

	private stopScrollbarHover(): void {
		this.setScrollbarHover(undefined);
	}

	private handleScrollbarMouseEvent(event: SgrMouseEvent): boolean {
		if (this.scrollbarDrag) {
			if (event.release) {
				this.stopScrollbarDrag();
				return true;
			}
			const box = this.currentLayout
				? getScrollViewBox(this.currentLayout, this.scrollbarDrag.scrollView)
				: undefined;
			const geometry = box ? getScrollbarGeometry(box) : undefined;
			if (geometry) {
				const maxThumbOffset = geometry.trackHeight - geometry.thumbHeight;
				const thumbOffset = Math.max(
					0,
					Math.min(maxThumbOffset, event.y - geometry.trackTop - this.scrollbarDrag.grabOffset),
				);
				const scrollTop =
					maxThumbOffset === 0 ? 0 : Math.round((thumbOffset / maxThumbOffset) * geometry.maxScrollTop);
				this.scrollbarDrag.scrollView.scrollTo(scrollTop);
			}
			return true;
		}

		if (event.release || (event.button & 32) !== 0 || (event.button & 3) !== 0) return false;
		const target = this.getScrollbarTargetAt(event.x, event.y);
		if (!target) return false;
		this.stopSelectionAutoScroll();
		this.selectionPressActive = false;
		this.selectionAnchor = undefined;
		this.selectionFocus = undefined;
		this.pressedUrl = undefined;
		this.selectionDragged = false;
		this.setScrollbarHover(target.scrollView);
		this.scrollbarDrag = {
			scrollView: target.scrollView,
			grabOffset: event.y - target.geometry.thumbTop,
		};
		return true;
	}

	private stopScrollbarDrag(): void {
		this.scrollbarDrag = undefined;
	}

	private getScrollSelectionPoint(scrollView: ScrollView, x: number, y: number): SelectionPoint | undefined {
		if (!this.currentLayout) return undefined;
		const box = getScrollViewBox(this.currentLayout, scrollView);
		if (!box || box.rect.height <= 0 || box.clip.height <= 0) return undefined;
		const visibleTop = Math.max(0, box.rect.y, box.clip.y);
		const visibleBottom = Math.min(
			this.terminal.rows - 1,
			box.rect.y + box.rect.height - 1,
			box.clip.y + box.clip.height - 1,
		);
		if (visibleBottom < visibleTop) return undefined;
		const pointerRow = Math.max(visibleTop, Math.min(visibleBottom, y));
		const maxContentRow = Math.max(0, (box.scrollContentLines?.length ?? 1) - 1);
		return {
			row: Math.max(0, Math.min(maxContentRow, scrollView.scrollTop + pointerRow - box.rect.y)),
			col: Math.max(0, Math.min(box.rect.width - 1, x - box.rect.x)),
			scrollView,
		};
	}

	private getSelectionPoint(event: SgrMouseEvent, scrollView?: ScrollView): SelectionPoint {
		if (scrollView) {
			const point = this.getScrollSelectionPoint(scrollView, event.x, event.y);
			if (point) return point;
		}
		return {
			row: Math.max(0, Math.min(this.terminal.rows - 1, event.y)),
			col: Math.max(0, Math.min(this.terminal.columns - 1, event.x)),
		};
	}

	private updateSelectionAutoScroll(event: SgrMouseEvent): void {
		const scrollView = this.selectionAnchor?.scrollView;
		if (!scrollView || !this.currentLayout) {
			this.stopSelectionAutoScroll();
			return;
		}
		const box = getScrollViewBox(this.currentLayout, scrollView);
		if (!box || box.rect.height <= 0 || box.clip.height <= 0) {
			this.stopSelectionAutoScroll();
			return;
		}
		const visibleTop = Math.max(0, box.rect.y, box.clip.y);
		const visibleBottom = Math.min(
			this.terminal.rows - 1,
			box.rect.y + box.rect.height - 1,
			box.clip.y + box.clip.height - 1,
		);
		this.selectionDragPointer = { x: event.x, y: event.y };
		this.selectionAutoScrollDirection = event.y <= visibleTop ? -1 : event.y >= visibleBottom ? 1 : 0;
		if (this.selectionAutoScrollDirection === 0) {
			this.stopSelectionAutoScroll();
			return;
		}
		if (this.selectionAutoScrollTimer) return;
		this.selectionAutoScrollTimer = setInterval(() => this.autoScrollSelection(), 50);
		this.selectionAutoScrollTimer.unref();
	}

	private autoScrollSelection(): void {
		const scrollView = this.selectionAnchor?.scrollView;
		const pointer = this.selectionDragPointer;
		const direction = this.selectionAutoScrollDirection;
		if (!scrollView || !pointer || direction === 0) {
			this.stopSelectionAutoScroll();
			return;
		}
		const remaining = scrollView.scrollBy(direction);
		if (remaining === direction) {
			this.stopSelectionAutoScroll();
			return;
		}
		const point = this.getScrollSelectionPoint(scrollView, pointer.x, pointer.y);
		if (point) this.selectionFocus = point;
		this.requestScrollRender();
	}

	private stopSelectionAutoScroll(): void {
		if (this.selectionAutoScrollTimer) {
			clearInterval(this.selectionAutoScrollTimer);
			this.selectionAutoScrollTimer = undefined;
		}
		this.selectionAutoScrollDirection = 0;
		this.selectionDragPointer = undefined;
	}

	private handleSelectionMouseEvent(event: SgrMouseEvent): void {
		if ((event.button & 3) !== 0) return;
		const anchorScrollView = this.selectionAnchor?.scrollView;
		const point = this.getSelectionPoint(event, anchorScrollView);
		if (event.release) {
			if (!this.selectionPressActive) return;
			this.selectionPressActive = false;
			this.stopSelectionAutoScroll();
			if (!this.selectionAnchor) return;
			this.selectionFocus = point;
			const clickedUrl =
				!this.selectionDragged &&
				this.selectionAnchor.scrollView === point.scrollView &&
				this.selectionAnchor.row === point.row &&
				this.selectionAnchor.col === point.col
					? this.pressedUrl
					: undefined;
			this.pressedUrl = undefined;
			if (clickedUrl && this.openUrl) {
				this.selectionAnchor = undefined;
				this.selectionFocus = undefined;
				try {
					this.openUrl(clickedUrl);
				} catch {
					// URL activation is best-effort.
				}
				this.requestRender();
				return;
			}
			this.copySelectionToClipboard();
			this.requestRender();
			return;
		}
		if ((event.button & 32) !== 0) {
			if (!this.selectionPressActive || !this.selectionAnchor) return;
			this.selectionDragged = true;
			this.pressedUrl = undefined;
			this.selectionFocus = point;
			this.updateSelectionAutoScroll(event);
			this.requestRender();
			return;
		}
		this.stopSelectionAutoScroll();
		this.selectionPressActive = true;
		const scrollView =
			!this.hasOverlay() && this.currentLayout
				? getScrollViewsAt(this.currentLayout, event.x, event.y)[0]
				: undefined;
		const anchor = this.getSelectionPoint(event, scrollView);
		this.selectionAnchor = anchor;
		this.selectionFocus = anchor;
		this.selectionDragged = false;
		this.pressedUrl = getOsc8LinkAtColumn(
			this.previousScreen[Math.max(0, Math.min(this.terminal.rows - 1, event.y))] ?? "",
			Math.max(0, Math.min(this.terminal.columns - 1, event.x)),
		);
		this.requestRender();
	}

	private getSelectionBounds(): { start: SelectionPoint; end: SelectionPoint } | undefined {
		if (!this.selectionAnchor || !this.selectionFocus) return undefined;
		if (this.selectionAnchor.scrollView !== this.selectionFocus.scrollView) return undefined;
		const anchorBeforeFocus =
			this.selectionAnchor.row < this.selectionFocus.row ||
			(this.selectionAnchor.row === this.selectionFocus.row && this.selectionAnchor.col < this.selectionFocus.col);
		if (
			this.selectionAnchor.row === this.selectionFocus.row &&
			this.selectionAnchor.col === this.selectionFocus.col
		) {
			return undefined;
		}
		return anchorBeforeFocus
			? { start: this.selectionAnchor, end: this.selectionFocus }
			: { start: this.selectionFocus, end: this.selectionAnchor };
	}

	private getSelectionColumns(
		line: string,
		row: number,
		selection: { start: SelectionPoint; end: SelectionPoint },
		minColumn = 0,
		maxColumn = visibleWidth(line),
	): { start: number; end: number } {
		const lineWidth = visibleWidth(line);
		let start = Math.max(0, minColumn);
		let end = Math.min(lineWidth, maxColumn);
		if (row === selection.start.row) {
			start = getGraphemeCellRange(line, selection.start.col)?.start ?? Math.min(selection.start.col, lineWidth);
		}
		if (row === selection.end.row) {
			end = getGraphemeCellRange(line, selection.end.col)?.end ?? Math.min(selection.end.col + 1, lineWidth);
		}
		return { start: Math.max(minColumn, start), end: Math.min(maxColumn, end) };
	}

	private copySelectionToClipboard(): void {
		const selection = this.getSelectionBounds();
		if (!selection) return;
		let sourceLines: readonly string[] = this.previousScreen;
		if (selection.start.scrollView) {
			if (!this.currentLayout) return;
			const box = getScrollViewBox(this.currentLayout, selection.start.scrollView);
			if (!box?.scrollContentLines) return;
			sourceLines = box.scrollContentLines;
		}
		const lines: string[] = [];
		for (let row = selection.start.row; row <= selection.end.row; row++) {
			const line = sourceLines[row] ?? "";
			const columns = this.getSelectionColumns(line, row, selection);
			lines.push(
				stripTerminalSequences(
					sliceByColumn(line, columns.start, Math.max(0, columns.end - columns.start), true),
				).trimEnd(),
			);
		}
		const text = lines.join("\n");
		if (text.length === 0) return;
		this.terminal.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
		this.flash("Copied!");
	}

	private applySelectionHighlight(text: string): string {
		let result = "\x1b[7m";
		let index = 0;
		while (index < text.length) {
			const ansi = extractAnsiCode(text, index);
			if (!ansi) {
				result += text[index];
				index += 1;
				continue;
			}
			result += ansi.code;
			if (ansi.code.endsWith("m")) result += "\x1b[7m";
			index += ansi.length;
		}
		return `${result}\x1b[27m`;
	}

	private applySelection(screen: string[], layout = this.currentLayout): string[] {
		const selection = this.getSelectionBounds();
		if (!selection) return screen;
		let screenSelection = selection;
		let minRow = 0;
		let maxRow = screen.length - 1;
		let minColumn = 0;
		let maxColumn = this.terminal.columns;
		if (selection.start.scrollView) {
			if (!layout) return screen;
			const box = getScrollViewBox(layout, selection.start.scrollView);
			if (!box) return screen;
			minRow = Math.max(0, box.rect.y, box.clip.y);
			maxRow = Math.min(screen.length - 1, box.rect.y + box.rect.height - 1, box.clip.y + box.clip.height - 1);
			minColumn = Math.max(0, box.rect.x, box.clip.x);
			maxColumn = Math.min(this.terminal.columns, box.rect.x + box.rect.width, box.clip.x + box.clip.width);
			screenSelection = {
				start: {
					row: box.rect.y + selection.start.row - selection.start.scrollView.scrollTop,
					col: box.rect.x + selection.start.col,
					scrollView: selection.start.scrollView,
				},
				end: {
					row: box.rect.y + selection.end.row - selection.start.scrollView.scrollTop,
					col: box.rect.x + selection.end.col,
					scrollView: selection.start.scrollView,
				},
			};
		}
		return screen.map((line, row) => {
			if (
				row < minRow ||
				row > maxRow ||
				row < screenSelection.start.row ||
				row > screenSelection.end.row ||
				isImageLine(line)
			) {
				return line;
			}
			const lineWidth = visibleWidth(line);
			const columns = this.getSelectionColumns(line, row, screenSelection, minColumn, maxColumn);
			if (columns.end <= columns.start) return line;
			const before = sliceByColumn(line, 0, columns.start, true);
			const selected = sliceByColumn(line, columns.start, columns.end - columns.start, true);
			const after = sliceByColumn(line, columns.end, Math.max(0, lineWidth - columns.end), true);
			return `${before}${this.applySelectionHighlight(selected)}${after}`;
		});
	}

	private isMouseSequence(data: string): boolean {
		return /^\x1b\[<\d+;\d+;\d+[Mm]$/.test(data) || (data.length === 6 && data.startsWith("\x1b[M"));
	}

	private getJumpToBottomLabel(): string {
		if (this.jumpToBottomLabel !== undefined) return this.jumpToBottomLabel;
		const keys = getKeybindings().getKeys("tui.altScreen.bottom");
		return keys.length > 0 ? ` ↓ jump to bottom (${keys[0]}) ` : " ↓ jump to bottom ";
	}

	/** Overlay a clickable "jump to bottom" pill when the primary scroll view is scrolled up. */
	private compositeJumpToBottom(screen: string[], width: number, layout: LayoutFrame): string[] {
		this.jumpToBottomRect = undefined;
		if (!this.jumpToBottomEnabled || this.hasOverlay()) return screen;
		const scrollView = layout.primaryScrollView;
		if (!scrollView || scrollView.isFollowingEnd) return screen;
		if (scrollView.scrollDistanceFromEnd < this.jumpToBottomThreshold) return screen;
		const box = getScrollViewBox(layout, scrollView);
		if (!box) return screen;
		const visibleTop = Math.max(0, box.rect.y, box.clip.y);
		const visibleBottom = Math.min(
			screen.length - 1,
			box.rect.y + box.rect.height - 1,
			box.clip.y + box.clip.height - 1,
		);
		if (visibleBottom < visibleTop) return screen;
		const clipLeft = Math.max(0, box.clip.x);
		const clipWidth = Math.min(width, box.clip.x + box.clip.width) - clipLeft;
		if (clipWidth <= 0) return screen;
		const label = truncateToWidth(this.getJumpToBottomLabel(), clipWidth, "");
		const pillWidth = visibleWidth(label);
		if (pillWidth <= 0 || isImageLine(screen[visibleBottom] ?? "")) return screen;
		const x = clipLeft + Math.max(0, Math.floor((clipWidth - pillWidth) / 2));
		const result = [...screen];
		result[visibleBottom] = compositeTuiLine(
			result[visibleBottom] ?? "",
			this.jumpToBottomStyle(label),
			x,
			pillWidth,
			width,
		);
		this.jumpToBottomRect = { x, y: visibleBottom, width: pillWidth };
		return result;
	}

	private handleJumpToBottomMouseEvent(event: SgrMouseEvent): boolean {
		const rect = this.jumpToBottomRect;
		if (!rect || event.release) return false;
		if ((event.button & 32) !== 0 || (event.button & 3) !== 0) return false;
		if (event.y !== rect.y || event.x < rect.x || event.x >= rect.x + rect.width) return false;
		this.stopSelectionAutoScroll();
		this.selectionPressActive = false;
		this.selectionAnchor = undefined;
		this.selectionFocus = undefined;
		this.pressedUrl = undefined;
		this.selectionDragged = false;
		this.scrollToBottom();
		return true;
	}

	private compositeFlashes(screen: string[], width: number, height: number): string[] {
		const flashLines = this.flashes.render(width).slice(-height);
		if (flashLines.length === 0) return screen;
		const result = [...screen];
		while (result.length < height) result.push("");
		for (let row = 0; row < flashLines.length; row++) {
			const line = flashLines[row]!;
			const flashWidth = visibleWidth(line);
			if (flashWidth === 0) continue;
			result[row] = compositeTuiLine(result[row] ?? "", line, width - flashWidth, flashWidth, width);
		}
		return result;
	}

	private sameJumpToBottomRect(a: JumpToBottomRect | undefined, b: JumpToBottomRect | undefined): boolean {
		return a?.x === b?.x && a?.y === b?.y && a?.width === b?.width;
	}

	private withoutColumn(line: string, column: number | undefined, width: number): string {
		if (column === undefined || column < 0 || column >= width) return line;
		return `${sliceByColumn(line, 0, column, true)}${sliceByColumn(line, column + 1, width - column - 1, true)}`;
	}

	/** Strip fixed-position cells that are redrawn independently after a terminal scroll. */
	private withoutSpans(
		line: string,
		scrollbarColumn: number | undefined,
		pillSpan: JumpToBottomRect | undefined,
		width: number,
	): string {
		const spans: Array<{ start: number; width: number }> = [];
		if (scrollbarColumn !== undefined && scrollbarColumn >= 0 && scrollbarColumn < width) {
			spans.push({ start: scrollbarColumn, width: 1 });
		}
		if (pillSpan) spans.push({ start: pillSpan.x, width: pillSpan.width });
		// Strip higher-start spans first so lower column indices stay valid.
		spans.sort((a, b) => b.start - a.start);
		let result = line;
		for (const span of spans) {
			const end = Math.min(width, span.start + span.width);
			if (span.start < 0 || span.start >= width || end <= span.start) continue;
			result = `${sliceByColumn(result, 0, span.start, true)}${sliceByColumn(result, end, width - end, true)}`;
		}
		// compositeTuiLine adds boundary resets and overlay styling around the pill;
		// those sequences are not part of the underlying row being compared.
		return pillSpan ? stripTerminalSequences(result) : result;
	}

	private detectScrollShift(
		screen: string[],
		nextLayout: LayoutFrame,
		width: number,
		height: number,
		delta: number,
	): ScrollShift | undefined {
		const scrollView = nextLayout.primaryScrollView;
		const previousLayout = this.currentLayout;
		if (!scrollView || !previousLayout || previousLayout.primaryScrollView !== scrollView) return undefined;
		if (Math.abs(delta) < 1 || Math.abs(delta) >= height) return undefined;

		const previousBox = getScrollViewBox(previousLayout, scrollView);
		const nextBox = getScrollViewBox(nextLayout, scrollView);
		if (!previousBox || !nextBox) return undefined;
		const sameRect = (a: typeof previousBox.rect, b: typeof nextBox.rect): boolean =>
			a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
		const sameClip = (a: typeof previousBox.clip, b: typeof nextBox.clip): boolean =>
			a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
		if (!sameRect(previousBox.rect, nextBox.rect) || !sameClip(previousBox.clip, nextBox.clip)) return undefined;
		// DECSTBM scrolls every column, so only use it when the viewport owns the full terminal width.
		if (
			previousBox.rect.x !== 0 ||
			previousBox.rect.width !== width ||
			previousBox.clip.x !== 0 ||
			previousBox.clip.width !== width
		) {
			return undefined;
		}

		const top = Math.max(0, previousBox.rect.y, previousBox.clip.y);
		const bottom = Math.min(
			height - 1,
			previousBox.rect.y + previousBox.rect.height - 1,
			previousBox.clip.y + previousBox.clip.height - 1,
		);
		if (bottom < top || Math.abs(delta) >= bottom - top + 1) return undefined;

		const previousScrollbar = getScrollbarGeometry(previousBox);
		const nextScrollbar = getScrollbarGeometry(nextBox);
		if (previousScrollbar && nextScrollbar && previousScrollbar.column !== nextScrollbar.column) return undefined;
		const scrollbarColumn = nextScrollbar?.column ?? previousScrollbar?.column;

		// The pill is composited at a fixed viewport row before this comparison, even
		// though the content underneath it moved. A changed pill rect is already a
		// conservative full-diff fallback in doRender; with a stable rect, exclude
		// the pill on either side of the shifted row pair and repaint it below.
		const pillRect = this.jumpToBottomRect;
		const overlapStart = top + Math.max(0, -delta);
		const overlapEnd = bottom - Math.max(0, delta);
		for (let row = overlapStart; row <= overlapEnd; row++) {
			const previousRow = row + delta;
			const pillSpan = pillRect && (row === pillRect.y || previousRow === pillRect.y) ? pillRect : undefined;
			if (
				this.withoutSpans(screen[row] ?? "", scrollbarColumn, pillSpan, width) !==
				this.withoutSpans(this.previousScreen[previousRow] ?? "", scrollbarColumn, pillSpan, width)
			) {
				return undefined;
			}
		}

		const expectedScreen = Array.from({ length: height }, (_, row) => this.previousScreen[row] ?? "");
		for (let row = top; row <= bottom; row++) {
			const previousRow = row + delta;
			expectedScreen[row] =
				previousRow >= top && previousRow <= bottom ? (this.previousScreen[previousRow] ?? "") : "";
		}
		return { top, bottom, delta, scrollbarColumn, expectedScreen };
	}

	protected override doRender(): void {
		if (this.stopped || !this.altScreenActive) return;
		const width = Math.max(1, this.terminal.columns);
		const height = Math.max(1, this.terminal.rows);
		const previousJumpToBottomRect = this.jumpToBottomRect;
		const root = this.layoutRoot ?? this.implicitScrollView;
		const nextLayout = renderLayoutFrame(root, width, height, () => this.requestRender(), {
			requestScrollRender: () => this.requestScrollRender(),
			renderCache: this.layoutRenderCache,
		});
		let screen = nextLayout.lines.map((line) => line.replace(OSC133_ZONE_PREFIX, ""));
		screen = this.compositeJumpToBottom(screen, width, nextLayout);
		screen = this.compositeOverlays(screen, width, height);
		if (screen.length > height) screen = screen.slice(screen.length - height);
		screen = this.applySelection(screen, nextLayout);
		screen = this.compositeFlashes(screen, width, height);

		const cursorPos = this.extractCursorPosition(screen, height);
		screen = this.applyLineResets(screen).map((line) => {
			if (isImageLine(line) || visibleWidth(line) <= width) return line;
			return sliceByColumn(line, 0, width, true);
		});

		const fullRedraw =
			this.previousScreen.length === 0 || this.previousScreenWidth !== width || this.previousScreenHeight !== height;
		const imagesNeedRedraw = screen.some(
			(line, row) =>
				line !== this.previousScreen[row] && (isImageLine(line) || isImageLine(this.previousScreen[row] ?? "")),
		);
		const jumpToBottomChanged = !this.sameJumpToBottomRect(previousJumpToBottomRect, this.jumpToBottomRect);
		const selectionActive = this.getSelectionBounds() !== undefined;
		const hasImageLines = screen.some(isImageLine) || this.previousScreen.some(isImageLine);
		const primaryScrollTop = nextLayout.primaryScrollView?.scrollTop;
		const primaryScrollDelta =
			primaryScrollTop === undefined || this.previousPrimaryScrollTop === undefined
				? 0
				: primaryScrollTop - this.previousPrimaryScrollTop;
		const scrollShift =
			!fullRedraw &&
			!imagesNeedRedraw &&
			!this.hasOverlay() &&
			!selectionActive &&
			!jumpToBottomChanged &&
			!hasImageLines &&
			primaryScrollDelta !== 0
				? this.detectScrollShift(screen, nextLayout, width, height, primaryScrollDelta)
				: undefined;
		const redrawImages = fullRedraw || imagesNeedRedraw;
		const hadUploadedKittyImages = this.uploadedKittyImages.size > 0;
		const preparedKittyScreen =
			redrawImages && this.imageProtocol === "kitty"
				? this.prepareKittyScreen(screen)
				: { lines: screen, evictedImageDeletion: "" };

		let buffer = BEGIN_SYNCHRONIZED_OUTPUT;
		if (fullRedraw) {
			this.fullRedrawCount += 1;
			const clearImages =
				this.imageProtocol === "kitty" && hadUploadedKittyImages
					? deleteAllKittyPlacements()
					: this.deleteKittyImages();
			buffer += `${clearImages}\x1b[2J`;
		} else if (imagesNeedRedraw) {
			if (this.imageProtocol === "iterm2") buffer += "\x1b[2J";
			else if (this.imageProtocol === "kitty") buffer += deleteAllKittyPlacements();
		}
		buffer += preparedKittyScreen.evictedImageDeletion;

		if (scrollShift) {
			// Reset SGR first: terminals fill rows exposed by SU/SD with the current background (BCE).
			buffer += `\x1b[0m\x1b[${scrollShift.top + 1};${scrollShift.bottom + 1}r`;
			buffer += scrollShift.delta > 0 ? `\x1b[${scrollShift.delta}S` : `\x1b[${-scrollShift.delta}T`;
			buffer += "\x1b[r\x1b[1;1H";
			for (let row = 0; row < height; row++) {
				if (screen[row] === scrollShift.expectedScreen[row]) continue;
				if (
					scrollShift.scrollbarColumn !== undefined &&
					row >= scrollShift.top &&
					row <= scrollShift.bottom &&
					this.withoutColumn(screen[row] ?? "", scrollShift.scrollbarColumn, width) ===
						this.withoutColumn(scrollShift.expectedScreen[row] ?? "", scrollShift.scrollbarColumn, width)
				) {
					const scrollbarCell = sliceByColumn(screen[row] ?? "", scrollShift.scrollbarColumn, 1, true) || " ";
					buffer += `\x1b[${row + 1};${scrollShift.scrollbarColumn + 1}H${scrollbarCell}\x1b[0m`;
				} else {
					buffer += `\x1b[${row + 1};1H\x1b[2K${screen[row] ?? ""}`;
				}
			}
		} else {
			for (let row = 0; row < height; row++) {
				if (!fullRedraw && !imagesNeedRedraw && screen[row] === this.previousScreen[row]) continue;
				buffer += `\x1b[${row + 1};1H\x1b[2K${preparedKittyScreen.lines[row] ?? ""}`;
			}
		}

		if (cursorPos) {
			buffer += `\x1b[${cursorPos.row + 1};${Math.min(width, cursorPos.col) + 1}H`;
			buffer += this.getShowHardwareCursor() ? "\x1b[?25h" : "\x1b[?25l";
		} else {
			buffer += "\x1b[?25l";
		}
		buffer += END_SYNCHRONIZED_OUTPUT;
		this.terminal.write(buffer);

		this.previousScreen = screen;
		this.previousScreenWidth = width;
		this.previousScreenHeight = height;
		this.previousPrimaryScrollTop = primaryScrollTop;
		this.currentLayout = nextLayout;
	}
}
