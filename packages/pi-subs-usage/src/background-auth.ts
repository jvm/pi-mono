import type { Api, Model } from "@earendil-works/pi-ai";
import { VERSION, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { object } from "./parse.js";
import { UsageError } from "./types.js";

export type BackgroundAuthRegistry = Pick<ModelRegistry, "getRegisteredProviderConfig">;

/** Private metadata checks remain mandatory even on an accepted release. */
export function supportsBackgroundAuthVersion(version: string): boolean {
  return /^1\.\d+\.\d+$/.test(version) && version.trim() === version;
}

function command(value: unknown): boolean {
  return typeof value === "string" && value.startsWith("!");
}

function headersUseCommand(headers: unknown): boolean {
  return Object.values(object(headers)).some(command);
}

function modelUsesCommand(config: Record<string, unknown>, id: string): boolean {
  // Pi 1.12 uses the last matching definition and applies overrides last.
  // Precedence has changed within Pi 1.x. Never let a safe-looking layer
  // mask a command in another definition or override of this chat model.
  if (headersUseCommand(object(object(config.modelOverrides)[id]).headers)) return true;
  return Array.isArray(config.models) && config.models.some(value => {
    const model = object(value);
    return model.id === id && (model.type ?? "chat") === "chat" && headersUseCommand(model.headers);
  });
}

function checkConfiguration(runtime: Record<string, unknown>, registry: BackgroundAuthRegistry, target: Model<Api> | string): void {
  const config = object(runtime.config);
  if (typeof config.getProvider !== "function") throw new UsageError("background auth unavailable");
  const provider = typeof target === "string" ? target : target.provider;
  const configured = object(config.getProvider(provider));
  const extension = object(registry.getRegisteredProviderConfig(provider));
  const providerHeaders = { ...object(configured.headers), ...object(extension.headers) };
  // Check provider and model layers separately: Pi resolves provider headers
  // even if a later model header overrides their result.
  if (command(extension.apiKey ?? configured.apiKey)
    || headersUseCommand(providerHeaders)
    || (typeof target !== "string" && (modelUsesCommand(configured, target.id) || modelUsesCommand(extension, target.id)))) {
    throw new UsageError("command auth unsupported");
  }
}

/**
 * Read-only Pi 1.x compatibility boundary. Its public auth facade cannot check
 * for commands in hidden model headers or AuthStorage without resolving them.
 * Inspect the already-loaded config and raw credential store, never guessed
 * config paths. Unknown host shapes fail closed instead of risking execSync.
 * Remove this adapter when Pi exposes a non-command auth-resolution policy.
 */
export async function assertBackgroundAuthSafe(
  registry: BackgroundAuthRegistry,
  target: Model<Api> | string,
  signal?: AbortSignal,
): Promise<{ radiusGateway?: string }> {
  signal?.throwIfAborted();
  const unavailable = () => new UsageError("background auth unavailable");
  const runtime = object(object(registry).runtime);
  const config = object(runtime.config);
  const credentials = object(runtime.credentials);
  const store = object(credentials.store);
  if (!supportsBackgroundAuthVersion(VERSION) || typeof config.getProvider !== "function"
    || typeof registry.getRegisteredProviderConfig !== "function"
    || !(credentials.overrides instanceof Map) || typeof store.read !== "function") {
    throw unavailable();
  }

  const provider = typeof target === "string" ? target : target.provider;
  checkConfiguration(runtime, registry, target);

  let credential: unknown;
  const override = credentials.overrides.get(provider);
  // RuntimeCredentials.read ignores empty overrides and reads the store instead.
  if (override) {
    credential = { type: "api_key", key: override };
  } else if ("readState" in store || "readLatestData" in store) {
    // AuthStorage.read() executes auth.json key commands. Its raw read refreshes
    // the same backing store asynchronously, without resolving configured values.
    if (typeof store.readLatestData !== "function" || !("data" in object(store.readState))) {
      throw unavailable();
    }
    credential = object(await store.readLatestData({ signal }))[provider];
  } else {
    // Other CredentialStore implementations expose raw credentials by contract.
    // Pi's ReadOnlyAuthStorage also returns !commands without executing them.
    credential = await store.read(provider, { signal });
  }
  signal?.throwIfAborted();
  if (object(credential).type === "api_key" && command(object(credential).key)) {
    throw new UsageError("command auth unsupported");
  }
  // A store read can yield while Pi reloads configuration. Do not approve a
  // newly command-backed model based on the earlier configuration snapshot.
  checkConfiguration(runtime, registry, target);
  // Return only issuer metadata from the same raw store, never the grant.
  const raw = object(credential);
  if (provider === "radius" && raw.type === "oauth" && raw.gateway !== undefined) {
    if (typeof raw.gateway !== "string") throw new UsageError("custom endpoint unsupported");
    return { radiusGateway: raw.gateway };
  }
  return {};
}
