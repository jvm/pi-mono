import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import {
  createAgentSession, DefaultResourceLoader, FooterComponent, initTheme, InteractiveMode, ModelRegistry,
  ModelRuntime, SessionManager, SettingsManager, VERSION,
} from "@earendil-works/pi-coding-agent";
import subsUsage from "../index.ts";
import { resolveUsageRequest } from "../src/auth.ts";
import { STATUS_KEY } from "../src/monitor.ts";
import { cases } from "./fixtures.mjs";

async function waitFor(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "background usage cache did not become ready");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

export async function runtimeSmoke() {
  const dir = await mkdtemp(join(tmpdir(), "pi-subs-usage-runtime-"));
  const oldEnv = { ...process.env };
  const oldFetch = globalThis.fetch;
  let session;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_TELEMETRY = "0";
    const mistral = cases.find(c => c.provider === "mistral");
    const radius = cases.find(c => c.provider === "radius");
    process.env.MISTRAL_API_KEY = mistral.token;
    delete process.env.PI_OFFLINE;
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("zai", async () => ({ type: "api_key", key: cases[3].token }));
    await credentials.modify("opencode-go", async () => ({ type: "api_key", key: cases[4].token }));
    await credentials.modify("github-copilot", async () => ({
      type: "oauth", access: cases[2].token, refresh: "unused-github-fixture", expires: Date.now() + 3600000,
    }));
    await credentials.modify("radius", async () => ({
      type: "oauth", access: radius.token, refresh: "unused-radius-fixture", expires: Date.now() + 3600000,
      gateway: "https://radius.pi.dev",
    }));
    await credentials.modify("openai", async () => ({
      type: "oauth", access: "unused-native-fixture", refresh: "unused-fixture",
      expires: Date.now() + 3600000, clientId: "fixture-client", scopes: ["chatgpt.tokens.use.direct"],
    }));
    // Mirror only synthetic fixtures for Pi's public readStoredCredential helper.
    const stored = {};
    for (const provider of ["zai", "opencode-go", "github-copilot", "openai"]) stored[provider] = await credentials.read(provider);
    await writeFile(join(dir, "auth.json"), JSON.stringify(stored), { mode: 0o600 });
    const otherGoId = "fixture-go-other-account";
    const otherGoToken = "unused-other-go-account";
    const commandGoId = "fixture-go-command-auth";
    const commandCount = join(dir, "command-count");
    const commandScript = join(dir, "command-key.cjs");
    await writeFile(commandCount, "");
    await writeFile(commandScript, `require("node:fs").appendFileSync(${JSON.stringify(commandCount)}, "x"); process.stdout.write("unused-command-fixture");`);
    const modelsPath = join(dir, "models.json");
    // Pi hides configured model headers from the model catalog. Sharing quota
    // merely by provider would silently display the wrong account for this model.
    await writeFile(modelsPath, JSON.stringify({ providers: {
      "opencode-go": {
        baseUrl: cases[4].baseUrl, api: "openai-completions",
        models: [
          { id: otherGoId, headers: { Authorization: `Bearer ${otherGoToken}` } },
          { id: commandGoId, headers: { Authorization: `!${JSON.stringify(process.execPath)} ${JSON.stringify(commandScript)}` } },
        ],
      },
    } }), { mode: 0o600 });
    const requests = [];
    const refreshUrl = "https://auth.openai.com/oauth/token";
    const codexUrl = "https://chatgpt.com/backend-api/wham/usage";
    const creditsUrl = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
    globalThis.fetch = async (url, init) => {
      requests.push(url);
      if (url === refreshUrl) {
        // Exercise Pi's actual refresh flow, never the extension's own refresh.
        assert.equal(init.method, "POST");
        const body = new URLSearchParams(init.body);
        assert.equal(body.get("grant_type"), "refresh_token");
        assert.equal(body.get("refresh_token"), "unused-expired-codex-refresh");
        assert.ok(body.get("client_id"));
        return Response.json({
          access_token: cases[0].token, refresh_token: "unused-rotated-codex-refresh", expires_in: 3600,
        });
      }
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      if (url === codexUrl || url === creditsUrl) {
        assert.equal(init.headers.Authorization, `Bearer ${cases[0].token}`);
        assert.equal(init.headers["ChatGPT-Account-Id"], "fixture-account");
        if (url === creditsUrl) return Response.json({ available_count: 2, total_earned_count: 4, credits: [] });
        return Response.json({ ...cases[0].payload, rate_limit_reset_credits: { available_count: 2 } });
      }
      if (url === "https://api.z.ai/api/monitor/usage/quota/limit") {
        assert.equal(init.headers.Authorization, `Bearer ${cases[3].token}`);
        return Response.json(cases[3].payload);
      }
      if (url === "https://api.z.ai/api/biz/customer-package-reset/list?targetType=PERSONAL") {
        assert.equal(init.headers.Authorization, cases[3].token);
        return Response.json({ success: true, code: 200, data: { weekResets: [{ available: true }] } });
      }
      if (url === "https://api.mistral.ai/v1/billing/budget") {
        assert.equal(init.headers.Authorization, `Bearer ${mistral.token}`);
        return Response.json(mistral.payload);
      }
      if (url === "https://radius.pi.dev/v1/organizations/org_fixture/billing/membership") {
        assert.equal(init.headers.Authorization, `Bearer ${radius.token}`);
        return Response.json(radius.payload.membership);
      }
      if (url === "https://radius.pi.dev/v1/context") {
        assert.equal(init.headers.Authorization, `Bearer ${radius.token}`);
        return Response.json(radius.payload.context);
      }
      if (url === "https://opencode.ai/zen/go/v1/usage") {
        if (init.headers.Authorization === `Bearer ${otherGoToken}`) {
          return Response.json({ usage: { rolling: { percent: 75 } } });
        }
        assert.equal(init.headers.Authorization, `Bearer ${cases[4].token}`);
        return Response.json(cases[4].payload);
      }
      if (url === "https://api.github.com/copilot_internal/user") {
        assert.equal(init.headers.Authorization, "token unused-github-fixture");
        return Response.json(cases[2].payload);
      }
      assert.fail(`Unexpected network destination in smoke test: ${new URL(url).origin}`);
    };
    const runtime = await ModelRuntime.create({
      credentials, modelsPath, modelsStorePath: join(dir, "models-store.json"),
    });
    const pick = provider => {
      const model = runtime.getModels(provider)[0];
      assert.ok(model, `No ${provider} model in host catalog`);
      return model;
    };
    const registry = new ModelRegistry(runtime);
    await assert.rejects(resolveUsageRequest("zai", {
      ...pick("zai"), headers: { Authorization: null },
    }, registry), /auth required/);
    await assert.rejects(resolveUsageRequest("openai", pick("openai"), registry), /native quota unavailable/);
    await runtime.setRuntimeApiKey("openai", "unused-api-key-override");
    await assert.rejects(resolveUsageRequest("openai", pick("openai"), registry), /subscription auth required/);
    const settingsManager = SettingsManager.inMemory({});
    const originalFooterRender = FooterComponent.prototype.render;
    const loader = new DefaultResourceLoader({
      cwd: dir, agentDir: dir, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [subsUsage],
    });
    await loader.reload();
    const result = await createAgentSession({
      cwd: dir, agentDir: dir, model: pick("zai"), modelRuntime: runtime, settingsManager,
      resourceLoader: loader, sessionManager: SessionManager.inMemory(dir), noTools: true,
    });
    session = result.session;
    assert.deepEqual(result.extensionsResult.errors, []);
    const errors = [];
    const statuses = new Map([["a-before", "Fast on"], ["z-after", "sleep inhibited"]]);
    // Exercise Pi's overlay lifecycle and real themes without attaching a terminal.
    let panel;
    const host = Object.assign(Object.create(InteractiveMode.prototype), {
      editor: { getText: () => "" }, keybindings: getKeybindings(), extensionOverlays: new Map(),
      ui: {
        terminal: { rows: 48 }, requestRender() {},
        showOverlay(component) {
          panel = component;
          return { hide() { panel = undefined; } };
        },
      },
    });
    await session.bindExtensions({
      mode: "tui", uiContext: {
        custom: host.showExtensionCustom.bind(host),
        setStatus: (key, value) => value === undefined ? statuses.delete(key) : statuses.set(key, value),
        notify: () => {},
      },
      onError: error => errors.push(error),
    });
    // session_start is deliberately non-blocking. Wait for the last model of
    // each configured provider, proving all of its model-specific caches warmed.
    const warm = async () => {
      for (const provider of ["zai", "opencode-go", "github-copilot", "radius", "openai", "mistral"]) {
        const last = registry.getAvailable().filter(m => m.provider === provider).at(-1);
        assert.ok(last, `No configured ${provider} models`);
        await session.setModel(last);
        await waitFor(() => {
          const status = statuses.get(STATUS_KEY);
          return status !== undefined && status !== "[loading]" && status !== "[usage unavailable]";
        });
      }
    };
    await warm();
    assert.ok(statuses.get(STATUS_KEY).includes(mistral.expected));
    await session.setModel(pick("radius"));
    assert.ok(statuses.get(STATUS_KEY).startsWith(`[${radius.expected}`));
    // Five accounts, the Go model's separate account, GLM reset inventory, and
    // the Radius membership read that follows the identity read.
    const baseline = 8;
    assert.equal(requests.length, baseline);
    await session.setModel(pick("zai"));
    assert.match(statuses.get(STATUS_KEY), /^\[5h.*7d: 1\]$/);
    // Use Pi's actual default footer to verify separation from adjacent packages.
    const footer = new FooterComponent(session, {
      getGitBranch: () => null, getExtensionStatuses: () => statuses, getAvailableProviderCount: () => 1,
    });
    const renderFooter = width => footer.render(width).map(stripVTControlCharacters);
    for (const theme of ["dark", "light"]) {
      initTheme(theme, false);
      for (const width of [28, 100, 240]) {
        const lines = renderFooter(width);
        assert.equal(lines.length, 3);
        assert.ok(lines.every(line => line.length <= width));
        assert.doesNotMatch(lines[1], /\[5h/); // Keep the current status-line placement.
        if (width === 240) {
          assert.equal(lines[2], `Fast on ${statuses.get(STATUS_KEY)} sleep inhibited`);
        }
      }
    }
    assert.equal(FooterComponent.prototype.render, originalFooterRender);
    await session.setModel(pick("opencode-go"));
    assert.match(statuses.get(STATUS_KEY), /^\[5h.*\]$/);
    const otherGo = registry.find("opencode-go", otherGoId);
    assert.ok(otherGo);
    assert.equal(otherGo.headers, undefined);
    await session.setModel(otherGo);
    assert.equal(statuses.get(STATUS_KEY), "[5h █████░ 75%]");
    const commandGo = registry.find("opencode-go", commandGoId);
    assert.ok(commandGo);
    assert.equal(commandGo.headers, undefined);
    await session.setModel(commandGo);
    assert.equal(statuses.get(STATUS_KEY), "[command auth unsupported]");
    for (const theme of ["dark", "light"]) {
      initTheme(theme, false);
      for (const width of [28, 100, 240]) {
        const lines = renderFooter(width);
        assert.equal(lines.length, 3);
        assert.ok(lines.every(line => line.length <= width));
        if (width === 240) assert.equal(lines[2], "Fast on [command auth unsupported] sleep inhibited");
      }
    }
    assert.equal(await readFile(commandCount, "utf8"), "");
    await session.setModel(pick("github-copilot"));
    assert.match(statuses.get(STATUS_KEY), /^\[premium.*\]$/);
    assert.equal(requests.length, baseline); // All switches read the initial cache.

    // A custom Pi credential store, with no Codex credential in auth.json.
    await credentials.modify("openai-codex", async () => ({
      type: "oauth", access: "unused-expired-codex-access",
      refresh: "unused-expired-codex-refresh", expires: Date.now() - 1,
    }));
    const nativeBefore = await credentials.read("openai");
    await session.setModel(pick("openai"));
    assert.equal(statuses.get(STATUS_KEY), "[subscription auth required]");
    assert.equal(requests.length, baseline); // New credentials do not make selection poll.
    await session.prompt("/subs-usage refresh");
    assert.match(statuses.get(STATUS_KEY), /^\[5h.*19%.*7d.*20%.*\]$/);
    assert.equal(session.model.provider, "openai");
    assert.deepEqual(await credentials.read("openai"), nativeBefore);
    assert.equal((await registry.getApiKeyAndHeaders(session.model)).apiKey, "unused-api-key-override");
    const rotated = await credentials.read("openai-codex");
    assert.equal(rotated.access, cases[0].token);
    assert.equal(rotated.refresh, "unused-rotated-codex-refresh");
    assert.ok(rotated.expires > Date.now());
    assert.equal(requests.filter(url => url === refreshUrl).length, 1);
    assert.equal(requests.filter(url => url === codexUrl).length, 1);

    // Native API keys and native OAuth both leave inference unchanged.
    await runtime.removeRuntimeApiKey("openai");
    await session.prompt("/subs-usage refresh");
    assert.match(statuses.get(STATUS_KEY), /^\[5h/);
    assert.deepEqual(await credentials.read("openai"), stored.openai);
    assert.equal((await registry.getApiKeyAndHeaders(session.model)).apiKey, stored.openai.access);
    assert.equal(requests.filter(url => url === refreshUrl).length, 1);
    assert.equal(requests.filter(url => url === codexUrl).length, 2);
    assert.equal(requests.filter(url => url === creditsUrl).length, 0);
    assert.match(renderFooter(80)[2], / \| 2\] sleep inhibited$/);

    for (const theme of ["dark", "light"]) {
      initTheme(theme, false);
      const command = session.prompt("/subs-usage");
      const render = width => panel.render(width).map(stripVTControlCharacters).join("\n");
      await waitFor(() => panel && !render(78).includes("Refreshing"));
      assert.match(render(78), /Codex login · may be a different account/);
      assert.match(render(78), /Resets  2 available · 4 earned/);
      assert.doesNotMatch(render(78), /Mistral/);
      const fetched = requests.length;
      panel.handleInput("\t");
      assert.match(render(78), /OpenAI · current[\s\S]*Mistral/);
      assert.match(render(78), /75% used/);
      assert.doesNotMatch(render(78), /fixture-account|unused-/);
      for (const width of [18, 24, 40, 78]) {
        host.ui.terminal.rows = 12;
        const lines = panel.render(width);
        assert.ok(lines.length <= 10);
        assert.ok(lines.every(line => visibleWidth(line) <= width));
      }
      host.ui.terminal.rows = 48;
      panel.handleInput("\x1b");
      await command;
      assert.equal(host.extensionOverlays.size, 0);
      assert.equal(panel, undefined);
      assert.equal(requests.length, fetched);
    }
    assert.equal(requests.filter(url => url === creditsUrl).length, 2);

    await credentials.delete("openai-codex");
    const beforeLogoutRefresh = requests.length;
    await session.prompt("/subs-usage refresh");
    assert.equal(statuses.get(STATUS_KEY), "[native quota unavailable]");
    assert.equal(requests.length, beforeLogoutRefresh + baseline); // Other accounts still refresh.
    assert.equal(requests.filter(url => url === codexUrl).length, 4);
    assert.equal(session.model.provider, "openai");
    await session.setModel(pick("github-copilot"));
    await session.prompt("/subs-usage off");
    assert.equal(statuses.get(STATUS_KEY), undefined);
    assert.equal(renderFooter(240)[2], "Fast on sleep inhibited");
    const count = requests.length;
    await session.prompt("/subs-usage refresh");
    assert.equal(requests.length, count);
    await session.prompt("/subs-usage on");
    await warm();
    assert.equal(requests.length, count + baseline);
    await session.prompt("/subs-usage off");
    assert.deepEqual(errors, []);
    assert.equal(await readFile(commandCount, "utf8"), "", "no startup, manual, or resumed poll may run credential commands");
  } finally {
    await session?.extensionRunner.emit({ type: "session_shutdown" });
    session?.dispose();
    globalThis.fetch = oldFetch;
    process.env = oldEnv;
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runtimeSmoke();
  console.log(`PASS: Pi ${VERSION} background preload, cached provider/model switches, per-model auth isolation, command-auth rejection, Codex OAuth refresh/logout, reset balances, Radius seat identity, usage overlay, footer and commands (synthetic credentials, mocked HTTP).`);
}
