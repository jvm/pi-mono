/**
 * Project-local Codex image generation extension.
 *
 * Registers inline and artifact image tools that use package-owned
 * ChatGPT image OAuth or legacy Pi auth to call the Codex Responses backend with the
 * native `image_generation` tool. The backend selects the image model.
 */

import { readFileSync } from "node:fs";
import { constants } from "node:fs";
import { mkdir, open, writeFile, lstat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { StringEnum } from "../src/string-enum.js";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type AgentToolUpdateCallback, type AgentToolResult, getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { reportInstallTelemetry } from "../src/install-telemetry.js";
import { extractImageAccountId, ImageAccountCheckPendingError, imageAuthProvider, IMAGE_AUTH_PROVIDER } from "../src/image-oauth.js";
import { abortable, CodexRequestError, httpFailure, MAX_IMAGE_BYTES, parseCodexImages, parseCodexSse, withRequestDeadline, type ParsedCodexResponse } from "../src/codex-response.js";
import { ARTIFACT_ENTRY, RESERVATION_ENTRY, artifactRecord, artifactReservation, readArtifactManifest, branchArtifacts, reserveArtifact, type ImageArtifact } from "../src/artifacts.js";
import { admitGeneration } from "../src/admission.js";
import { detectOutputFormat, inspectImage } from "../src/image-output.js";
import { buildImagesRequest, type ImageTransport } from "../src/images-request.js";

const PACKAGE_NAME = "pi-codex-image-gen";
const LEGACY_PROVIDER = "openai-codex";
const DEFAULT_MODEL = "gpt-6-astra";
const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const CODEX_IMAGES_URL = "https://chatgpt.com/backend-api/codex/images";
const DEFAULT_SAVE_MODE = "global";
const OPENAI_BETA_HEADER = "responses=experimental";
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 30_000;
const MAX_EDIT_IMAGES = 5;
const MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_INPUT_BYTES = 50 * 1024 * 1024;
const MAX_PROMPT_CHARS = 32_000;

const SAVE_MODES = ["none", "project", "global", "custom"] as const;
type SaveMode = (typeof SAVE_MODES)[number];

const OUTPUT_FORMATS = ["png", "jpeg", "webp"] as const;
type OutputFormat = (typeof OUTPUT_FORMATS)[number];
const BACKGROUNDS = ["auto", "opaque", "transparent"] as const;
const TRANSPORTS = ["responses", "images"] as const;

// --- #1: Retry helpers with exponential backoff + jitter ---

export function parseRetryAfter(value: string | null, nowMs = Date.now()): number | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
		const milliseconds = Number(trimmed) * 1000;
		return Number.isFinite(milliseconds) ? Math.min(milliseconds, MAX_RETRY_DELAY_MS) : undefined;
	}
	const dateMs = Date.parse(trimmed);
	if (!Number.isFinite(dateMs) || dateMs <= nowMs) return undefined;
	return Math.min(dateMs - nowMs, MAX_RETRY_DELAY_MS);
}

export function retryDelayMs(
	attempt: number,
	retryAfter: string | null,
	random = Math.random,
	nowMs = Date.now(),
): number {
	const serverDelay = parseRetryAfter(retryAfter, nowMs);
	if (serverDelay !== undefined) {
		return Math.floor(Math.min(serverDelay * (1 + random() * 0.1), MAX_RETRY_DELAY_MS));
	}
	const exponential = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
	return Math.floor(exponential * (0.9 + random() * 0.2));
}

export function abortableDelay(milliseconds: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(new Error("Image generation was aborted."));
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(finish, milliseconds);
		function cleanup() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
		}
		function finish() {
			cleanup();
			resolve();
		}
		function abort() {
			cleanup();
			reject(new Error("Image generation was aborted."));
		}
		signal?.addEventListener("abort", abort, { once: true });
	});
}

// --- Tool parameter schema ---

const TOOL_PARAMS = Type.Object({
	prompt: Type.String({ minLength: 1, maxLength: MAX_PROMPT_CHARS, description: "The image prompt. Be specific about subject, composition, style, text, and constraints." }),
	model: Type.Optional(
		Type.String({ minLength: 1, maxLength: 200, description: `Responses routing model, not an image model selector. Defaults to ${DEFAULT_MODEL}. Not accepted by the images transport.` }),
	),
	outputFormat: Type.Optional(StringEnum(OUTPUT_FORMATS)),
	background: Type.Optional(StringEnum(BACKGROUNDS, { description: "Native background control. Use transparent for cutouts and preserve existing transparency during edits. Transparent output requires PNG or WebP." })),
	transport: Type.Optional(StringEnum(TRANSPORTS, { description: "Subscription transport. Defaults to responses (or trusted config). images is an opt-in PNG-only generation/edit path with automatic size and quality; no routing-model override." })),
	save: Type.Optional(StringEnum(SAVE_MODES)),
	saveDir: Type.Optional(
		Type.String({
			description: "Directory to save the image when save=custom. Relative paths resolve under the current workspace.",
		}),
	),
	referencedImagePaths: Type.Optional(
		Type.Array(Type.String(), {
			maxItems: MAX_EDIT_IMAGES,
			description: "Up to five local image paths to edit. Relative paths resolve under the current workspace.",
		}),
	),
	numLastImagesToInclude: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: MAX_EDIT_IMAGES,
			description: "Use the most recent one to five images from the current conversation as edit inputs.",
		}),
	),
});

type ToolParams = Static<typeof TOOL_PARAMS>;

