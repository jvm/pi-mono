import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";
import { createModels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { createImageOAuth, IMAGE_AUTH_PROVIDER } from "../.test-dist/src/image-oauth.js";
import { parseCodexSse, MAX_RESPONSE_BYTES, REQUEST_TIMEOUT_MS } from "../.test-dist/src/codex-response.js";

import extension, {
  abortableDelay,
  buildRequestBody,
  decodeImageData,
  parseRetryAfter,
  resolveInputImages,
  retryDelayMs,
  selectRecentImages,
} from "../.test-dist/extensions/index.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]);

function jwt() {
  const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account" } })).toString("base64url");
  return `${Buffer.from('{"alg":"none"}').toString("base64url")}.${payload}.signature`;
}

function sseResponse(image = PNG.toString("base64")) {
  const events = [
    { type: "response.created", response: { id: "response-1" } },
    { type: "response.output_item.done", item: { type: "image_generation_call", id: "image-1", status: "completed", result: image } },
    { type: "response.completed", response: { id: "response-1", usage: { total_tokens: 1 } } },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function createTool(registerProvider = () => {}) {
  let tool;
  extension({
    registerProvider,
    registerCommand() {},
    on() {},
    registerTool(value) { if (value.name === "codex_generate_image") tool = value; },
  });
  assert.ok(tool);
  return tool;
}

function context(cwd, messages = []) {
  return {
    cwd,
    isProjectTrusted: () => false,
    modelRegistry: {
      find: () => undefined,
      getApiKeyForProvider: async provider => provider === "openai-codex" ? jwt() : undefined,
    },
    sessionManager: {
      getSessionId: () => "session-1",
      getBranch: () => messages.map((message) => ({ type: "message", message })),
    },
  };
}

function isolateAgentDir(t, cwd) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "isolated-agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
}

test("tool parameters send plain string-enum JSON schemas to the model", () => {
  const schema = JSON.parse(JSON.stringify(createTool().parameters));
  assert.deepEqual(schema.properties.outputFormat, { type: "string", enum: ["png", "jpeg", "webp"] });
  assert.deepEqual(schema.properties.save, { type: "string", enum: ["none", "project", "global", "custom"] });
  assert.deepEqual(schema.properties.background.enum, ["auto", "opaque", "transparent"]);
  assert.deepEqual(Object.keys(schema.properties.transport).sort(), ["description", "enum", "type"]);
  assert.deepEqual(schema.required, ["prompt"]);
});

test("strict image decoding accepts matching formats", () => {
  assert.deepEqual(decodeImageData(PNG.toString("base64"), "png"), PNG);
  assert.deepEqual(decodeImageData(JPEG.toString("base64"), "jpeg"), JPEG);
  assert.deepEqual(decodeImageData(WEBP.toString("base64"), "webp"), WEBP);
});

test("strict image decoding rejects malformed, truncated, empty, and mismatched data without exposing payload", () => {
  for (const value of ["", "!!!!", "aGVsbG8", "AAAA=A=="]) {
    assert.throws(() => decodeImageData(value, "png"), /invalid base64 image data/);
  }
  assert.throws(() => decodeImageData(Buffer.from("not an image").toString("base64"), "png"), /does not match png/);
  try {
    decodeImageData("SECRET!!!!", "png");
  } catch (error) {
    assert.doesNotMatch(error.message, /SECRET/);
  }
});

test("Retry-After supports seconds and HTTP dates with bounded deterministic jitter", () => {
  const now = Date.parse("2026-07-14T00:00:00Z");
  assert.equal(parseRetryAfter("2", now), 2000);
  assert.equal(parseRetryAfter("Tue, 14 Jul 2026 00:00:05 GMT", now), 5000);
  assert.equal(parseRetryAfter("999", now), 30000);
  assert.equal(parseRetryAfter("invalid", now), undefined);
  assert.equal(retryDelayMs(2, null, () => 0, now), 1800);
  assert.equal(retryDelayMs(1, "2", () => 1, now), 2200);
});

test("abortable retry delay stops promptly", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const delayed = abortableDelay(10_000, controller.signal);
  controller.abort();
  await assert.rejects(delayed, /aborted/);
  assert.ok(Date.now() - started < 500);
});

test("local edit images resolve, preserve order, and enter the request", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "imagegen-edit-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "one.png"), PNG);
  await writeFile(join(cwd, "two.jpg"), JPEG);
  const params = { prompt: "edit", referencedImagePaths: ["one.png", "@two.jpg"] };
  const images = await resolveInputImages(params, cwd, []);
  assert.deepEqual(images.map((image) => image.mimeType), ["image/png", "image/jpeg"]);
  const body = buildRequestBody(params, "gpt-5.5", "png", "session", images);
  assert.deepEqual(body.input[0].content.map((part) => part.type), ["input_text", "input_image", "input_image"]);
  assert.match(body.input[0].content[1].image_url, /^data:image\/png;base64,/);
});

test("edit selectors enforce conflicts, limits, missing paths, and recent image availability", async () => {
  await assert.rejects(resolveInputImages({ prompt: "x", referencedImagePaths: ["x"], numLastImagesToInclude: 1 }, "/tmp", []), /only one/);
  await assert.rejects(resolveInputImages({ prompt: "x", referencedImagePaths: Array(6).fill("x") }, "/tmp", []), /at most 5/);
  await assert.rejects(resolveInputImages({ prompt: "x", referencedImagePaths: ["missing.png"] }, "/tmp", []), /Unable to read/);
  await assert.rejects(resolveInputImages({ prompt: "x", numLastImagesToInclude: 2 }, "/tmp", [{ content: [{ type: "image", data: "a", mimeType: "image/png" }] }]), /only 1/);
});

test("recent images are selected newest-first then returned chronologically", () => {
  const messages = [
    { content: [{ type: "image", data: "old", mimeType: "image/png" }] },
    { content: [{ type: "image", data: "new-1", mimeType: "image/png" }, { type: "image", data: "new-2", mimeType: "image/png" }] },
  ];
  assert.deepEqual(selectRecentImages(messages, 2).map((image) => image.data), ["new-1", "new-2"]);
});

test("tool edit request includes local image content", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "imagegen-tool-edit-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "source.png"), PNG);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestBody;
  globalThis.fetch = async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return sseResponse();
  };
  const result = await createTool().execute("call", { prompt: "edit", referencedImagePaths: ["source.png"], save: "none" }, undefined, undefined, context(cwd));
  assert.equal(result.details.inputImageCount, 1);
  assert.equal(requestBody.input[0].content[1].type, "input_image");
});

