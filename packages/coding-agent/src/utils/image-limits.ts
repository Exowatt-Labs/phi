/**
 * Keep every image in an outgoing request within provider limits.
 *
 * Images are fitted to Claude's native resolution when they enter the session,
 * but that alone cannot protect a session: history recorded by older builds,
 * tool and extension images, and limits that depend on the whole request (image
 * count, total payload) are only knowable when the request is built. The
 * session is replayed on every turn, so a single oversized image would fail
 * every request after it. The guard fixes violations in the outgoing copy only;
 * the session keeps the originals.
 */

import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { processImage } from "./image-process.ts";
import { resizeImage } from "./image-resize.ts";
import { CLAUDE_NATIVE_IMAGE_LIMITS, DEFAULT_MAX_IMAGE_BYTES } from "./image-resize-core.ts";

export interface ImageRequestLimits {
	/** Largest base64 payload per image. */
	maxImageBytes: number;
	/** Hard per-image pixel limit. */
	maxDimension: number;
	/** Past this many images in one request, every image must fit manyImageMaxDimension. */
	manyImageThreshold: number;
	manyImageMaxDimension: number;
	/** Total base64 image payload per request. */
	requestImageBudgetBytes: number;
}

export const DEFAULT_IMAGE_REQUEST_LIMITS: ImageRequestLimits = {
	maxImageBytes: DEFAULT_MAX_IMAGE_BYTES,
	maxDimension: 8000,
	manyImageThreshold: 20,
	manyImageMaxDimension: 2000,
	// Bedrock caps the whole InvokeModel body at 25,000,000 bytes; leave room for text, tools, and JSON.
	requestImageBudgetBytes: 16 * 1024 * 1024,
};

/** Over the payload budget, the newest images stay as they are; older lossless ones are re-encoded as JPEG. */
const UNTOUCHED_NEWEST_IMAGES = 3;
const COMPACT_JPEG_QUALITY = 85;
/** Enough base64 to reach the dimensions in any PNG, GIF, or WebP header and in most JPEGs. */
const HEADER_SCAN_CHARS = 256 * 1024;

const OMITTED_OVERSIZED: TextContent = {
	type: "text",
	text: "[Image omitted from this request: it exceeds provider image limits and could not be reduced.]",
};
const OMITTED_FOR_BUDGET: TextContent = {
	type: "text",
	text: "[Earlier image omitted from this request to stay within the provider's request size limit.]",
};

type RequestImage = ImageContent | TextContent;

interface ImageRef {
	messageIndex: number;
	blockIndex: number;
	image: ImageContent;
}

// Image blocks are stable objects across turns (convertToLlm passes user and tool-result messages through),
// so per-block caches make repeat requests cheap and keep the bytes identical for prompt caching.
const dimensionsCache = new WeakMap<ImageContent, { width: number; height: number } | null>();
const variantCache = new WeakMap<ImageContent, Map<string, Promise<RequestImage>>>();

function imageDimensions(image: ImageContent): { width: number; height: number } | null {
	const cached = dimensionsCache.get(image);
	if (cached !== undefined) return cached;
	const parsed =
		getImageDimensions(image.data.slice(0, HEADER_SCAN_CHARS), image.mimeType) ??
		(image.data.length > HEADER_SCAN_CHARS ? getImageDimensions(image.data, image.mimeType) : null);
	const dimensions = parsed ? { width: parsed.widthPx, height: parsed.heightPx } : null;
	dimensionsCache.set(image, dimensions);
	return dimensions;
}

function cachedVariant(image: ImageContent, key: string, make: () => Promise<RequestImage>): Promise<RequestImage> {
	let variants = variantCache.get(image);
	if (!variants) {
		variants = new Map();
		variantCache.set(image, variants);
	}
	let variant = variants.get(key);
	if (!variant) {
		variant = make();
		variants.set(key, variant);
	}
	return variant;
}

async function fitToHardLimits(image: ImageContent, maxDimension: number, maxBytes: number): Promise<RequestImage> {
	try {
		const result = await processImage(Buffer.from(image.data, "base64"), image.mimeType, {
			resizeOptions: {
				maxWidth: Math.min(maxDimension, CLAUDE_NATIVE_IMAGE_LIMITS.maxWidth),
				maxHeight: Math.min(maxDimension, CLAUDE_NATIVE_IMAGE_LIMITS.maxHeight),
				maxBytes,
			},
		});
		return result.ok ? { type: "image", data: result.data, mimeType: result.mimeType } : OMITTED_OVERSIZED;
	} catch {
		return OMITTED_OVERSIZED;
	}
}