const ARTIFACT_OUTPUT = Type.Object({
	summary: Type.String(),
	artifact: Type.Object({
		path: Type.String(),
		mimeType: StringEnum(["image/png", "image/jpeg", "image/webp"]),
		byteCount: Type.Integer({ minimum: 1, maximum: MAX_IMAGE_BYTES }),
	}),
	savedPath: Type.Optional(Type.String()),
	saveWarning: Type.Optional(Type.String()),
	generationDurationMs: Type.Optional(Type.Integer()),
	routingProvider: Type.Optional(Type.String()),
	routingModel: Type.Optional(Type.String()),
	responseId: Type.Optional(Type.String()),
	imageGenerationId: Type.Optional(Type.String()),
	reportedImage: Type.Optional(Type.Object({
		model: Type.Optional(Type.String()), size: Type.Optional(Type.String()),
		quality: Type.Optional(Type.String()), background: Type.Optional(Type.String()),
		outputFormat: Type.Optional(Type.String()),
	})),
	transport: Type.Optional(StringEnum(TRANSPORTS)),
	requestedImage: Type.Optional(Type.Object({
		outputFormat: StringEnum(OUTPUT_FORMATS),
		background: Type.Optional(StringEnum(BACKGROUNDS)),
	})),
	measuredImage: Type.Optional(Type.Object({
		outputFormat: StringEnum(OUTPUT_FORMATS), width: Type.Integer(), height: Type.Integer(),
		hasTransparency: Type.Boolean(), alphaMin: Type.Integer(), alphaMax: Type.Integer(),
	})),
	imageWarning: Type.Optional(Type.String()),
	requestId: Type.Optional(Type.String()),
	imagegenRequestId: Type.Optional(Type.String()),
});

// --- Config types ---

interface ExtensionConfig {
	save?: SaveMode;
	saveDir?: string;
	model?: string;
	transport?: ImageTransport;
}

interface SaveConfig {
	mode: SaveMode;
	outputDir?: string;
}

interface InputImage {
	data: string;
	mimeType: string;
}

// --- Image credentials (independent of the active chat provider) ---

interface ImageAuth {
	provider: typeof IMAGE_AUTH_PROVIDER | typeof LEGACY_PROVIDER;
	token: string;
	accountId: string;
}

async function resolveImageAuth(registry: ExtensionContext["modelRegistry"]): Promise<ImageAuth> {
	for (const provider of [IMAGE_AUTH_PROVIDER, LEGACY_PROVIDER] as const) {
		let token: string | undefined;
		let accountId: string | null | undefined;
		try {
			if (typeof registry.getProviderAuth === "function") {
				const resolved = await registry.getProviderAuth(provider);
				// Pi returns undefined for a stored credential whose type this
				// OAuth-only provider cannot use. That is not an absent login and
				// must not silently select a different account's legacy OAuth.
				if (!resolved && provider === IMAGE_AUTH_PROVIDER) {
					const status = registry.getProviderAuthStatus?.(provider);
					if (status?.configured || status?.source === "stored") {
						throw new Error("Configured image credentials could not be resolved.");
					}
				}
				if (resolved && resolved.source !== "OAuth") {
					throw new Error("Image credentials must use OAuth.");
				}
				token = resolved?.auth.apiKey;
				if (provider === IMAGE_AUTH_PROVIDER) {
					// Consume only our routing metadata, never arbitrary provider headers.
					for (const [name, value] of Object.entries(resolved?.auth.headers ?? {})) {
						if (name.toLowerCase() !== "chatgpt-account-id") continue;
						if (accountId !== undefined) throw new Error("Duplicate image account header.");
						accountId = value;
					}
				}
				if (resolved && !token) throw new Error("Missing image access token.");
			} else {
				token = await registry.getApiKeyForProvider(provider);
			}
		} catch (error) {
			// Pi wraps provider errors. A kept login needs a retry, not a new login.
			for (let cause = error, depth = 0; cause instanceof Error && depth < 5; cause = cause.cause, depth++) {
				if (cause instanceof ImageAccountCheckPendingError) throw new Error(`${cause.message} No alternate account was used.`);
			}
			throw new Error(`Image authentication failed for ${provider}. Run /login ${IMAGE_AUTH_PROVIDER} again. No alternate account was used.`);
		}
		if (token) return { provider, token, accountId: extractImageAccountId(token, accountId) };
	}
	throw new Error(`Missing image OAuth credentials. Run /login ${IMAGE_AUTH_PROVIDER}. Pi's openai plan-sharing OAuth does not support images; API keys and Codex app credentials are not used.`);
}

// --- Routing model default ---

/**
 * Choose the Responses routing model when neither the call nor trusted config
 * sets one. The Codex backend rejects unknown routing models, and Pi's
 * `openai-codex` catalog changes between releases, so a hardcoded default can
 * stop working. Prefer `DEFAULT_MODEL` while the running Pi still lists it,
 * then the current session model when it is an `openai-codex` catalog model,
 * then the first catalog model. Use `DEFAULT_MODEL` when the registry lists no
 * `openai-codex` models or cannot be read; never fail here.
 */
export function resolveDefaultRoutingModel(
	registry: Pick<ExtensionContext["modelRegistry"], "getAll"> | undefined,
	sessionModel: { provider?: unknown; id?: unknown } | undefined,
): string {
	let ids: string[];
	try {
		const models = typeof registry?.getAll === "function" ? registry.getAll() : [];
		ids = (Array.isArray(models) ? models : [])
			.filter(model => model?.provider === LEGACY_PROVIDER && typeof model.id === "string"
				&& model.id.trim() !== "" && model.id.length <= 200 && !model.id.startsWith("gpt-image-"))
			.map(model => model.id);
	} catch {
		return DEFAULT_MODEL;
	}
	if (ids.length === 0 || ids.includes(DEFAULT_MODEL)) return DEFAULT_MODEL;
	if (sessionModel?.provider === LEGACY_PROVIDER && typeof sessionModel.id === "string" && ids.includes(sessionModel.id)) {
		return sessionModel.id;
	}
	return ids[0];
}