test("tool defaults to GPT-6 Astra while leaving image model selection to Codex", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "imagegen-model-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  isolateAgentDir(t, cwd);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let body;
  globalThis.fetch = async (_url, init) => {
    body = JSON.parse(init.body);
    return sseResponse();
  };
  const tool = createTool();
  const updates = [];
  const result = await tool.execute("call", { prompt: "test", save: "none" }, undefined,
    (update) => updates.push(update), context(cwd));
  assert.equal(body.model, "gpt-6-astra");
  assert.match(tool.parameters.properties.model.description, /Defaults to gpt-6-astra/);
  assert.equal(result.details.model, "gpt-6-astra");
  assert.ok(updates.every(update => update.details.model === "gpt-6-astra"));
  assert.deepEqual(body.tools, [{ type: "image_generation", output_format: "png" }]);
  assert.equal(result.details.backendImageModel, "unknown");
  assert.doesNotMatch(JSON.stringify([tool.description, tool.promptSnippet, updates, result]), /gpt-image-/);
});

test("unreadable HTTP errors never trigger another generation", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "imagegen-invalid-response-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response("x".repeat(17000), { status: 503, headers: { "retry-after": "0" } }));
  await assert.rejects(createTool().execute("call", { prompt: "test", save: "none" }, undefined, undefined, context(cwd)), /503/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("retry loop honors Retry-After and remains bounded", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "imagegen-retry-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return calls === 1
      ? new Response("overloaded", { status: 503, headers: { "retry-after": "0" } })
      : sseResponse();
  };
  await createTool().execute("call", { prompt: "test", save: "none" }, undefined, undefined, context(cwd));
  assert.equal(calls, 2);
});

test("aborting during retry backoff prevents another request", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "imagegen-retry-abort-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  const controller = new AbortController();
  globalThis.fetch = async () => {
    calls += 1;
    // Abort after the first attempt is answered, not after a fixed delay that
    // can elapse before the request starts; the 10 s backoff spans the gap.
    if (calls === 1) setImmediate(() => controller.abort());
    return new Response("overloaded", { status: 503, headers: { "retry-after": "10" } });
  };
  const execution = createTool().execute("call", { prompt: "test", save: "none" }, controller.signal, undefined, context(cwd));
  await assert.rejects(execution, /aborted/);
  assert.equal(calls, 1);
});

test("successful generation saves validated bytes", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "imagegen-save-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => sseResponse();
  const result = await createTool().execute("call", { prompt: "test", save: "custom", saveDir: "out" }, undefined, undefined, context(cwd));
  assert.equal(result.details.inputImageCount, 0);
  assert.equal(result.details.saveWarning, undefined);
  assert.deepEqual(await readFile(result.details.savedPath), PNG);
});

test("disk save failure still returns the validated inline image and warning", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "imagegen-save-fail-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const blocker = join(cwd, "not-a-directory");
  await writeFile(blocker, "block");
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => sseResponse();
  const result = await createTool().execute("call", { prompt: "test", save: "custom", saveDir: blocker }, undefined, undefined, context(cwd));
  assert.equal(result.details.savedPath, undefined);
  assert.match(result.details.attemptedPath, /not-a-directory/);
  assert.match(result.details.saveWarning, /could not be saved/);
  assert.equal(result.content.find((part) => part.type === "image").data, PNG.toString("base64"));
});

test("malformed backend payload fails before saving or returning image content", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "imagegen-invalid-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => sseResponse("!!!!");
  await assert.rejects(createTool().execute("call", { prompt: "test", save: "custom", saveDir: "out" }, undefined, undefined, context(cwd)), /invalid base64/);
  await assert.rejects(readFile(join(cwd, "out", "session-1", "image-1.png")));
});

async function harness(t, responder, registerProvider) {
  const cwd = await mkdtemp(join(tmpdir(), "imagegen-contract-"));
  isolateAgentDir(t, cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, ...init });
    return responder(url, init);
  };
  const tool = createTool(registerProvider);
  return {
    cwd, calls, tool,
    run: (params = {}, signal, onUpdate, ctx = context(cwd)) =>
      tool.execute("call", { prompt: "test", save: "none", ...params }, signal, onUpdate, ctx),
  };
}

function imageEvent(extra = {}) {
  return { type: "response.output_item.done", item: {
    type: "image_generation_call", id: "image-1", status: "completed", result: PNG.toString("base64"), ...extra,
  } };
}

function streamEvents(events, { crlf = false, fragment = false, close = true, cancel = () => {} } = {}) {
  const newline = crlf ? "\r\n" : "\n";
  const bytes = Buffer.from(events.map(event => `data: ${JSON.stringify(event)}${newline}${newline}`).join(""));
  return new Response(new ReadableStream({
    start(controller) {
      if (fragment) for (let i = 0; i < bytes.length; i++) controller.enqueue(bytes.subarray(i, i + 1));
      else controller.enqueue(bytes);
      if (close) controller.close();
    },
    cancel,
  }));
}

test("tool sends an honest Pi User-Agent, blocks redirects, and retains the subscription route", async (t) => {
  const h = await harness(t, () => sseResponse());
  const result = await h.run();
  assert.equal(h.calls[0].url, "https://chatgpt.com/backend-api/codex/responses");
  assert.equal(h.calls[0].headers["User-Agent"], "pi-codex-image-gen");
  assert.equal(h.calls[0].headers.originator, "pi");
  assert.equal(h.calls[0].headers["chatgpt-account-id"], "account");
  assert.equal(h.calls[0].headers.Authorization, `Bearer ${jwt()}`);
  assert.equal(result.details.provider, "openai-codex");
  assert.equal(result.details.transport, "codex-responses");
  assert.equal(h.calls[0].redirect, "error");
  assert.ok(h.calls[0].signal instanceof AbortSignal);
});

test("owned image OAuth uses the Astra default and preserves config and per-call routing overrides", async (t) => {
  const h = await harness(t, () => sseResponse());
  const ctx = context(h.cwd);
  ctx.modelRegistry.getProviderAuth = async provider => {
    assert.equal(provider, IMAGE_AUTH_PROVIDER);
    return { source: "OAuth", auth: { apiKey: jwt() } };
  };
  const defaultResult = await h.run({}, undefined, undefined, ctx);
  await mkdir(join(h.cwd, ".pi", "extensions"), { recursive: true });
  await writeFile(join(h.cwd, ".pi", "extensions", "codex-image-gen.json"),
    JSON.stringify({ model: "gpt-6.1-sol" }));
  ctx.isProjectTrusted = () => true;
  const configuredResult = await h.run({}, undefined, undefined, ctx);
  const explicitResult = await h.run({ model: "gpt-5.5" }, undefined, undefined, ctx);
  assert.deepEqual(h.calls.map(call => JSON.parse(call.body).model),
    ["gpt-6-astra", "gpt-6.1-sol", "gpt-5.5"]);
  assert.deepEqual([defaultResult, configuredResult, explicitResult].map(result => result.details.model),
    ["gpt-6-astra", "gpt-6.1-sol", "gpt-5.5"]);
  assert.ok([defaultResult, configuredResult, explicitResult].every(result =>
    result.details.provider === IMAGE_AUTH_PROVIDER && result.details.backendImageModel === "unknown"));
});