/** Re-encode a lossless image as JPEG at its current size; returns the image unchanged when that saves nothing. */
async function compactImage(image: ImageContent): Promise<RequestImage> {
	if (image.mimeType === "image/jpeg") return image;
	try {
		const dimensions = imageDimensions(image);
		const result = await resizeImage(Buffer.from(image.data, "base64"), image.mimeType, {
			maxWidth: dimensions?.width ?? CLAUDE_NATIVE_IMAGE_LIMITS.maxWidth,
			maxHeight: dimensions?.height ?? CLAUDE_NATIVE_IMAGE_LIMITS.maxHeight,
			maxVisualTokens: Number.POSITIVE_INFINITY,
			// A cap equal to the current size forces a re-encode of an image that already fits.
			maxBytes: image.data.length,
			preferLosslessBelowBytes: 0,
			jpegQuality: COMPACT_JPEG_QUALITY,
		});
		return result && result.data.length < image.data.length
			? { type: "image", data: result.data, mimeType: result.mimeType }
			: image;
	} catch {
		return image;
	}
}

function payloadBytes(image: RequestImage): number {
	return image.type === "image" ? image.data.length : 0;
}

/**
 * Return `messages` with every image inside provider limits for one request: per-image
 * size and dimensions, the stricter dimension limit for many-image requests, and a total
 * payload budget. Only violations are touched; the input is never mutated, and when
 * nothing needs fixing the same array is returned.
 */
export async function fitImagesToProviderLimits(
	messages: Message[],
	limits: ImageRequestLimits = DEFAULT_IMAGE_REQUEST_LIMITS,
): Promise<Message[]> {
	const refs: ImageRef[] = [];
	messages.forEach((message, messageIndex) => {
		if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) return;
		message.content.forEach((block, blockIndex) => {
			if (block.type === "image") refs.push({ messageIndex, blockIndex, image: block });
		});
	});
	if (refs.length === 0) return messages;

	try {
		const maxDimension = refs.length > limits.manyImageThreshold ? limits.manyImageMaxDimension : limits.maxDimension;
		const fitted: RequestImage[] = [];
		for (const { image } of refs) {
			const dimensions = imageDimensions(image);
			const oversized =
				image.data.length >= limits.maxImageBytes ||
				(dimensions !== null && Math.max(dimensions.width, dimensions.height) > maxDimension);
			fitted.push(
				oversized
					? await cachedVariant(image, `fit:${maxDimension}:${limits.maxImageBytes}`, () =>
							fitToHardLimits(image, maxDimension, limits.maxImageBytes),
						)
					: image,
			);
		}

		// Decided on the uncompacted total, so the choice only changes when images enter or leave the
		// context. Compacting everything but the newest few keeps later changes near the end of the
		// request, where they invalidate the least of the prompt cache.
		let total = fitted.reduce((sum, image) => sum + payloadBytes(image), 0);
		if (total > limits.requestImageBudgetBytes) {
			for (let i = 0; i < fitted.length - UNTOUCHED_NEWEST_IMAGES; i++) {
				const image = fitted[i];
				if (image.type !== "image") continue;
				const compacted = await cachedVariant(image, "compact", () => compactImage(image));
				total += payloadBytes(compacted) - payloadBytes(image);
				fitted[i] = compacted;
			}
			for (let i = 0; i < fitted.length && total > limits.requestImageBudgetBytes; i++) {
				if (fitted[i].type !== "image") continue;
				total -= payloadBytes(fitted[i]);
				fitted[i] = OMITTED_FOR_BUDGET;
			}
		}

		if (fitted.every((image, i) => image === refs[i].image)) return messages;

		const output = messages.slice();
		const contents = new Map<number, (TextContent | ImageContent)[]>();
		refs.forEach((ref, i) => {
			if (fitted[i] === ref.image) return;
			let content = contents.get(ref.messageIndex);
			if (!content) {
				content = [...(messages[ref.messageIndex].content as (TextContent | ImageContent)[])];
				contents.set(ref.messageIndex, content);
			}
			content[ref.blockIndex] = fitted[i];
		});
		for (const [messageIndex, content] of contents) {
			output[messageIndex] = { ...messages[messageIndex], content } as Message;
		}
		return output;
	} catch {
		// Never fail a request here: without the guard it is sent exactly as before.
		return messages;
	}
}

/**
 * Fit images a caller supplies with a prompt (RPC and SDK `images`) the same way
 * images read from disk are fitted. An image that cannot be processed is passed
 * through unchanged; the request-time guard still bounds it.
 */
export async function fitSuppliedImages(
	images: readonly ImageContent[],
	options?: { autoResizeImages?: boolean },
): Promise<ImageContent[]> {
	const fitted: ImageContent[] = [];
	for (const image of images) {
		try {
			const result = await processImage(Buffer.from(image.data, "base64"), image.mimeType, {
				autoResizeImages: options?.autoResizeImages ?? true,
			});
			fitted.push(
				result.ok && (result.data !== image.data || result.mimeType !== image.mimeType)
					? { type: "image", data: result.data, mimeType: result.mimeType }
					: image,
			);
		} catch {
			fitted.push(image);
		}
	}
	return fitted;
}