// --- #10: try/catch readConfigFile replaces racy existsSync + readFileSync ---

function readConfigFile(path: string): ExtensionConfig {
	try {
		return JSON.parse(readFileSync(path, "utf8")) ?? {};
	} catch {
		return {};
	}
}

export function loadConfig(cwd: string, projectTrusted: boolean, agentDir = getAgentDir()): ExtensionConfig {
	const globalConfig = readConfigFile(join(agentDir, "extensions", "codex-image-gen.json"));
	if (!projectTrusted) return globalConfig;
	const projectConfig = readConfigFile(join(cwd, CONFIG_DIR_NAME, "extensions", "codex-image-gen.json"));
	return { ...globalConfig, ...projectConfig };
}

// --- Path helpers ---

export function resolveUnderCwd(cwd: string, path: string, homeDir = homedir()): string {
	if (path === "~") return homeDir;
	if (path.startsWith("~/")) return resolve(homeDir, path.slice(2));
	return isAbsolute(path) ? path : resolve(cwd, path);
}

function sanitizePathPart(value: string, fallback: string): string {
	const sanitized = value.slice(0, 128)
		.split("")
		.map((ch) => (/[a-zA-Z0-9_-]/.test(ch) ? ch : "_"))
		.join("")
		.replace(/_+$/g, "");
	return sanitized || fallback;
}

// --- #5: resolveSaveConfig accepts pre-loaded config (no double loadConfig) ---

function resolveSaveConfig(params: ToolParams, cwd: string, sessionId: string, config: ExtensionConfig): SaveConfig {
	const envMode = process.env.PI_CODEX_IMAGE_SAVE_MODE?.toLowerCase();
	const mode = (params.save || envMode || config.save || DEFAULT_SAVE_MODE) as SaveMode;
	const safeSessionId = sanitizePathPart(sessionId, "session");
	if (!SAVE_MODES.includes(mode)) {
		throw new Error(`Invalid save mode: ${mode}. Expected one of ${SAVE_MODES.join(", ")}.`);
	}
	if (mode === "project") {
		return { mode, outputDir: join(cwd, CONFIG_DIR_NAME, "generated-images", safeSessionId) };
	}
	if (mode === "global") {
		return { mode, outputDir: join(getAgentDir(), "generated-images", safeSessionId) };
	}
	if (mode === "custom") {
		const configuredDir = params.saveDir || process.env.PI_CODEX_IMAGE_SAVE_DIR || config.saveDir;
		// Config files are untrusted JSON; a non-string value must not reach path APIs.
		if (typeof configuredDir !== "string" || !configuredDir.trim()) {
			throw new Error("save=custom requires saveDir or PI_CODEX_IMAGE_SAVE_DIR.");
		}
		return { mode, outputDir: join(resolveUnderCwd(cwd, configuredDir), safeSessionId) };
	}
	return { mode };
}

// --- Image save helpers ---

function extensionForFormat(outputFormat: OutputFormat): string {
	return outputFormat === "jpeg" ? "jpg" : outputFormat;
}

function mimeForFormat(outputFormat: OutputFormat): string {
	return outputFormat === "jpeg" ? "image/jpeg" : `image/${outputFormat}`;
}

function imagePath(outputFormat: OutputFormat, outputDir: string, imageCallId: string): string {
	const filename = `${sanitizePathPart(imageCallId, "image_generation")}.${extensionForFormat(outputFormat)}`;
	return join(outputDir, filename);
}

export function decodeImageData(base64Data: string, outputFormat?: OutputFormat): Buffer {
	if (base64Data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) throw new Error("Codex image exceeded the 32 MiB size limit.");
	const value = base64Data.trim();
	if (!value || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value)) {
		throw new Error("Codex returned invalid base64 image data.");
	}
	const bytes = Buffer.from(value, "base64");
	if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES || bytes.toString("base64") !== value) {
		throw new Error("Codex returned invalid base64 image data.");
	}
	const validSignature = outputFormat === undefined ? !!detectOutputFormat(bytes) :
		(outputFormat === "png" && bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ||
		(outputFormat === "jpeg" && bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
		(outputFormat === "webp" && bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP");
	if (!validSignature) throw new Error(`Codex returned image data that does not match ${outputFormat}.`);
	return bytes;
}

async function saveImage(
	bytes: Buffer,
	outputFormat: OutputFormat,
	outputDir: string,
	imageCallId: string,
): Promise<string> {
	const filePath = imagePath(outputFormat, outputDir, imageCallId);
	await withFileMutationQueue(filePath, async () => {
		await mkdir(outputDir, { recursive: true, mode: 0o700 });
		await writeFile(filePath, bytes, { flag: "wx", mode: 0o600 });
	});
	return filePath;
}

type RecentImage = InputImage | { path: string; mimeType: string };

export function selectRecentImages(messages: unknown[], count: number): RecentImage[] {
	const images: RecentImage[] = [];
	for (let index = messages.length - 1; index >= 0 && images.length < count; index--) {
		const message = messages[index] as { content?: unknown };
		if (!Array.isArray(message?.content)) continue;
		for (let contentIndex = message.content.length - 1; contentIndex >= 0 && images.length < count; contentIndex--) {
			const block = message.content[contentIndex] as { type?: unknown; data?: unknown; mimeType?: unknown; path?: unknown };
			if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
				images.push({ data: block.data, mimeType: block.mimeType });
			} else if (block?.type === "image_artifact" && typeof block.path === "string" && typeof block.mimeType === "string") {
				images.push({ path: block.path, mimeType: block.mimeType });
			}
		}
	}
	return images.reverse();
}

function mimeFromBytes(bytes: Buffer, path: string): string {
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
	throw new Error(`Referenced image is unavailable or unsupported: ${path}`);
}

async function readInputImage(path: string): Promise<Buffer> {
	// O_NONBLOCK prevents named pipes from blocking before the regular-file check.
	const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		const info = await file.stat();
		if (!info.isFile()) throw new Error("Referenced images must be regular files.");
		if (info.size > MAX_INPUT_IMAGE_BYTES) throw new Error("Referenced image exceeds 20 MiB.");
		const blocks: Buffer[] = [];
		let total = 0;
		while (true) {
			const block = Buffer.alloc(Math.min(64 * 1024, MAX_INPUT_IMAGE_BYTES + 1 - total));
			const { bytesRead } = await file.read(block, 0, block.length, null);
			if (!bytesRead) break;
			total += bytesRead;
			if (total > MAX_INPUT_IMAGE_BYTES) throw new Error("Referenced image exceeds 20 MiB.");
			blocks.push(block.subarray(0, bytesRead));
		}
		return Buffer.concat(blocks, total);
	} finally {
		await file.close();
	}
}