test("default routing model follows the running Pi openai-codex catalog and keeps overrides", async (t) => {
  const h = await harness(t, () => sseResponse());
  const catalog = ids => ids.map(id => ({ provider: "openai-codex", id }));
  const run = async (models, model, params = {}) => {
    const ctx = context(h.cwd);
    ctx.modelRegistry.getAll = typeof models === "function" ? models : () => models;
    if (model) ctx.model = model;
    const result = await h.run(params, undefined, undefined, ctx);
    return [JSON.parse(h.calls.at(-1).body).model, result.details.model];
  };
  // Astra stays the default while the catalog lists it, whatever the chat model is.
  assert.deepEqual(await run(catalog(["gpt-6.1-sol", "gpt-6-astra"]), { provider: "openai-codex", id: "gpt-6.1-sol" }),
    ["gpt-6-astra", "gpt-6-astra"]);
  // A catalog without Astra prefers the current openai-codex session model.
  assert.deepEqual(await run(catalog(["gpt-7-luna", "gpt-7-sol"]), { provider: "openai-codex", id: "gpt-7-sol" }),
    ["gpt-7-sol", "gpt-7-sol"]);
  // Otherwise the first listed openai-codex model, ignoring other providers and image IDs.
  assert.deepEqual(await run([
    { provider: "openai", id: "gpt-7-sol" }, { provider: "openai-codex", id: "gpt-image-3" }, ...catalog(["gpt-7-luna"]),
  ], { provider: "openai", id: "gpt-7-sol" }), ["gpt-7-luna", "gpt-7-luna"]);
  // An empty or unreadable registry never fails the call.
  assert.deepEqual(await run([]), ["gpt-6-astra", "gpt-6-astra"]);
  assert.deepEqual(await run(() => { throw new Error("registry unavailable"); }), ["gpt-6-astra", "gpt-6-astra"]);
  // Explicit and trusted-config overrides are sent even when the catalog lacks them.
  assert.deepEqual(await run(catalog(["gpt-6-astra"]), undefined, { model: "gpt-6.3-astra" }),
    ["gpt-6.3-astra", "gpt-6.3-astra"]);
  assert.deepEqual(await run(catalog(["gpt-7-luna"]), undefined, { model: "gpt-5.5" }), ["gpt-5.5", "gpt-5.5"]);
  await mkdir(join(h.cwd, ".pi", "extensions"), { recursive: true });
  await writeFile(join(h.cwd, ".pi", "extensions", "codex-image-gen.json"), JSON.stringify({ model: "gpt-6-sol" }));
  const ctx = context(h.cwd);
  ctx.isProjectTrusted = () => true;
  ctx.modelRegistry.getAll = () => catalog(["gpt-7-luna"]);
  await h.run({}, undefined, undefined, ctx);
  assert.equal(JSON.parse(h.calls.at(-1).body).model, "gpt-6-sol");
});

test("save=custom rejects a non-string configured saveDir before generation", async (t) => {
  const h = await harness(t, () => sseResponse());
  const previous = process.env.PI_CODEX_IMAGE_SAVE_DIR;
  delete process.env.PI_CODEX_IMAGE_SAVE_DIR;
  t.after(() => { if (previous !== undefined) process.env.PI_CODEX_IMAGE_SAVE_DIR = previous; });
  await mkdir(join(h.cwd, ".pi", "extensions"), { recursive: true });
  await writeFile(join(h.cwd, ".pi", "extensions", "codex-image-gen.json"), JSON.stringify({ save: "custom", saveDir: 42 }));
  const ctx = context(h.cwd);
  ctx.isProjectTrusted = () => true;
  await assert.rejects(h.run({ save: undefined }, undefined, undefined, ctx), /save=custom requires saveDir/);
  assert.equal(h.calls.length, 0);
});

test("opaque image login persists across restart and routes generation and editing without rediscovery", async t => {
  const credentials = new InMemoryCredentialStore();
  const login = createModels({ credentials });
  const tokenUrl = "https://auth.openai.com/oauth/token";
  const accounts = "https://chatgpt.com/backend-api/wham/accounts/check";
  const usage = "https://chatgpt.com/backend-api/wham/usage";
  const h = await harness(t, url => {
    if (url === tokenUrl) return Response.json({ access_token: "opaque-access", refresh_token: "opaque-refresh", expires_in: 3600 });
    if (url === accounts) return Response.json({ accounts: [{ id: "workspace-a", workspace_backend_origin: "NO_CONSTRAINT" }], default_account_id: "workspace-a" });
    if (url === usage) return Response.json({ account_id: "workspace-a", email: "PRIVATE_EMAIL" });
    return sseResponse();
  }, provider => login.setProvider({ ...provider, auth: { oauth: createImageOAuth({ callbackPort: 0 }) } }));
  let state;
  await login.login(IMAGE_AUTH_PROVIDER, "oauth", {
    signal: new AbortController().signal,
    notify(event) { if (event.type === "auth_url") state = new URL(event.url).searchParams.get("state"); },
    async prompt() { return `http://localhost:1455/auth/callback?state=${state}&code=test`; },
  });
  const saved = await credentials.read(IMAGE_AUTH_PROVIDER);
  assert.equal(saved.accountId, "workspace-a");
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_EMAIL/);
  const restored = new InMemoryCredentialStore();
  await restored.modify(IMAGE_AUTH_PROVIDER, async () => JSON.parse(JSON.stringify(saved)));
  const restarted = createModels({ credentials: restored });
  const tool = createTool(provider => restarted.setProvider(provider));
  const ctx = { ...context(h.cwd), modelRegistry: new ModelRegistry(restarted) };
  await writeFile(join(h.cwd, "ref.png"), PNG);
  for (const params of [{}, { referencedImagePaths: ["ref.png"] }]) {
    const result = await tool.execute("call", { prompt: "test", save: "none", ...params }, undefined, undefined, ctx);
    assert.doesNotMatch(JSON.stringify(result), /opaque-|workspace-a|PRIVATE_EMAIL/);
  }
  const responses = "https://chatgpt.com/backend-api/codex/responses";
  assert.deepEqual(h.calls.map(call => call.url), [tokenUrl, accounts, usage, responses, responses]);
  for (const [i, request] of h.calls.entries()) {
    assert.equal(request.redirect, "error");
    if (i === 0) continue;
    if (i < 3) assert.equal(request.method, "GET");
    const headers = new Headers(request.headers);
    assert.equal(headers.get("authorization"), "Bearer opaque-access");
    assert.equal(headers.get("chatgpt-account-id"), i === 1 ? null : "workspace-a");
  }
});

