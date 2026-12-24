import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { OAuthAuth, OAuthCredential, Provider, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { abortable } from "./codex-response.js";

export const IMAGE_AUTH_PROVIDER = "codex-images";
// Public OAuth client used by the image-capable ChatGPT/Codex flow.
// This is a client identifier, not a secret. No Codex app or Pi legacy helper is used.
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const CALLBACK_PORT = 1455;
const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}/auth/callback`;
const AUTH_CLAIM = "https://api.openai.com/auth";
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const TOKEN_TIMEOUT_MS = 30_000;
// Matches the validity window in which Pi refreshes a credential.
const PENDING_MIN_VALIDITY_MS = 5 * 60_000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const LOGIN_HINT = `Run /login ${IMAGE_AUTH_PROVIDER} again.`;

class ImageOAuthDeniedError extends Error {
	constructor() { super(`Image OAuth authorization was denied. ${LOGIN_HINT}`); }
}

/** The provider answered and contradicts the expected account. Never retried or stored. */
class AccountMismatchError extends Error {}

class MetadataStatusError extends Error {
	constructor(readonly status: number) { super(); }
}

/** The rotated login is stored, but its account is not yet confirmed. A later call retries the check. */
export class ImageAccountCheckPendingError extends Error {
	constructor() {
		super("The ChatGPT account check for image login did not succeed. Your login was kept. Try again shortly. If this continues, run /login codex-images.");
		this.name = "ImageAccountCheckPendingError";
	}
}

function isOpaque(token: string): boolean {
	// Never reinterpret a malformed JWT as an opaque credential.
	return typeof token === "string" && token.length <= MAX_TOKEN_RESPONSE_BYTES && /^[a-zA-Z0-9_~+/-]+=*$/.test(token);
}

function validatedAccountId(value: unknown): string {
	if (typeof value !== "string" || !value || value.length > 128 || /[^a-zA-Z0-9_-]/.test(value)) throw new Error();
	return value;
}

export function extractImageAccountId(token: string, metadata?: unknown): string {
	try {
		if (isOpaque(token)) {
			if (metadata === token) throw new Error();
			return validatedAccountId(metadata);
		}
		if (typeof token !== "string" || token.length > MAX_TOKEN_RESPONSE_BYTES
			|| /[^a-zA-Z0-9_.-]/.test(token)) throw new Error();
		const parts = token.split(".");
		if (parts.length !== 3 || parts.some(part => !part)) throw new Error();
		const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
		const accountId = payload?.[AUTH_CLAIM]?.chatgpt_account_id;
		if (metadata !== undefined && metadata !== accountId) throw new Error();
		// Routing hint only: OpenAI, not this client, authenticates the JWT.
		return validatedAccountId(accountId);
	} catch {
		throw new Error(`Image OAuth token has no valid ChatGPT account ID. ${LOGIN_HINT}`);
	}
}

export function parseImageOAuthCallback(input: string, state: string): string {
	try {
		if (input.length > 8192) throw new Error();
		const url = new URL(input.trim());
		const expected = new URL(REDIRECT_URI);
		if (url.origin !== expected.origin || url.pathname !== expected.pathname || url.username || url.password || url.hash
			|| url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== state) throw new Error();
		if (url.searchParams.has("error")) throw new ImageOAuthDeniedError();
		const codes = url.searchParams.getAll("code");
		if (codes.length !== 1 || !codes[0] || codes[0].length > 4096) throw new Error();
		return codes[0];
	} catch (error) {
		if (error instanceof ImageOAuthDeniedError) throw error;
		throw new Error("Invalid image OAuth callback. Paste the full redirect URL from this login attempt.");
	}
}

/** Test seam only: the redirect URI always names port 1455, as registered for this client. */
export interface ImageOAuthOptions {
	/** Port the loopback listener binds; 0 picks a free port. Defaults to 1455. */
	callbackPort?: number;
	/** Reports the bound listener port. */
	onCallbackListening?: (port: number) => void;
}

async function startCallback(state: string, options: ImageOAuthOptions): Promise<{ server: Server; code: Promise<string> }> {
	let settle!: (code: string) => void;
	let reject!: (error: Error) => void;
	const code = new Promise<string>((resolve, rejectCode) => { settle = resolve; reject = rejectCode; });
	void code.catch(() => undefined);
	let consumed = false;
	const server = createServer((request, response) => {
		if (request.method !== "GET" || consumed) {
			response.writeHead(400).end("Invalid OAuth callback.");
			return;
		}
		try {
			const value = parseImageOAuthCallback(new URL(request.url ?? "/", REDIRECT_URI).href, state);
			consumed = true;
			response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" })
				.end("Image login completed. You can close this window.");
			settle(value);
		} catch (error) {
			// Do not reflect a code, state, or arbitrary query text into the page.
			response.writeHead(400).end("Invalid OAuth callback. Return to Pi and retry.");
			if (error instanceof ImageOAuthDeniedError) {
				consumed = true;
				reject(error);
			}
		}
	});
	server.headersTimeout = 15_000;
	server.requestTimeout = 15_000;
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(options.callbackPort ?? CALLBACK_PORT, "127.0.0.1", () => {
				server.removeListener("error", reject);
				const address = server.address();
				if (address && typeof address === "object") options.onCallbackListening?.(address.port);
				resolve();
			});
		});
		server.on("error", () => reject(new Error(`Image OAuth callback failed. ${LOGIN_HINT}`)));
		return { server, code };
	} catch {
		server.close();
		throw new Error("Image OAuth callback listener is unavailable.");
	}
}

async function oauthJson(url: string, options: RequestInit, deadline: AbortSignal) {
	const response = await abortable(fetch(url, { ...options, redirect: "error", signal: deadline }), deadline);
	if (response.status !== 200 || Number(response.headers.get("content-length")) > MAX_TOKEN_RESPONSE_BYTES || !response.body) {
		void response.body?.cancel().catch(() => undefined);
		throw new MetadataStatusError(response.status);
	}
	const reader = response.body.getReader();
	const blocks: Uint8Array[] = [];
	let length = 0;
	try {
		while (true) {
			const { done, value } = await abortable(reader.read(), deadline);
			if (done) break;
			length += value.byteLength;
			if (length > MAX_TOKEN_RESPONSE_BYTES) throw new Error();
			blocks.push(value);
		}
	} finally {
		void reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
	return JSON.parse(Buffer.concat(blocks).toString("utf8"));
}

function storedAccountId(credential: OAuthCredential): string {
	// Older stored JWTs may lack metadata. Opaque bearers have no independent claim to fall back to.
	const id = extractImageAccountId(credential.access, credential.accountId);
	if (id === credential.refresh || credential.access === credential.refresh) {
		throw new Error(`Invalid image OAuth credential. ${LOGIN_HINT}`);
	}
	return id;
}

type AccountHints = { account_id?: unknown; chatgpt_account_id?: unknown };

function checkIdentity(source: AccountHints, accountId: string): void {
	for (const value of [source.account_id, source.chatgpt_account_id]) {
		if (value != null && value !== accountId) throw new AccountMismatchError();
	}
}

type InventoryEntry = AccountHints & Record<string, unknown>;

/** Deactivated or inaccessible workspaces cannot own this bearer, so they do not make the choice ambiguous. */
function isUsable(entry: InventoryEntry): boolean {
	return (entry.is_deactivated ?? false) === false && (entry.can_access_with_session ?? true) === true;
}

async function resolveTokenAccount(
	tokens: AccountHints & { access_token: string; refresh_token: string }, deadline: AbortSignal, expected?: string,
): Promise<string> {
	const { access_token: access, refresh_token: refresh } = tokens;
	if (access === refresh) throw new Error();
	if (!isOpaque(access)) {
		const id = extractImageAccountId(access, expected);
		if (id === refresh) throw new Error();
		checkIdentity(tokens, id);
		return id;
	}

	const headers = { accept: "application/json", Authorization: `Bearer ${access}` };
	const inventory = await oauthJson("https://chatgpt.com/backend-api/wham/accounts/check", { method: "GET", headers }, deadline);
	// An unreadable or partial inventory proves nothing about the account.
	if (!Array.isArray(inventory?.accounts) || !inventory.accounts.length
		|| inventory.accounts.some((entry: unknown) => entry === null || typeof entry !== "object")
		|| (inventory.inventory_complete != null && inventory.inventory_complete !== true)) throw new Error();
	const usable = (inventory.accounts as InventoryEntry[]).filter(isUsable);
	// Zero or several candidates are inconclusive, not proof of another account.
	if (usable.length !== 1) throw new Error();
	const [entry] = usable;
	const accountId = extractImageAccountId(access, entry.id);
	if (accountId === refresh || inventory.default_account_id !== accountId || (expected !== undefined && expected !== accountId)) throw new AccountMismatchError();
	checkIdentity(tokens, accountId);
	checkIdentity(inventory, accountId);
	checkIdentity(entry, accountId);
	// NO_CONSTRAINT means retain the original host. Never follow a server-supplied URL.
	const origin = entry.workspace_backend_origin;
	if ((entry.is_fedramp_compliant_workspace ?? false) !== false
		|| (origin != null && !["NO_CONSTRAINT", "https://chatgpt.com", "https://chatgpt.com/"].includes(origin as string))) throw new Error();
	// Scoped usage can echo the header. Check consistency, never use it to select a workspace.
	const usage = await oauthJson("https://chatgpt.com/backend-api/wham/usage", {
		method: "GET", headers: { ...headers, "chatgpt-account-id": accountId },
	}, deadline);
	if (typeof usage?.account_id !== "string" || !usage.account_id) throw new Error();
	checkIdentity(usage, accountId);
	return accountId;
}

/**
 * The token endpoint has already consumed the old refresh token here. Keep the
 * new tokens unless the provider positively reports another account. toAuth
 * refuses a pending credential, and expires: 0 makes Pi call refresh again.
 */
async function resolveRotatedAccount(
	tokens: AccountHints & { access_token: string; refresh_token: string }, expires: number, deadline: AbortSignal, expected: string,
): Promise<OAuthCredential> {
	const credential = { type: "oauth" as const, access: tokens.access_token, refresh: tokens.refresh_token, accountId: expected };
	// A pending credential does not keep these hints, so check them before any lookup can fail.
	checkIdentity(tokens, expected);
	try {
		await resolveTokenAccount(tokens, deadline, expected);
		return { ...credential, expires };
	} catch (error) {
		if (error instanceof AccountMismatchError || !isOpaque(tokens.access_token)
			|| tokens.access_token === tokens.refresh_token || expected === tokens.refresh_token) throw error;
		return { ...credential, expires: 0, pendingExpires: expires };
	}
}

/** Retry only the account check while a pending access token is still valid, without rotating again. */
async function recheckPending(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential | undefined> {
	const expires = credential.pendingExpires;
	if (typeof expires !== "number" || expires <= Date.now() + PENDING_MIN_VALIDITY_MS) return undefined;
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(TOKEN_TIMEOUT_MS)]);
	try {
		const accountId = storedAccountId(credential);
		await resolveTokenAccount({ access_token: credential.access, refresh_token: credential.refresh }, deadline, accountId);
		return { type: "oauth", access: credential.access, refresh: credential.refresh, expires, accountId };
	} catch (error) {
		// A rejected bearer cannot recover by waiting. Rotate it instead.
		if (error instanceof MetadataStatusError && error.status === 401) return undefined;
		if (error instanceof AccountMismatchError) throw new Error(`Image OAuth account changed. ${LOGIN_HINT}`);
		return credential;
	}
}

async function requestTokens(body: URLSearchParams, signal: AbortSignal, previous?: OAuthCredential): Promise<OAuthCredential> {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(TOKEN_TIMEOUT_MS)]);
	try {
		// Only explicit login may select a new account. Check before rotating the refresh token.
		const expected = previous ? storedAccountId(previous) : undefined;
		const data = await oauthJson(TOKEN_URL, {
			method: "POST", body,
			headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
		}, deadline);
		if (typeof data?.access_token !== "string" || !data.access_token
			|| typeof data.refresh_token !== "string" || !data.refresh_token
			|| typeof data.expires_in !== "number" || !Number.isFinite(data.expires_in) || data.expires_in <= 0) throw new Error();
		const expires = Date.now() + data.expires_in * 1000;
		if (!Number.isSafeInteger(expires)) throw new Error();
		if (expected !== undefined) return await resolveRotatedAccount(data, expires, deadline, expected);
		const accountId = await resolveTokenAccount(data, deadline);
		return { type: "oauth", access: data.access_token, refresh: data.refresh_token, expires, accountId };
	} catch {
		// Never expose token responses, refresh tokens, codes, or fetch exceptions.
		if (signal.aborted) throw new Error("Image OAuth was cancelled.");
		throw new Error(`Image OAuth token exchange failed. ${LOGIN_HINT}`);
	}
}

async function login(interaction: ProviderAuthInteraction, options: ImageOAuthOptions = {}): Promise<OAuthCredential> {
	const deadline = AbortSignal.any([interaction.signal, AbortSignal.timeout(LOGIN_TIMEOUT_MS)]);
	const manualAbort = new AbortController();
	let callback: Awaited<ReturnType<typeof startCallback>> | undefined;
	try {
		deadline.throwIfAborted();
		const state = randomBytes(32).toString("base64url");
		const verifier = randomBytes(32).toString("base64url");
		const challenge = createHash("sha256").update(verifier).digest("base64url");
		try {
			callback = await startCallback(state, options);
		} catch {
			interaction.notify({ type: "info", message: "The local callback port is unavailable. Paste the full redirect URL to finish image login." });
		}
		const url = new URL(AUTHORIZE_URL);
		url.search = new URLSearchParams({
			response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT_URI,
			scope: "openid profile email offline_access", state,
			code_challenge: challenge, code_challenge_method: "S256",
			id_token_add_organizations: "true", codex_cli_simplified_flow: "true",
			originator: "pi",
		}).toString();
		interaction.notify({
			type: "auth_url", url: url.href,
			instructions: "Sign in with ChatGPT for image generation. This is separate from Pi's OpenAI chat login."
				+ (callback ? "" : " The local callback port is unavailable. Paste the full redirect URL into Pi to finish login."),
		});
		const manual = interaction.prompt({
			type: "manual_code",
			message: callback ? "Complete image login in your browser, or paste the full redirect URL:"
				: "The local callback port is unavailable. Paste the full redirect URL:",
			placeholder: REDIRECT_URI, signal: AbortSignal.any([deadline, manualAbort.signal]),
		}).then(input => parseImageOAuthCallback(input, state));
		const code = await abortable(callback ? Promise.race([callback.code, manual]) : manual, deadline);
		manualAbort.abort();
		return await requestTokens(new URLSearchParams({
			grant_type: "authorization_code", client_id: CLIENT_ID, redirect_uri: REDIRECT_URI,
			code, code_verifier: verifier,
		}), deadline);
	} catch (error) {
		if (deadline.aborted) throw new Error("Image OAuth login was cancelled or timed out.");
		throw error;
	} finally {
		manualAbort.abort();
		callback?.server.close();
		callback?.server.closeAllConnections();
	}
}

export function createImageOAuth(options: ImageOAuthOptions = {}): OAuthAuth {
	return {
		name: "Codex Images (ChatGPT subscription)",
		isSubscription: true,
		loginLabel: "Sign in with ChatGPT for images",
		login: interaction => login(interaction, options),
		async refresh(credential, signal) {
			if (typeof credential.refresh !== "string" || !credential.refresh || credential.refresh.length > MAX_TOKEN_RESPONSE_BYTES) {
				throw new Error(`Missing image OAuth refresh token. ${LOGIN_HINT}`);
			}
			const rechecked = await recheckPending(credential, signal);
			if (rechecked) return rechecked;
			return requestTokens(new URLSearchParams({
				grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: credential.refresh,
			}), signal, credential);
		},
		async toAuth(credential) {
			const accountId = storedAccountId(credential);
			if (credential.pendingExpires !== undefined) throw new ImageAccountCheckPendingError();
			return { apiKey: credential.access, headers: { "chatgpt-account-id": accountId } };
		},
	};
}

export const imageOAuth: OAuthAuth = createImageOAuth();

// Authentication-only provider: no chat models or model-picker entries.
export const imageAuthProvider: Provider = {
	id: IMAGE_AUTH_PROVIDER,
	name: imageOAuth.name,
	auth: { oauth: imageOAuth },
	getModels: () => [],
	stream() { throw new Error("Codex Images is an authentication-only provider. Use codex_generate_image."); },
	streamSimple() { throw new Error("Codex Images is an authentication-only provider. Use codex_generate_image."); },
};