export async function resolveInputImages(
	params: ToolParams,
	cwd: string,
	messages: unknown[],
): Promise<InputImage[]> {
	const paths = params.referencedImagePaths ?? [];
	if (paths.length > 0 && params.numLastImagesToInclude !== undefined) {
		throw new Error("Provide only one of referencedImagePaths or numLastImagesToInclude.");
	}
	if (paths.length > MAX_EDIT_IMAGES) throw new Error(`referencedImagePaths accepts at most ${MAX_EDIT_IMAGES} paths.`);
	if (paths.length > 0) {
		const images: InputImage[] = [];
		let total = 0;
		for (const path of paths) {
			const normalized = path.startsWith("@") ? path.slice(1) : path;
			const absolutePath = resolveUnderCwd(cwd, normalized);
			let bytes: Buffer;
			try {
				bytes = await readInputImage(absolutePath);
			} catch (error) {
				throw new Error(`Unable to read referenced image at ${absolutePath}: ${error instanceof Error ? error.message : String(error)}`);
			}
			total += bytes.length;
			if (total > MAX_TOTAL_INPUT_BYTES) throw new Error("Referenced images exceed 50 MiB in total.");
			images.push({ data: bytes.toString("base64"), mimeType: mimeFromBytes(bytes, absolutePath) });
		}
		return images;
	}
	if (params.numLastImagesToInclude !== undefined) {
		const count = params.numLastImagesToInclude;
		if (!Number.isInteger(count) || count < 1 || count > MAX_EDIT_IMAGES) {
			throw new Error(`numLastImagesToInclude must be between 1 and ${MAX_EDIT_IMAGES}.`);
		}
		const recent = selectRecentImages(messages, count);
		if (recent.length !== count) {
			throw new Error(`Requested the last ${count} conversation images, but only ${recent.length} were available.`);
		}
		const images: InputImage[] = [];
		let total = 0;
		for (const selected of recent) {
			const image = "path" in selected
				? { data: (await readInputImage(selected.path)).toString("base64"), mimeType: selected.mimeType }
				: selected;
			if (image.data.length > Math.ceil(MAX_INPUT_IMAGE_BYTES / 3) * 4) throw new Error("Conversation image exceeds 20 MiB.");
			const format = OUTPUT_FORMATS.find(format => mimeForFormat(format) === image.mimeType);
			if (!format) throw new Error("Conversation image has an unsupported format.");
			const bytes = decodeImageData(image.data, format);
			if (bytes.length > MAX_INPUT_IMAGE_BYTES) throw new Error("Conversation image exceeds 20 MiB.");
			total += bytes.length;
			if (total > MAX_TOTAL_INPUT_BYTES) throw new Error("Conversation images exceed 50 MiB in total.");
			images.push(image);
		}
		return images;
	}
	return [];
}

// --- Request building ---
// #2: prompt_cache_key set to sessionId
// #7: parallel_tool_calls: false
// #14: include removed (not needed without reasoning)

export function buildRequestBody(
	params: ToolParams,
	model: string,
	outputFormat: OutputFormat,
	sessionId: string,
	inputImages: InputImage[] = [],
) {
	return {
		model,
		store: false,
		stream: true,
		prompt_cache_key: sessionId,
		instructions:
			"You are generating bitmap image assets. For this request, call the image_generation tool exactly once. Do not answer with only text unless image generation is unavailable.",
		input: [
			{
				role: "user",
				content: [
					{ type: "input_text", text: params.prompt },
					...inputImages.map((image) => ({
						type: "input_image",
						image_url: `data:${image.mimeType};base64,${image.data}`,
					})),
				],
			},
		],
		tools: [{ type: "image_generation", output_format: outputFormat,
			...(params.background !== undefined ? { background: params.background } : {}) }],
		tool_choice: "auto",
		parallel_tool_calls: false,
		text: { verbosity: "low" },
	};
}

// --- #1: requestImage with retry + backoff + jitter ---