test("a failed account check after rotation asks for a retry, then generation recovers", async t => {
  let down = true;
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(IMAGE_AUTH_PROVIDER, async () => ({
    type: "oauth", access: "opaque-old", refresh: "refresh-old", expires: 0, accountId: "workspace-a",
  }));
  const models = createModels({ credentials });
  const h = await harness(t, url => {
    if (url.endsWith("/oauth/token")) return Response.json({ access_token: "opaque-access", refresh_token: "opaque-refresh", expires_in: 3600 });
    if (url.endsWith("/accounts/check")) return down ? new Response("PRIVATE", { status: 503 })
      : Response.json({ accounts: [{ id: "workspace-a" }], default_account_id: "workspace-a" });
    if (url.endsWith("/wham/usage")) return Response.json({ account_id: "workspace-a" });
    return sseResponse();
  }, provider => models.setProvider(provider));
  const ctx = { ...context(h.cwd), modelRegistry: new ModelRegistry(models) };
  const run = () => h.tool.execute("call", { prompt: "test", save: "none" }, undefined, undefined, ctx);
  await assert.rejects(run(), error => /login was kept\. Try again shortly/.test(error.message)
    && !/PRIVATE|opaque|workspace-a/.test(error.message));
  assert.ok(!h.calls.some(call => call.url.endsWith("/responses")), "an unconfirmed account sends no image request");
  down = false;
  await run();
  assert.deepEqual(h.calls.map(call => call.url.split("/").at(-1)), ["token", "check", "check", "usage", "responses"]);
});

test("a credential cut by the text bound is redacted for opaque and JWT bearers", async t => {
  const opaque = "nono_Zk3vQ8sLw1Xy7Rb2Tn5Hd9Jc4Mf6Pg0";
  for (const secret of [opaque, jwt()]) for (const kept of [6, 7, 20, secret.length - 1, secret.length]) {
    const prefix = "a ".repeat(2000).slice(0, 4000 - kept - 1) + " ";
    const whole = prefix + secret + " tail";
    // Deliver in one delta and split inside the credential.
    for (const deltas of [[whole], [whole.slice(0, 3995), whole.slice(3995)]]) {
      const events = [...deltas.map(delta => ({ type: "response.output_text.delta", delta })), { type: "response.completed", response: {} }];
      const response = new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
      const parsed = await parseCodexSse(response, new AbortController().signal, [secret, "workspace-a"]);
      assert.ok(!parsed.text[0].includes(secret.slice(0, 6)), `kept ${kept}`);
      assert.ok(parsed.text[0].length <= 4000);
    }
  }
});

test("a revised prompt cut by the text bound hides an opaque credential prefix", async t => {
  const token = "nono_Zk3vQ8sLw1Xy7Rb2Tn5Hd9Jc4Mf6Pg0";
  // The backend repeats only part of the token, then unrelated text past the bound.
  const revised_prompt = `${"a ".repeat(1990)}${token.slice(0, 20)} unrelated tail`;
  const events = [{ type: "response.output_item.done", item: { type: "image_generation_call", id: "i", status: "completed", result: "AA==", revised_prompt } }, { type: "response.completed", response: {} }];
  const response = new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
  const parsed = await parseCodexSse(response, new AbortController().signal, [token]);
  assert.ok(!parsed.image.revisedPrompt.includes(token.slice(0, 6)));
});