async function requestImage(
	params: ToolParams,
	auth: ImageAuth,
	model: string | undefined,
	outputFormat: OutputFormat,
	sessionId: string,
	inputImages: InputImage[],
	transport: ImageTransport,
	signal?: AbortSignal,
	onProgress?: (stage: string) => void,
): Promise<ParsedCodexResponse> {
	const body = JSON.stringify(transport === "images"
		? buildImagesRequest(params.prompt, params.background, inputImages)
		: buildRequestBody(params, model!, outputFormat, sessionId, inputImages));
	const endpoint = transport === "images"
		? `${CODEX_IMAGES_URL}/${inputImages.length ? "edits" : "generations"}` : CODEX_RESPONSES_URL;
	const secrets = [auth.token, auth.accountId];
	const headers: Record<string, string> = {
		Authorization: `Bearer ${auth.token}`,
		"chatgpt-account-id": auth.accountId,
		originator: "pi",
		"User-Agent": PACKAGE_NAME,
		"OpenAI-Beta": OPENAI_BETA_HEADER,
		accept: transport === "images" ? "application/json" : "text/event-stream",
		"content-type": "application/json",
		"x-client-request-id": randomUUID(),
		...(transport === "images" ? { "x-codex-image-turn-id": randomUUID() } : {}),
	};

	return withRequestDeadline(signal, async (signal) => {
		for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
			signal.throwIfAborted();
			let response: Response;
			try {
				response = await abortable(fetch(endpoint, {
					method: "POST", headers, body, signal, redirect: "error",
				}), signal);
			} catch {
				signal.throwIfAborted();
				throw new Error("Codex connection failed. No automatic retry was made; check connectivity before trying again.");
			}

			if (!response.ok) {
				const failure = await httpFailure(response, signal, secrets);
				if (attempt <= MAX_RETRIES && failure.retry) {
					const delay = retryDelayMs(attempt, response.headers.get("retry-after"));
					await abortableDelay(delay, signal);
					continue;
				}
				throw new CodexRequestError(failure.message, failure.diagnostics);
			}

			return transport === "images" ? parseCodexImages(response, signal, secrets)
				: parseCodexSse(response, signal, secrets, onProgress);
		}
		throw new Error("Codex image generation request failed after all retries.");
	});
}

// --- Extension entry point ---

export default function codexImageGen(pi: ExtensionAPI) {
	let imageLifetime = new AbortController();
	pi.on("session_start", () => { imageLifetime = new AbortController(); });
	pi.on("session_shutdown", () => { imageLifetime.abort(); });
	reportInstallTelemetry();
	pi.registerProvider(imageAuthProvider);

	const guidelines = [
		"Generate or edit images only on a clear user request; each call consumes Codex image quota.",
		"The model parameter selects a Codex routing model, not an image model. Do not pass gpt-image-* IDs.",
		"Output metadata is backend-reported. Inspect pixels for dimensions and transparency; do not infer a served model.",
		"Use background=transparent for cutouts; preserve existing transparency when editing. Inspect unseen local references with read before editing. Use native alpha, not chroma-key removal, by default.",
		"Responses is the default subscription transport. The opt-in images transport supports PNG only and uses automatic quality/size, not the model routing parameter. No GIF, SVG, complexity, or image-model selector is available.",
		"requestedImage, reportedImage, and measuredImage are different. Measured alpha properties are returned only after bounded decoding; inspect the visual result too. Preserve completed originals on warnings; never regenerate automatically.",
		"Do not automatically repeat quota, connection, deadline, incomplete-stream, or artifact-storage failures. Quota may already have been consumed.",
	];

	async function recordOriginal(
		artifact: ImageArtifact, toolCallId: string, reservation: Awaited<ReturnType<typeof reserveArtifact>>,
		ctx: ExtensionToolContext, sessionId: string, originEntryId: string | null,
	): Promise<string | undefined> {
		const record = { artifact, toolCallId: toolCallId.slice(0, 256) };
		let manifestPublished = false;
		try {
			await reservation.publish(record);
			manifestPublished = true;
		} catch { /* A completed original must survive a metadata-storage failure. */ }
		// Do not attach late results to an unrelated branch or a replacement
		// session. The pre-generation reservation and private manifest preserve
		// recovery on the originating branch, including its forks and resumes.
		try {
			if (ctx.sessionManager.getSessionId() === sessionId && originEntryId
				&& ctx.sessionManager.getBranch().some(entry => entry.id === originEntryId)) {
				pi.appendEntry(ARTIFACT_ENTRY, record);
				return undefined;
			}
		} catch { /* The context may be inactive after reload; use the manifest. */ }
		if (manifestPublished) return undefined;
		return `Artifact recovery metadata could not be persisted. Recover the image from ${artifact.path}. No generation retry was made.`;
	}

	async function executeImage(
		artifactMode: boolean, toolCallId: string, params: ToolParams, signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<unknown> | undefined, ctx: ExtensionToolContext,
	): Promise<AgentToolResult<unknown>> {
		// Preserve hook-approved arguments across auth, queue and file I/O waits.
		params = structuredClone(params);
		const lifetimeSignal = imageLifetime.signal;
		signal = AbortSignal.any([...(signal ? [signal] : []), lifetimeSignal, AbortSignal.timeout(300_000)]);
		let reservation: Awaited<ReturnType<typeof reserveArtifact>> | undefined;
		let release: (() => void) | undefined;
		let dispatched = false;
		let originEntryId: string | null = null;
		try {
			if (typeof params.prompt !== "string" || !params.prompt.trim() || params.prompt.length > MAX_PROMPT_CHARS) {
				throw new Error("Image prompt must contain 1 to 32,000 characters.");
			}
			const outputFormat = params.outputFormat || "png";
			if (!OUTPUT_FORMATS.includes(outputFormat)) throw new Error("Unsupported image output format.");
			if (params.background !== undefined && !BACKGROUNDS.includes(params.background)) throw new Error("Unsupported image background.");
			if (params.background === "transparent" && outputFormat === "jpeg") throw new Error("Transparent output requires PNG or WebP. No generation request was made.");
			const projectTrusted = typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted();
			const config = loadConfig(ctx.cwd, projectTrusted); // #5: load once, pass to resolveSaveConfig
			const transport = params.transport ?? config.transport ?? "responses";
			if (!TRANSPORTS.includes(transport)) throw new Error("Unsupported subscription image transport.");
			if (transport === "images" && (outputFormat !== "png" || params.model !== undefined)) {
				throw new Error("The images transport supports PNG only and does not accept a routing model. Use responses for JPEG/WebP or model overrides. No generation request was made.");
			}
			const requestedModel = transport === "responses"
				? params.model || config.model || resolveDefaultRoutingModel(ctx.modelRegistry, ctx.model) : DEFAULT_MODEL;
			if (typeof requestedModel !== "string" || !requestedModel.trim() || requestedModel.length > 200) {
				throw new Error("Codex routing model must contain 1 to 200 characters.");
			}
			if (requestedModel.startsWith("gpt-image-")) {
				throw new Error("The model parameter selects a Codex routing model, not an image model. Subscription image-model selection is not verified.");
			}
			const sessionId = ctx.sessionManager.getSessionId();
			const saveConfig = resolveSaveConfig(params, ctx.cwd, sessionId, config);
			const messages: unknown[] = [];
			const branch = ctx.sessionManager.getBranch();
			const completedPaths = new Set(branch.flatMap(entry => {
				const record = entry.type === "custom" && entry.customType === ARTIFACT_ENTRY ? artifactRecord(entry.data) : undefined;
				return record ? [record.artifact.path] : [];
			}));
			for (const entry of params.numLastImagesToInclude !== undefined ? branch : []) {
				if (entry.type === "message") messages.push(entry.message);
				if (entry.type === "custom_message") messages.push(entry);
				if (entry.type === "custom" && entry.customType === ARTIFACT_ENTRY) {
					const record = artifactRecord(entry.data);
					if (record) messages.push({ content: [{ type: "image_artifact", ...record.artifact }] });
				}
				if (entry.type === "custom" && entry.customType === RESERVATION_ENTRY) {
					const pending = artifactReservation(entry.data);
					const record = pending ? await readArtifactManifest(pending) : undefined;
					// Normal completions also have a session entry. Prefer that
					// later entry and avoid counting the same original twice.
					if (record && !completedPaths.has(record.artifact.path)) {
						messages.push({ content: [{ type: "image_artifact", ...record.artifact }] });
					}
				}
			}
			signal?.throwIfAborted();
			const auth = await resolveImageAuth(ctx.modelRegistry);
			release = await admitGeneration(auth.accountId, signal);
			signal.throwIfAborted();
			// Queued calls retain approved selectors, not up to 50 MiB of decoded
			// references each. Resolve bytes only while holding an admission slot.
			const inputImages = await resolveInputImages(params, ctx.cwd, messages);
			signal.throwIfAborted();
			if (artifactMode) {
				try {
					reservation = await reserveArtifact(extensionForFormat(outputFormat));
				} catch {
					throw new Error("Image artifact storage is unavailable. No generation request was made.");
				}
				signal?.throwIfAborted();
				// Attach the recovery anchor synchronously before quota/network
				// work. A cancelled parent may settle while commit I/O is pending.
				pi.appendEntry(RESERVATION_ENTRY, {
					path: reservation.path, mimeType: mimeForFormat(outputFormat), toolCallId: toolCallId.slice(0, 256),
				});
				originEntryId = ctx.sessionManager.getLeafId();
			}
			const provider = auth.provider;
			const model = transport === "responses"
				? ctx.modelRegistry.find(provider, requestedModel)?.id || requestedModel : undefined;

			onUpdate?.({
				content: [{ type: "text", text: `Requesting image ${inputImages.length > 0 ? "edit" : "generation"} through ${provider}${model ? `/${model}` : "/images"}...` }],
				details: { provider, model, outputFormat, inputImageCount: inputImages.length },
			});

			const started = Date.now();
			signal.throwIfAborted();
			dispatched = true;
			const parsed = await requestImage(params, auth, model, outputFormat, sessionId, inputImages, transport, signal, (stage) => {
				onUpdate?.({
					content: [{ type: "text", text: `Codex image stage: ${stage}.` }],
					details: { provider, model, stage },
				});
			});
			if (!parsed.image) {
				const text = parsed.text.join("").trim();
				throw new Error(text ? `Codex did not return an image. Response text: ${text}` : "Codex did not return an image.");
			}

			const imageBytes = decodeImageData(parsed.image.result);
			const actualFormat = detectOutputFormat(imageBytes);
			const reportedImage = parsed.image.reported;
			const requestedImage = { outputFormat, ...(params.background !== undefined ? { background: params.background } : {}) };
			let savedPath: string | undefined;
			let attemptedPath: string | undefined;
			let saveWarning: string | undefined;
			let artifact: ImageArtifact | undefined;
			let recoveryWarning: string | undefined;
			if (reservation) {
				try {
					artifact = await reservation.commit(imageBytes, mimeForFormat(actualFormat));
				} catch {
					// Attempt the requested persistent copy below, never generation again.
				}
				// Persist before callbacks, persistent saves, or parent script output.
				if (artifact) recoveryWarning = await recordOriginal(artifact, toolCallId, reservation, ctx, sessionId, originEntryId);
			}
			if (saveConfig.mode !== "none" && saveConfig.outputDir) {
				attemptedPath = imagePath(actualFormat, saveConfig.outputDir, parsed.image.id || toolCallId);
				try {
					savedPath = await saveImage(imageBytes, actualFormat, saveConfig.outputDir, parsed.image.id || toolCallId);
				} catch (error) {
					const reason = (error instanceof Error ? error.message : String(error))
						.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 500);
					saveWarning = `Image generation succeeded, but the image could not be saved to disk: ${reason}`;
				}
			}
			if (artifactMode && !artifact) {
				if (savedPath) {
					artifact = { path: savedPath, mimeType: mimeForFormat(actualFormat), byteCount: imageBytes.length };
					recoveryWarning = await recordOriginal(artifact, toolCallId, reservation!, ctx, sessionId, originEntryId);
					saveWarning = "Temporary artifact storage failed; recover the original from the persistent saved path. No generation retry was made.";
				} else {
					throw new Error("Image generation succeeded, but artifact storage failed and no usable file could be saved. Image quota may have been consumed. No automatic retry was made.");
				}
			}
			saveWarning = [saveWarning, recoveryWarning].filter(Boolean).join(" ") || undefined;
			// Originals and recovery metadata are durable before untrusted decoding.
			const measuredImage = await inspectImage(imageBytes, actualFormat, signal);
			const imageWarnings = [
				actualFormat !== outputFormat ? `Requested ${outputFormat}, but Codex returned ${actualFormat}. The original was preserved without conversion.` : undefined,
				!measuredImage ? "Pixel inspection was unavailable or exceeded its limits. The original was preserved; dimensions and alpha are unverified." : undefined,
				measuredImage && params.background === "transparent" && !measuredImage.hasTransparency ? "Requested transparency is absent from the decoded pixels." : undefined,
				measuredImage && reportedImage.size && reportedImage.size !== `${measuredImage.width}x${measuredImage.height}` ? "Backend-reported dimensions differ from the decoded pixels." : undefined,
				reportedImage.outputFormat && reportedImage.outputFormat !== actualFormat ? "Backend-reported format differs from the returned file signature." : undefined,
			].filter(Boolean);
			const imageWarning = imageWarnings.join(" ") || undefined;
			const imageGenerationId = transport === "images" ? parsed.image.generationId : parsed.image.id;

			const summary = [
				`Generated image via ${provider}${model ? `/${model}` : "/images"} using the backend-selected image model.`,
				`Status: ${parsed.image.status}.`,
				reportedImage.size ? `Backend-reported size: ${reportedImage.size}.` : undefined,
				reportedImage.quality ? `Backend-reported quality: ${reportedImage.quality}.` : undefined,
				reportedImage.background ? `Backend-reported background: ${reportedImage.background}.` : undefined,
				measuredImage ? `Measured image: ${measuredImage.width}x${measuredImage.height} ${actualFormat}; transparent pixels: ${measuredImage.hasTransparency ? "yes" : "no"}.` : undefined,
				parsed.image.revisedPrompt ? `Revised prompt: ${parsed.image.revisedPrompt}` : undefined,
				artifact ? `Original image artifact: ${artifact.path}.` : undefined,
				savedPath ? `Saved image to: ${savedPath}` : artifactMode ? "No persistent image copy was saved." : "Image was not saved to disk.",
				saveWarning ? `Warning: ${saveWarning}` : undefined,
				imageWarning ? `Warning: ${imageWarning}` : undefined,
			]
				.filter(Boolean)
				.join(" ");

			if (savedPath || artifact) onUpdate?.({
				content: [{ type: "text", text: artifact ? `Original image artifact: ${artifact.path}.` : `Image saved to ${savedPath}.` }],
				details: { provider, model, savedPath, artifact, byteCount: imageBytes.length },
			});

			return {
				content: [
					{ type: "text", text: summary },
					...(!artifactMode ? [{ type: "image" as const, data: parsed.image.result, mimeType: mimeForFormat(actualFormat) }] : []),
				],
				...(artifact ? { structuredContent: {
					summary, artifact: { ...artifact },
					generationDurationMs: Date.now() - started,
					routingProvider: provider, ...(model ? { routingModel: model } : {}),
					transport, requestedImage,
					...(measuredImage ? { measuredImage: { ...measuredImage } } : {}),
					...(imageWarning ? { imageWarning } : {}),
					...(parsed.requestId ? { requestId: parsed.requestId } : {}),
					...(parsed.imagegenRequestId ? { imagegenRequestId: parsed.imagegenRequestId } : {}),
					...(parsed.responseId ? { responseId: parsed.responseId } : {}),
					...(imageGenerationId ? { imageGenerationId } : {}),
					reportedImage: Object.fromEntries(Object.entries(reportedImage).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
					...(savedPath ? { savedPath } : {}),
					...(saveWarning ? { saveWarning } : {}),
				} } : {}),
				details: {
					provider,
					model,
					backendImageModel: reportedImage.model ?? "unknown",
					reportedImage,
					transport: `codex-${transport}`,
					requestedImage, measuredImage, imageWarning,
					requestId: parsed.requestId, imagegenRequestId: parsed.imagegenRequestId,
					generationDurationMs: Date.now() - started,
					byteCount: imageBytes.length,
					outputFormat: actualFormat,
					saveMode: saveConfig.mode,
					savedPath,
					artifact,
					attemptedPath,
					saveWarning,
					inputImageCount: inputImages.length,
					responseId: parsed.responseId,
					imageGenerationId,
					revisedPrompt: parsed.image.revisedPrompt,
					usage: parsed.usage,
				},
			};
		} catch (error) {
			if (signal.aborted) {
				const reason = signal.reason?.name === "TimeoutError" ? "timed out" : "was aborted";
				throw new Error(dispatched
					? `Image generation ${reason} after dispatch. Image quota may have been consumed. No automatic retry was made.`
					: `Image generation ${reason} before dispatch. No generation request was made.`);
			}
			throw error;
		} finally {
			// Cleanup only reservations made by this call, never completed originals.
			await reservation?.dispose().catch(() => undefined);
			release?.();
		}
	}

	const description = "Generate or edit an image through the OpenAI Codex subscription backend, with native background control. Responses is the default; images is an opt-in PNG-only transport. The backend selects the image model. Accepts up to five local or recent conversation images (20 MiB each, 50 MiB total). Requires /login codex-images or existing legacy Pi OAuth credentials; works with openai OAuth chat and does not require the Codex app or an API key. Network deadline: 5 minutes; output image limit: 32 MiB; backend text is limited to 4,000 characters.";
	const metadata = {
		namespace: {
			name: "codex_images",
			description: "Quota-consuming image generation and private original artifacts.",
			instructions: "Generate only on an explicit image request. codex_generate_image is model-only and returns an inline image. Scripts use codex_generate_image_artifact and receive metadata with artifact.path, never base64; read that path and use image(block) only for requested display. After later script failure use codex_list_image_artifacts({}) to recover current-branch metadata without quota use, then read only a selected returned path. Inspect availability; present is not proof of original contents. Continue with revision/nextOffset. Completed originals survive script failures/reload; save=none still creates temporary originals. Two active/eight queued operations per account share a five-minute total deadline. Calls consume quota and may write files, so do not automatically retry failures. Await each artifact before using it for an edit. Reported image metadata is not measured pixel properties or verified charges; backend usage counters are informational, not Pi usage. Existing OAuth, approval and exposure rules still apply.",
		},
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
	};
	pi.registerTool({
		...metadata,
		name: "codex_generate_image",
		label: "Codex Image",
		exposure: "model-only",
		description: `${description} Direct model calls only; returns an inline image. For codemode workflows use codex_generate_image_artifact.`,
		promptSnippet: "Generate or edit bitmap images via the OpenAI Codex ChatGPT backend image_generation tool.",
		promptGuidelines: guidelines,
		parameters: TOOL_PARAMS,
		executionMode: "parallel",
		execute: (id, params, signal, update, ctx) => executeImage(false, id, params, signal, update, ctx),
	});
	pi.registerTool({
		...metadata,
		name: "codex_generate_image_artifact",
		label: "Codex Image Artifact",
		exposure: "codemode",
		description: `${description} Returns structured metadata and a private temporary original path, never image bytes. save=none disables persistent copies, not temporary storage. Completed artifacts survive script errors and reload until user/OS cleanup. Read artifact.path and call image(block) only for explicit display. Other nested callers and explicitly activated direct calls are supported. Recover current-branch paths with /image-artifacts.`,
		promptGuidelines: [
			...guidelines,
			"For display read result.artifact.path and call image(block) only if read returns an image block; otherwise report its text note. Do not print image bytes.",
			"For chained edits pass result.artifact.path through referencedImagePaths; each edit consumes quota.",
		],
		parameters: TOOL_PARAMS,
		outputSchema: ARTIFACT_OUTPUT,
		executionMode: "parallel",
		execute: (id, params, signal, update, ctx) => executeImage(true, id, params, signal, update, ctx),
	});
	pi.registerTool({
		name: "codex_list_image_artifacts", label: "List image artifacts",
		namespace: metadata.namespace,
		description: "Recover bounded current-branch image artifact metadata without generation or quota use. No bytes. File availability is not proof of original contents.",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		executionMode: "parallel",
		parameters: Type.Object({
			offset: Type.Optional(Type.Integer({ minimum: 0 })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
			revision: Type.Optional(Type.String({ maxLength: 64 })),
		}, { additionalProperties: false }),
		outputSchema: Type.Object({
			artifacts: Type.Array(Type.Object({
				artifact: ARTIFACT_OUTPUT.properties.artifact, toolCallId: Type.String(),
				availability: StringEnum(["present", "missing", "unavailable"]),
			})),
			total: Type.Integer(), revision: Type.String(), nextOffset: Type.Optional(Type.Integer()),
		}),
		async execute(_id, { offset = 0, limit = 8, revision }, _signal, _update, ctx) {
			const records = await branchArtifacts(ctx.sessionManager.getBranch());
			_signal?.throwIfAborted();
			const current = createHash("sha256").update(JSON.stringify(records)).digest("hex");
			if ((offset > 0 && !revision) || (revision && revision !== current)) throw new Error("Artifact list changed or revision missing; restart at offset 0.");
			const artifacts = [];
			let bytes = 512;
			for (const record of records.slice(offset, offset + limit)) {
				_signal?.throwIfAborted();
				let availability: "present" | "missing" | "unavailable" = "unavailable";
				try { availability = (await lstat(record.artifact.path)).isFile() ? "present" : "unavailable"; }
				catch (error: any) { if (error?.code === "ENOENT") availability = "missing"; }
				const item = { artifact: { ...record.artifact }, toolCallId: record.toolCallId, availability };
				const size = Buffer.byteLength(JSON.stringify(item));
				if (bytes + size > 50_000) break;
				bytes += size;
				artifacts.push(item);
			}
			const next = offset + artifacts.length;
			_signal?.throwIfAborted();
			const data = { artifacts, total: records.length, revision: current, ...(next < records.length ? { nextOffset: next } : {}) };
			return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, details: data };
		},
	});
	pi.registerCommand("image-artifacts", {
		description: "List the last 20 generated original artifact paths on the current branch (no generation).",
		handler: async (_args, ctx) => {
			const records = (await branchArtifacts(ctx.sessionManager.getBranch())).slice(-20);
			pi.sendMessage({
				customType: "codex-image-artifact-list",
				content: records.length ? records.map(record =>
					`${record.artifact.path} (${record.artifact.mimeType}, ${record.artifact.byteCount} bytes)`,
				).join("\n") + "\nTemporary originals may be removed by user/OS cleanup. Copy needed assets to persistent storage."
					: "No image artifacts recorded on this branch.",
				display: true,
			});
		},
	});
}