test("complete text that ends like a credential prefix is unchanged", async () => {
  const response = new Response(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Done: nono_Zk3" })}\n\ndata: {"type":"response.completed","response":{}}\n\n`);
  assert.deepEqual((await parseCodexSse(response, new AbortController().signal, ["nono_Zk3vQ8"])).text, ["Done: nono_Zk3"]);
});

test("registered image provider refreshes stored OAuth and generates while chat uses openai", async (t) => {
  const token = jwt();
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(IMAGE_AUTH_PROVIDER, async () => ({
    // A pre-metadata JWT still identifies the workspace after it expires.
    type: "oauth", access: jwt().replace(/signature$/, "expired"), refresh: "test-only-refresh", expires: 0,
  }));
  let refreshes = 0;
  const models = createModels({ credentials });
  const h = await harness(t, (url, init) => {
    if (url === "https://auth.openai.com/oauth/token") {
      refreshes++;
      assert.equal(init.body.get("grant_type"), "refresh_token");
      assert.equal(init.body.get("refresh_token"), "test-only-refresh");
      assert.equal(init.redirect, "error");
      return Response.json({ access_token: token, refresh_token: "rotated-test-refresh", expires_in: 3600 });
    }
    return sseResponse();
  }, provider => {
    assert.equal(provider.id, IMAGE_AUTH_PROVIDER);
    assert.deepEqual(provider.getModels(), []);
    models.setProvider(provider);
  });
  const lookups = [];
  const registry = new ModelRegistry({
    getAuth: provider => {
      assert.notEqual(provider, "openai");
      return models.getAuth(provider);
    },
    getModel(provider, id) { lookups.push([provider, id]); return { id }; },
  });
  const ctx = { ...context(h.cwd), model: { provider: "openai" }, modelRegistry: registry };
  const updates = [];
  const result = await h.run({ model: "gpt-5.5" }, undefined, update => updates.push(update), ctx);
  assert.equal(refreshes, 1);
  assert.deepEqual(lookups, [[IMAGE_AUTH_PROVIDER, "gpt-5.5"]]);
  assert.equal(h.calls.length, 2);
  const request = h.calls[1];
  assert.equal(request.url, "https://chatgpt.com/backend-api/codex/responses");
  assert.equal(request.headers.Authorization, `Bearer ${token}`);
  assert.equal(request.headers["chatgpt-account-id"], "account");
  assert.equal(request.headers["User-Agent"], "pi-codex-image-gen");
  assert.equal(request.redirect, "error");
  assert.ok(request.signal instanceof AbortSignal);
  const body = JSON.parse(request.body);
  assert.equal(body.model, "gpt-5.5");
  assert.deepEqual(body.tools, [{ type: "image_generation", output_format: "png" }]);
  assert.equal(result.details.provider, IMAGE_AUTH_PROVIDER);
  assert.equal(result.details.transport, "codex-responses");
  assert.ok(updates.every(update => update.details.provider === IMAGE_AUTH_PROVIDER));
  assert.doesNotMatch(JSON.stringify([updates, result]), /test-only|expired-test/);
  assert.equal((await credentials.read(IMAGE_AUTH_PROVIDER)).refresh, "rotated-test-refresh");
});

test("tool prefers package-owned OAuth when both image logins exist", async (t) => {
  const h = await harness(t, () => sseResponse());
  const ctx = context(h.cwd);
  ctx.modelRegistry.getProviderAuth = async provider => {
    assert.equal(provider, IMAGE_AUTH_PROVIDER);
    return { source: "OAuth", auth: { apiKey: jwt() } };
  };
  ctx.modelRegistry.getApiKeyForProvider = async () => assert.fail("Legacy login must not be resolved");
  const result = await h.run({}, undefined, undefined, ctx);
  assert.equal(result.details.provider, IMAGE_AUTH_PROVIDER);
});

test("tool falls back to legacy auth only when package-owned credentials are absent", async (t) => {
  const h = await harness(t, () => sseResponse());
  const ctx = context(h.cwd);
  const authLookups = [];
  ctx.modelRegistry.getProviderAuth = async provider => {
    authLookups.push(provider);
    return provider === "openai-codex" ? { source: "OAuth", auth: { apiKey: jwt() } } : undefined;
  };
  ctx.modelRegistry.getApiKeyForProvider = async () => assert.fail("Use the OAuth-aware auth contract");
  const result = await h.run({}, undefined, undefined, ctx);
  assert.deepEqual(authLookups, [IMAGE_AUTH_PROVIDER, "openai-codex"]);
  assert.equal(result.details.provider, "openai-codex");
  assert.equal(h.calls[0].url, "https://chatgpt.com/backend-api/codex/responses");
  assert.equal(h.calls[0].headers.Authorization, `Bearer ${jwt()}`);
});

test("configured but unresolved owned credentials still block legacy fallback", async t => {
  const h = await harness(t, () => assert.fail("No generation"));
  const ctx = context(h.cwd);
  const resolvedProviders = [];
  ctx.modelRegistry.getProviderAuthStatus = () => ({ configured: true });
  ctx.modelRegistry.getProviderAuth = async provider => {
    resolvedProviders.push(provider);
    return undefined;
  };
  await assert.rejects(h.run({}, undefined, undefined, ctx), /login codex-images/);
  assert.deepEqual(resolvedProviders, [IMAGE_AUTH_PROVIDER]);
  assert.equal(h.calls.length, 0);
});

test("tool rejects missing subscription auth and API-key-only auth before a request", async (t) => {
  for (const resolved of [undefined, { source: "OPENAI_API_KEY", auth: { apiKey: "test-only-paid-key" } },
    { source: "OAuth", auth: {} }]) {
    await t.test(resolved?.source ?? "missing", async t => {
      const h = await harness(t, () => assert.fail("No image request is allowed"));
      const ctx = context(h.cwd);
      ctx.modelRegistry.getProviderAuth = async provider => {
        assert.notEqual(provider, "openai");
        return resolved;
      };
      ctx.modelRegistry.getApiKeyForProvider = async () => undefined;
      await assert.rejects(h.run({}, undefined, undefined, ctx), error =>
        /login codex-images/.test(error.message) && !error.message.includes("test-only-paid-key"));
      assert.equal(h.calls.length, 0);
    });
  }
});

test("tool edits and saves images through package-owned OAuth", async (t) => {
  const h = await harness(t, () => sseResponse());
  await writeFile(join(h.cwd, "source.png"), PNG);
  const ctx = context(h.cwd);
  ctx.modelRegistry.getProviderAuth = async () => ({
    source: "OAuth", auth: { apiKey: jwt() },
  });
  const result = await h.run({
    referencedImagePaths: ["source.png"], save: "custom", saveDir: "out",
  }, undefined, undefined, ctx);
  assert.equal(h.calls[0].url, "https://chatgpt.com/backend-api/codex/responses");
  assert.equal(JSON.parse(h.calls[0].body).input[0].content[1].image_url, `data:image/png;base64,${PNG.toString("base64")}`);
  assert.equal(result.details.inputImageCount, 1);
  assert.equal(result.details.transport, "codex-responses");
  assert.deepEqual(await readFile(result.details.savedPath), PNG);
});

test("legacy JWT payloads that are not objects fail with a safe login error", async (t) => {
  for (const payload of [null, [], "PRIVATE_PAYLOAD"]) {
    await t.test(JSON.stringify(payload), async t => {
      const h = await harness(t, () => assert.fail("Invalid legacy auth must not be sent"));
      const ctx = context(h.cwd);
      const token = `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
      ctx.modelRegistry.getApiKeyForProvider = async provider => provider === "openai-codex" ? token : undefined;
      await assert.rejects(h.run({}, undefined, undefined, ctx), error =>
        /login codex-images/.test(error.message) && !error.message.includes(token));
      assert.equal(h.calls.length, 0);
    });
  }
});

test("tool sanitizes image OAuth refresh errors and does not fall back to another account", async (t) => {
  const h = await harness(t, () => assert.fail("No image request is allowed"));
  const ctx = context(h.cwd);
  const authLookups = [];
  ctx.modelRegistry.getProviderAuth = async provider => {
    authLookups.push(provider);
    throw new Error("PRIVATE_TOKEN_RESPONSE");
  };
  ctx.modelRegistry.getApiKeyForProvider = async () => assert.fail("Do not switch accounts on refresh failure");
  await assert.rejects(h.run({}, undefined, undefined, ctx), error =>
    /login codex-images/.test(error.message) && !error.message.includes("PRIVATE_TOKEN_RESPONSE"));
  assert.equal(h.calls.length, 0);
  assert.deepEqual(authLookups, [IMAGE_AUTH_PROVIDER]);
});

test("opaque Images requests use only the owned account header and redact both routing values", async t => {
  const h = await harness(t, () => Response.json({ data: [{ b64_json: PNG.toString("base64") }] }, {
    headers: { "x-request-id": "opaque-access", "x-codex-imagegen-request-id": "workspace-a" },
  }));
  const ctx = context(h.cwd);
  ctx.modelRegistry.getProviderAuth = async () => ({ source: "OAuth", auth: {
    apiKey: "opaque-access", headers: { "ChatGPT-Account-Id": "workspace-a", "x-unrelated": "PRIVATE" },
  } });
  await writeFile(join(h.cwd, "ref.png"), PNG);
  for (const params of [{}, { referencedImagePaths: ["ref.png"] }]) {
    const result = await h.run({ transport: "images", ...params }, undefined, undefined, ctx);
    const headers = new Headers(h.calls.at(-1).headers);
    assert.equal(headers.get("authorization"), "Bearer opaque-access");
    assert.equal(headers.get("chatgpt-account-id"), "workspace-a");
    assert.equal(headers.has("x-unrelated"), false);
    assert.doesNotMatch(JSON.stringify(result), /opaque-access|workspace-a|PRIVATE/);
  }
});

test("missing, invalid or conflicting owned account metadata never triggers an alternate login or request", async t => {
  const h = await harness(t, () => assert.fail("unexpected image request"));
  for (const [apiKey, headers] of [
    ["opaque-access", {}], ["opaque-access", { "chatgpt-account-id": "PRIVATE\n" }],
    [jwt(), { "ChatGPT-Account-Id": "PRIVATE" }], ["broken.jwt.value", { "chatgpt-account-id": "PRIVATE" }],
    ["opaque-access", { "chatgpt-account-id": "first", "ChatGPT-Account-Id": "second" }],
  ]) {
    const ctx = context(h.cwd);
    const seen = [];
    ctx.modelRegistry.getProviderAuth = async provider => {
      seen.push(provider);
      return { source: "OAuth", auth: { apiKey, headers } };
    };
    await assert.rejects(h.run({}, undefined, undefined, ctx), error =>
      /login codex-images/.test(error.message) && !/PRIVATE|opaque-access/.test(error.message));
    assert.deepEqual(seen, [IMAGE_AUTH_PROVIDER]);
  }
  assert.equal(h.calls.length, 0);
});

test("image OAuth failure does not retry with legacy auth and redacts tokens", async (t) => {
  const token = jwt();
  const h = await harness(t, () => streamEvents([
    { type: "response.output_text.delta", delta: token },
    { type: "response.completed", response: {} },
  ]));
  const ctx = context(h.cwd);
  const authLookups = [];
  ctx.modelRegistry.getProviderAuth = async provider => {
    authLookups.push(provider);
    return { source: "OAuth", auth: { apiKey: token } };
  };
  ctx.modelRegistry.getApiKeyForProvider = async () => assert.fail("Do not retry via legacy auth");
  await assert.rejects(h.run({}, undefined, undefined, ctx), error =>
    /did not return an image/.test(error.message) && !error.message.includes(token));
  assert.equal(h.calls.length, 1);
  assert.deepEqual(authLookups, [IMAGE_AUTH_PROVIDER]);
});

test("tool handles fragmented CRLF events and reports backend metadata and progress", async (t) => {
  let cancelled = false;
  const h = await harness(t, () => streamEvents([
    { type: "response.image_generation_call.in_progress" },
    { type: "response.image_generation_call.generating" },
    imageEvent({ size: "1254x1254", quality: "low", background: "opaque", output_format: "png" }),
    { type: "response.completed", response: { usage: {
      total_tokens: 10, input_tokens_details: { cached_tokens: 4 }, private_data: "DO_NOT_COPY",
    } } },
  ], { crlf: true, fragment: true, close: false, cancel: () => { cancelled = true; } }));
  const updates = [];
  const result = await h.run({}, undefined, update => updates.push(update));
  assert.deepEqual(result.details.reportedImage, {
    size: "1254x1254", quality: "low", background: "opaque", outputFormat: "png",
  });
  assert.equal(result.details.backendImageModel, "unknown");
  assert.equal(result.details.byteCount, PNG.length);
  assert.match(result.content[0].text, /Backend-reported size: 1254x1254/);
  assert.ok(updates.some(update => update.details?.stage === "generating"));
  assert.deepEqual(result.details.usage, { total_tokens: 10, input_tokens_details: { cached_tokens: 4 } });
  assert.equal(cancelled, true);
});

test("native backgrounds are wired through the direct tool without changing omitted defaults", async t => {
  const h = await harness(t, () => sseResponse());
  for (const background of ["transparent", "opaque", "auto"]) {
    const result = await h.run({ background });
    assert.equal(JSON.parse(h.calls.at(-1).body).tools[0].background, background);
    assert.equal(result.details.requestedImage.background, background);
    assert.deepEqual(result.details.measuredImage, {
      outputFormat: "png", width: 1, height: 1, alphaMin: 255, alphaMax: 255, hasTransparency: false,
    });
    if (background === "transparent") assert.match(result.details.imageWarning, /transparency is absent/);
  }
  await h.run();
  assert.equal("background" in JSON.parse(h.calls.at(-1).body).tools[0], false);
  assert.ok(h.tool.promptGuidelines.some(line => /preserve existing transparency/i.test(line)));
});

test("invalid backgrounds and transparent JPEG reject before authentication or network", async t => {
  const h = await harness(t, () => assert.fail("No network"));
  const ctx = context(h.cwd);
  ctx.modelRegistry.getApiKeyForProvider = () => assert.fail("No auth resolution");
  for (const params of [{ background: "invalid" }, { background: "transparent", outputFormat: "jpeg" }]) {
    await assert.rejects(h.run(params, undefined, undefined, ctx), /background|PNG or WebP/);
  }
  assert.equal(h.calls.length, 0);
});

test("format mismatches preserve originals using actual MIME and persistent filenames", async t => {
  const h = await harness(t, () => sseResponse());
  const result = await h.run({ outputFormat: "webp", save: "custom", saveDir: "out" });
  assert.equal(result.content.find(block => block.type === "image").mimeType, "image/png");
  assert.equal(result.details.outputFormat, "png");
  assert.equal(result.details.requestedImage.outputFormat, "webp");
  assert.match(result.details.imageWarning, /Requested webp.*returned png/);
  assert.ok(result.details.savedPath.endsWith(".png"));
  assert.deepEqual(await readFile(result.details.savedPath), PNG);
  assert.equal(h.calls.length, 1);
});

test("failed pixel inspection preserves a completed image without claiming measured properties", async t => {
  const truncated = PNG.subarray(0, 8);
  const h = await harness(t, () => sseResponse(truncated.toString("base64")));
  const result = await h.run({ save: "custom", saveDir: "out" });
  assert.equal(result.details.measuredImage, undefined);
  assert.match(result.details.imageWarning, /unverified/);
  assert.deepEqual(await readFile(result.details.savedPath), truncated);
  assert.equal(h.calls.length, 1);
});

test("dedicated Images transport follows the subscription generation/edit contract and retains IDs", async t => {
  const h = await harness(t, () => Response.json({
    data: [{ b64_json: PNG.toString("base64"), generation_id: "gen-image" }],
    size: "1254x1254", quality: "low", output_format: "png",
    usage: { total_tokens: 9, input_tokens_details: { image_tokens: 3, text_tokens: 2, private_data: "PRIVATE" } },
  }, { headers: { "x-request-id": "req-safe", "x-codex-imagegen-request-id": "req-image-safe" } }));
  const generated = await h.run({ transport: "images", background: "transparent" });
  assert.equal(h.calls[0].url, "https://chatgpt.com/backend-api/codex/images/generations");
  assert.deepEqual(JSON.parse(h.calls[0].body), {
    prompt: "test", model: "gpt-image-2", quality: "auto", size: "auto", background: "transparent",
  });
  assert.equal(h.calls[0].headers.originator, "pi");
  assert.equal(h.calls[0].headers["User-Agent"], "pi-codex-image-gen");
  assert.equal(h.calls[0].headers.accept, "application/json");
  assert.ok(h.calls[0].headers["x-codex-image-turn-id"]);
  assert.equal(h.calls[0].redirect, "error");
  assert.equal(generated.details.model, undefined);
  assert.equal(generated.details.transport, "codex-images");
  assert.equal(generated.details.backendImageModel, "unknown");
  assert.equal(generated.details.requestId, "req-safe");
  assert.equal(generated.details.imagegenRequestId, "req-image-safe");
  assert.match(generated.details.imageWarning, /dimensions differ/);
  assert.deepEqual(generated.details.usage, { total_tokens: 9, input_tokens_details: { image_tokens: 3, text_tokens: 2 } });
  await writeFile(join(h.cwd, "input.png"), PNG);
  await h.run({ transport: "images", referencedImagePaths: ["input.png"] });
  assert.equal(h.calls[1].url, "https://chatgpt.com/backend-api/codex/images/edits");
  assert.deepEqual(JSON.parse(h.calls[1].body).images, [{ image_url: `data:image/png;base64,${PNG.toString("base64")}` }]);
  assert.equal(JSON.parse(h.calls[1].body).background, "auto");
  await h.run({ transport: "images", referencedImagePaths: ["input.png"], background: "opaque" });
  assert.equal(JSON.parse(h.calls[2].body).background, "opaque");
});

test("the shared harness isolates global agent settings and retains default Responses routing", async t => {
  const h = await harness(t, () => sseResponse());
  assert.equal(process.env.PI_CODING_AGENT_DIR, join(h.cwd, "isolated-agent"));
  await h.run();
  assert.equal(h.calls[0].url, "https://chatgpt.com/backend-api/codex/responses");
});

test("new Images generation defaults to opaque while edits leave background selection automatic", async t => {
  const h = await harness(t, () => Response.json({ data: [{ b64_json: PNG.toString("base64") }] }));
  await h.run({ transport: "images" });
  assert.equal(JSON.parse(h.calls[0].body).background, "opaque");
});

test("Images transport rejects incompatible options before auth and honors only trusted config", async t => {
  const h = await harness(t, (_url) => String(_url).includes("/images/")
    ? Response.json({ data: [{ b64_json: PNG.toString("base64") }] }) : sseResponse());
  const ctx = context(h.cwd);
  const noAuth = { ...ctx, modelRegistry: { getApiKeyForProvider: () => assert.fail("No authentication") } };
  for (const params of [{ transport: "invalid" }, { transport: "images", outputFormat: "webp" },
    { transport: "images", outputFormat: "jpeg" }, { transport: "images", model: "gpt-6-astra" }]) {
    await assert.rejects(h.run(params, undefined, undefined, noAuth), /transport/);
  }
  await mkdir(join(h.cwd, ".pi", "extensions"), { recursive: true });
  await writeFile(join(h.cwd, ".pi", "extensions", "codex-image-gen.json"),
    JSON.stringify({ transport: "images", model: "unused-routing-model" }));
  await h.run({}, undefined, undefined, ctx);
  assert.equal(h.calls.at(-1).url.endsWith("/responses"), true);
  ctx.isProjectTrusted = () => true;
  const result = await h.run({}, undefined, undefined, ctx);
  assert.equal(h.calls.at(-1).url.endsWith("/images/generations"), true);
  assert.equal(result.details.model, undefined);
  await h.run({ transport: "responses" }, undefined, undefined, ctx);
  assert.equal(h.calls.at(-1).url.endsWith("/responses"), true);
});

test("JSON detail gates and SSE failures report safe IDs without transport fallback", async t => {
  const h = await harness(t, () => Response.json({
    detail: "GIF output is not enabled for this request.",
  }, { status: 400, headers: { "x-request-id": "req-gate", "x-codex-imagegen-request-id": jwt() } }));
  await assert.rejects(h.run({ transport: "images" }), error => {
    assert.equal(error.diagnostics.category, "unsupported-feature");
    assert.equal(error.diagnostics.requestId, "req-gate");
    assert.equal(error.diagnostics.imagegenRequestId, undefined);
    assert.match(error.message, /not enabled|not support/);
    assert.doesNotMatch(error.message, new RegExp(jwt().replaceAll(".", "\\.")));
    return true;
  });
  assert.equal(h.calls.length, 1);
  globalThis.fetch = async () => new Response(`data: ${JSON.stringify({
    type: "response.failed", response: { error: { code: "invalid_complexity", message: jwt() } },
  })}\n\n`, { headers: { "x-request-id": "req-stream" } });
  await assert.rejects(h.run(), error => error.diagnostics.category === "unsupported-feature"
    && error.message.includes("req-stream") && !error.message.includes(jwt()));
});

test("malformed, multiple, and failed Images JSON responses never trigger another request", async t => {
  for (const body of ["not-json", { data: [] }, { data: [{ b64_json: PNG.toString("base64") }, { b64_json: PNG.toString("base64") }] },
    { error: { code: "insufficient_quota", message: jwt() } }]) {
    await t.test(typeof body === "string" ? body : JSON.stringify(Object.keys(body)), async t => {
      const h = await harness(t, () => new Response(typeof body === "string" ? body : JSON.stringify(body)));
      await assert.rejects(h.run({ transport: "images" }), error => !error.message.includes(jwt()));
      assert.equal(h.calls.length, 1);
    });
  }
});

test("a local fallback filename is not reported as a backend generation ID", async t => {
  const h = await harness(t, () => Response.json({ data: [{ b64_json: PNG.toString("base64") }] }));
  const result = await h.run({ transport: "images", save: "custom", saveDir: "out" });
  assert.equal(result.details.imageGenerationId, undefined);
  assert.ok(result.details.savedPath.endsWith(".png"));
  assert.deepEqual(await readFile(result.details.savedPath), PNG);
});

test("tool accepts completion-only image output and only records a model when explicitly reported", async (t) => {
  const h = await harness(t, () => streamEvents([
    { type: "response.completed", response: { output: [
      imageEvent({ model: "gpt-image-2.5-flare", background: "transparent" }).item,
    ] } },
  ]));
  const result = await h.run();
  assert.equal(result.details.backendImageModel, "gpt-image-2.5-flare");
  assert.equal(result.details.reportedImage.background, "transparent");
});

test("tool rejects incomplete, failed, malformed, and multiple-image streams without retrying", async (t) => {
  for (const events of [
    [imageEvent()],
    [imageEvent(), { type: "response.incomplete" }],
    [imageEvent({ status: "failed" }), { type: "response.completed" }],
    [imageEvent(), imageEvent({ id: "image-2" }), { type: "response.completed" }],
    [{ type: "error", message: jwt() }],
  ]) {
    await t.test(JSON.stringify(events.map(event => event.type)), async (t) => {
      const h = await harness(t, () => streamEvents(events));
      await assert.rejects(h.run(), error => !error.message.includes(jwt()));
      assert.equal(h.calls.length, 1);
    });
  }
  const h = await harness(t, () => new Response(`data: invalid-${jwt()}\n\n`));
  await assert.rejects(h.run(), error => /invalid stream event/.test(error.message) && !error.message.includes(jwt()));
  assert.equal(h.calls.length, 1);
});

test("tool classifies Cloudflare, auth, quota, and moderation failures without exposing response bodies", async (t) => {
  for (const [status, error, headers, message] of [
    [403, "PRIVATE_HTML", { "cf-mitigated": "challenge" }, /Cloudflare/],
    [401, "PRIVATE_AUTH", {}, /login/],
    [429, { error: { code: "insufficient_quota", message: jwt() } }, {}, /quota/],
    [429, { error: { type: "usage_limit_reached", message: jwt() } }, {}, /quota/],
    [429, { error: { type: "image_generation_user_error", message: jwt() } }, {}, /Review the prompt/],
  ]) {
    await t.test(String(status) + String(message), async (t) => {
      const h = await harness(t, () => new Response(JSON.stringify(error), { status, headers }));
      await assert.rejects(h.run(), failure =>
        message.test(failure.message) && !failure.message.includes(jwt()) && !failure.message.includes("PRIVATE_"));
      assert.equal(h.calls.length, 1);
    });
  }
});

test("tool bounds error bodies and never echoes network exceptions", async (t) => {
  let cancelled = false;
  const h = await harness(t, () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from("PRIVATE_BODY".repeat(2000))); },
    cancel() { cancelled = true; },
  }), { status: 401 }));
  await assert.rejects(h.run(), error => /401/.test(error.message) && !error.message.includes("PRIVATE_BODY"));
  assert.equal(cancelled, true);
  globalThis.fetch = async () => { throw new Error(jwt()); };
  await assert.rejects(h.run(), error => /connection failed/.test(error.message) && !error.message.includes(jwt()));
});

test("tool rejects oversized streams from both declared length and streamed byte count", async (t) => {
  const h = await harness(t, () => new Response("", { headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } }));
  await assert.rejects(h.run(), /size limit/);
  let cancelled = false;
  const block = Buffer.from(":" + "x".repeat(1024 * 1024) + "\n\n");
  globalThis.fetch = async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(block); },
    cancel() { cancelled = true; },
  }));
  await assert.rejects(h.run(), /size limit/);
  assert.equal(cancelled, true);
});

test("tool deadline aborts both a pending connection and a stalled stream", async (t) => {
  for (const stalledStream of [false, true]) {
    await t.test(stalledStream ? "stream" : "connection", async (t) => {
      const h = await harness(t, () => stalledStream
        ? new Response(new ReadableStream({ start() {} }))
        : new Promise(() => {}));
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const rejected = assert.rejects(h.run(), /timed out after 5 minutes/);
      await new Promise(setImmediate);
      t.mock.timers.tick(REQUEST_TIMEOUT_MS);
      await rejected;
      assert.equal(h.calls.length, 1);
      assert.equal(h.calls[0].signal.aborted, true);
    });
  }
});

test("tool cancellation interrupts a stalled stream without another generation", async (t) => {
  let cancelled = false;
  const h = await harness(t, () => new Response(new ReadableStream({
    start() {},
    cancel() { cancelled = true; },
  })));
  const controller = new AbortController();
  const rejected = assert.rejects(h.run({}, controller.signal), /aborted/);
  await new Promise(setImmediate);
  controller.abort();
  await rejected;
  assert.equal(cancelled, true);
  assert.equal(h.calls.length, 1);
});

test("tool withholds stream exceptions and does not retry an interrupted response", async (t) => {
  const h = await harness(t, () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error(jwt())); },
  })));
  await assert.rejects(h.run(), error => /stream was interrupted/.test(error.message) && !error.message.includes(jwt()));
  assert.equal(h.calls.length, 1);
});

test("tool validates save settings, routing model, prompts, and input files before generating", async (t) => {
  const h = await harness(t, () => { throw new Error("Must not call backend"); });
  await assert.rejects(h.run({ save: "custom", saveDir: "" }), /save=custom/);
  await assert.rejects(h.run({ model: "gpt-image-2.5-flare" }), /routing model/);
  await assert.rejects(h.run({ prompt: "x".repeat(32001) }), /32,000/);
  const large = join(h.cwd, "large.png");
  const file = await open(large, "w");
  await file.truncate(20 * 1024 * 1024 + 1);
  await file.close();
  await assert.rejects(h.run({ referencedImagePaths: [large] }), /20 MiB/);
  await assert.rejects(h.run({ referencedImagePaths: [h.cwd] }), /regular files/);
  await assert.rejects(h.run({ numLastImagesToInclude: 1 }, undefined, undefined,
    context(h.cwd, [{ content: [{ type: "image", mimeType: "image/png", data: "!!!!" }] }])), /invalid base64/);
  assert.equal(h.calls.length, 0);
});

test("tool redacts credentials from revised prompts and split response text", async (t) => {
  const h = await harness(t, () => streamEvents([
    imageEvent({ revised_prompt: `Prompt ${jwt()}`, id: jwt() }),
    { type: "response.completed" },
  ]));
  assert.doesNotMatch(JSON.stringify(await h.run()), new RegExp(jwt().replaceAll(".", "\\.")));
  globalThis.fetch = async () => streamEvents([
    { type: "response.output_text.delta", delta: jwt().slice(0, 20) },
    { type: "response.output_text.delta", delta: jwt().slice(20) },
    { type: "response.completed" },
  ]);
  await assert.rejects(h.run(), error => !error.message.includes(jwt()));
  globalThis.fetch = async () => streamEvents([
    { type: "response.output_text.delta", delta: "x".repeat(3980) + " " + jwt() },
    { type: "response.completed" },
  ]);
  await assert.rejects(h.run(), error => !error.message.includes(jwt().slice(0, 15)));
});

test("tool enforces decoded reference and output image limits", async (t) => {
  const h = await harness(t, () => { throw new Error("Must not generate"); });
  // This count shares the same base64 length as the maximum accepted input,
  // so a pre-decode length check alone is not sufficient.
  const input = Buffer.concat([PNG, Buffer.alloc(20 * 1024 * 1024 + 1 - PNG.length)]);
  await assert.rejects(h.run({ numLastImagesToInclude: 1 }, undefined, undefined,
    context(h.cwd, [{ content: [{ type: "image", mimeType: "image/png", data: input.toString("base64") }] }])), /20 MiB/);
  assert.equal(h.calls.length, 0);
  globalThis.fetch = async () => streamEvents([
    imageEvent({ result: "A".repeat(Math.ceil(32 * 1024 * 1024 / 3) * 4 + 4) }),
    { type: "response.completed" },
  ]);
  await assert.rejects(h.run(), /32 MiB/);
});

test("tool preserves an existing image on a repeated backend image ID", async (t) => {
  const h = await harness(t, () => sseResponse());
  const first = await h.run({ save: "custom", saveDir: "out" });
  await writeFile(first.details.savedPath, "USER_IMAGE");
  const second = await h.run({ save: "custom", saveDir: "out" });
  assert.match(second.details.saveWarning, /could not be saved/);
  assert.equal(await readFile(first.details.savedPath, "utf8"), "USER_IMAGE");
  assert.equal(second.content[1].type, "image");
});
