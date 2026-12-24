import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createModels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import test from "node:test";
import extension from "../.test-dist/extensions/index.js";
import { createImageOAuth, extractImageAccountId, IMAGE_AUTH_PROVIDER, imageAuthProvider, imageOAuth, parseImageOAuthCallback } from "../.test-dist/src/image-oauth.js";

const REDIRECT = "http://localhost:1455/auth/callback";
const CODE = "test-only-authorization-code";
const REFRESH = "test-only-refresh-token";

function jwt(accountId = "test-account") {
  const data = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url");
  return `header.${data}.signature`;
}

function callback(authorize, code = CODE) {
  const url = new URL(REDIRECT);
  url.searchParams.set("state", authorize.searchParams.get("state"));
  url.searchParams.set("code", code);
  return url.href;
}

// Bind login listeners to a free port so parallel runs and a real Pi login on
// port 1455 cannot interfere. The redirect URI still names port 1455.
function isolatedOAuth(callbackPort = 0) {
  let port;
  const oauth = createImageOAuth({ callbackPort, onCallbackListening: value => { port = value; } });
  return {
    oauth,
    local(url = REDIRECT) {
      assert.ok(port, "callback listener is bound");
      const local = new URL(url);
      local.hostname = "127.0.0.1";
      local.port = String(port);
      return local;
    },
    get port() { return port; },
  };
}

function mockTokenFetch(t, responder = () => Response.json({ access_token: jwt(), refresh_token: REFRESH, expires_in: 3600 })) {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const requests = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://auth.openai.com/oauth/token");
    requests.push(init);
    return responder(init);
  };
  return { requests, original };
}

function interaction(prompt) {
  const events = [];
  const controller = new AbortController();
  let authorize;
  return {
    controller, events,
    get authorize() { return authorize; },
    value: {
      signal: controller.signal,
      notify(event) {
        events.push(event);
        if (event.type === "auth_url") authorize = new URL(event.url);
      },
      prompt: params => prompt(authorize, params, controller),
    },
  };
}

function pendingPrompt(_authorize, { signal }) {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(new Error("test-only-cancel"));
    else signal.addEventListener("abort", () => reject(new Error("test-only-cancel")), { once: true });
  });
}

test("extension registers an auth-only provider and Pi owns credential persistence and logout", async t => {
  const h = mockTokenFetch(t);
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("openai", async () => ({ type: "oauth", access: "test-only-chat-token", refresh: "chat-refresh", expires: Date.now() + 3600000 }));
  const models = createModels({ credentials });
  const o = isolatedOAuth();
  extension({
    registerProvider(provider) {
      assert.equal(provider.id, IMAGE_AUTH_PROVIDER);
      assert.equal(provider.auth.oauth.isSubscription, true);
      assert.deepEqual(provider.getModels(), []);
      assert.equal(provider.auth.oauth, imageOAuth);
      // Keep the registered provider but log in through a free-port listener.
      models.setProvider({ ...provider, auth: { ...provider.auth, oauth: { ...provider.auth.oauth, login: o.oauth.login } } });
    },
    registerTool() {},
    registerCommand() {},
    on() {},
  });
  const ui = interaction(async authorize => callback(authorize));
  await models.login(IMAGE_AUTH_PROVIDER, "oauth", ui.value);
  const saved = await credentials.read(IMAGE_AUTH_PROVIDER);
  assert.equal(saved.access, jwt());
  assert.equal(saved.refresh, REFRESH);
  assert.equal(saved.accountId, "test-account");
  assert.equal((await models.getAuth(IMAGE_AUTH_PROVIDER)).source, "OAuth");
  assert.equal((await models.getAuth(IMAGE_AUTH_PROVIDER)).auth.apiKey, jwt());
  assert.equal(h.requests.length, 1);
  const request = h.requests[0];
  assert.equal(request.redirect, "error");
  assert.equal(request.body.get("grant_type"), "authorization_code");
  assert.equal(request.body.get("code"), CODE);
  assert.equal(request.body.get("redirect_uri"), REDIRECT);
  assert.equal(request.body.get("client_id"), ui.authorize.searchParams.get("client_id"));
  assert.equal(createHash("sha256").update(request.body.get("code_verifier")).digest("base64url"),
    ui.authorize.searchParams.get("code_challenge"));
  assert.equal(ui.authorize.searchParams.get("code_challenge_method"), "S256");
  assert.ok(ui.authorize.searchParams.get("state").length >= 43);
  await models.logout(IMAGE_AUTH_PROVIDER);
  assert.equal(await credentials.read(IMAGE_AUTH_PROVIDER), undefined);
  assert.equal((await credentials.read("openai")).access, "test-only-chat-token");
});

test("loopback callback rejects wrong state, accepts a valid callback, and closes the port", async t => {
  const h = mockTokenFetch(t);
  const o = isolatedOAuth();
  const ui = interaction(async (authorize, params) => {
    const invalid = o.local(callback(authorize));
    invalid.searchParams.set("state", "wrong-state");
    const rejected = await h.original(invalid);
    assert.equal(rejected.status, 400);
    const text = await rejected.text();
    assert.ok(!text.includes(CODE) && !text.includes("wrong-state"));
    const valid = o.local(callback(authorize));
    const accepted = await h.original(valid);
    assert.equal(accepted.status, 200);
    await accepted.text();
    return pendingPrompt(authorize, params);
  });
  const saved = await o.oauth.login(ui.value);
  assert.equal(saved.access, jwt());
  assert.equal(h.requests.length, 1);
  await assert.rejects(h.original(o.local()));
});

test("occupied callback port falls back to a state-checked full redirect URL", async t => {
  const server = createServer((_request, response) => response.end("test-only-listener"));
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const o = isolatedOAuth(server.address().port);
  mockTokenFetch(t);
  const ui = interaction(async (authorize, params) => {
    assert.match(params.message, /local callback port is unavailable/);
    assert.match(params.message, /full redirect URL/);
    return callback(authorize);
  });
  await o.oauth.login(ui.value);
  assert.equal(o.port, undefined);
  assert.ok(ui.events.some(event => event.type === "info" && /port/.test(event.message)));
  const auth = ui.events.find(event => event.type === "auth_url");
  assert.match(auth.instructions, /local callback port is unavailable/);
  assert.match(auth.instructions, /full redirect URL/);
});

test("callback validation rejects stale, duplicate, denied, oversized, and untrusted inputs", () => {
  const valid = `${REDIRECT}?state=expected&code=${CODE}`;
  assert.equal(parseImageOAuthCallback(valid, "expected"), CODE);
  for (const url of [
    CODE, valid.replace("localhost", "evil.example"), valid.replace("/auth/callback", "/other"),
    valid.replace("state=expected", "state=stale"), `${valid}&state=expected`, `${valid}&code=another`,
    `${valid}&error=access_denied`, `${REDIRECT}?state=expected`, `${valid}${"x".repeat(8192)}`,
    valid.replace("localhost", "userinfo@localhost"), `${valid}#fragment`,
  ]) assert.throws(() => parseImageOAuthCallback(url, "expected"), error =>
    /Invalid image OAuth callback|authorization was denied/.test(error.message) && !error.message.includes(CODE));
});

test("denied loopback authorization ends login without exposing backend error details", async t => {
  const h = mockTokenFetch(t);
  const o = isolatedOAuth();
  const ui = interaction(async (authorize, params) => {
    const url = o.local(callback(authorize));
    url.searchParams.delete("code");
    url.searchParams.set("error", "test-only-private-error");
    url.searchParams.set("error_description", REFRESH);
    const response = await h.original(url);
    assert.equal(response.status, 400);
    const text = await response.text();
    assert.ok(!text.includes(REFRESH));
    return pendingPrompt(authorize, params);
  });
  await assert.rejects(o.oauth.login(ui.value), error =>
    /authorization was denied/.test(error.message) && !error.message.includes(REFRESH));
  assert.equal(h.requests.length, 0);
});

test("manual callback errors never reach token exchange", async t => {
  const h = mockTokenFetch(t);
  const o = isolatedOAuth();
  const ui = interaction(async () => `${REDIRECT}?state=stale&code=${CODE}`);
  await assert.rejects(o.oauth.login(ui.value), /Invalid image OAuth callback/);
  assert.equal(h.requests.length, 0);
});

test("login cancellation stops promptly and closes its callback listener", async t => {
  const h = mockTokenFetch(t);
  const o = isolatedOAuth();
  const ui = interaction(async (authorize, params, controller) => {
    controller.abort();
    return pendingPrompt(authorize, params);
  });
  await assert.rejects(o.oauth.login(ui.value), /cancelled/);
  assert.equal(h.requests.length, 0);
  await assert.rejects(h.original(o.local()));
});

test("Pi serializes refresh and persists the rotated image credential once", async t => {
  const h = mockTokenFetch(t);
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(IMAGE_AUTH_PROVIDER, async () => ({ type: "oauth", access: jwt(), refresh: "old-test-refresh", expires: 0 }));
  const models = createModels({ credentials });
  models.setProvider(imageAuthProvider);
  const results = await Promise.all([models.getAuth(IMAGE_AUTH_PROVIDER), models.getAuth(IMAGE_AUTH_PROVIDER)]);
  assert.ok(results.every(result => result.auth.apiKey === jwt()));
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].body.get("grant_type"), "refresh_token");
  assert.equal(h.requests[0].body.get("refresh_token"), "old-test-refresh");
  assert.equal((await credentials.read(IMAGE_AUTH_PROVIDER)).refresh, REFRESH);
});

function mockDiscovery(t, fixtures) {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url, ...init });
    const { access = "opaque-new", accounts, usage } = fixtures;
    if (url === "https://auth.openai.com/oauth/token") {
      return Response.json({ access_token: access, refresh_token: REFRESH, expires_in: 3600, ...fixtures.metadata });
    }
    const reply = url.endsWith("/accounts/check") ? accounts : usage;
    return typeof reply === "function" ? reply(init) : Response.json(reply);
  };
  return requests;
}

const inventory = { accounts: [{ id: "test-account" }], default_account_id: "test-account" };
const scopedUsage = { account_id: "test-account" };
const expired = { type: "oauth", access: "opaque-old", refresh: "old-refresh", expires: 0, accountId: "test-account" };

test("refresh checks the new bearer against the same account and persists rotation once", async t => {
  const requests = mockDiscovery(t, { accounts: inventory, usage: scopedUsage });
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(IMAGE_AUTH_PROVIDER, async () => expired);
  const models = createModels({ credentials });
  models.setProvider(imageAuthProvider);
  const [result] = await Promise.all([models.getAuth(IMAGE_AUTH_PROVIDER), models.getAuth(IMAGE_AUTH_PROVIDER)]);
  assert.equal(result.auth.apiKey, "opaque-new");
  assert.equal(result.auth.headers["chatgpt-account-id"], "test-account");
  assert.equal(requests.length, 3);
  assert.equal(requests[0].body.get("refresh_token"), expired.refresh);
  assert.ok(requests.slice(1).every(req => req.headers.Authorization === "Bearer opaque-new"));
  const saved = await credentials.read(IMAGE_AUTH_PROVIDER);
  assert.equal(saved.refresh, REFRESH);
  assert.equal(saved.accountId, expired.accountId);
});

test("refresh cannot switch workspaces; a deliberate new login can", async t => {
  const accounts = { accounts: [{ id: "other-workspace" }], default_account_id: "other-workspace" };
  const requests = mockDiscovery(t, { accounts, usage: { account_id: "other-workspace" } });
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(IMAGE_AUTH_PROVIDER, async () => expired);
  const models = createModels({ credentials });
  models.setProvider({ ...imageAuthProvider, auth: { oauth: isolatedOAuth().oauth } });
  await assert.rejects(models.getAuth(IMAGE_AUTH_PROVIDER), /login codex-images/);
  assert.equal(requests.length, 2, "must stop before sending a different workspace header");
  assert.deepEqual(await credentials.read(IMAGE_AUTH_PROVIDER), expired);
  await models.login(IMAGE_AUTH_PROVIDER, "oauth", interaction(async url => callback(url)).value);
  assert.equal((await credentials.read(IMAGE_AUTH_PROVIDER)).accountId, "other-workspace");
});

test("JWT refresh checks prior claims even for credentials without stored account metadata", async t => {
  const requests = mockDiscovery(t, { access: jwt("other-workspace") });
  const old = { ...expired, access: jwt(), accountId: undefined };
  await assert.rejects(imageOAuth.refresh(old, new AbortController().signal), /login codex-images/);
  assert.equal(requests.length, 1);
});

test("an unidentifiable opaque login cannot rotate into a different JWT account", async t => {
  const requests = mockDiscovery(t, { access: jwt("other-workspace") });
  const credentials = new InMemoryCredentialStore();
  const incomplete = { ...expired, accountId: undefined };
  await credentials.modify(IMAGE_AUTH_PROVIDER, async () => incomplete);
  const models = createModels({ credentials });
  models.setProvider(imageAuthProvider);
  await assert.rejects(models.getAuth(IMAGE_AUTH_PROVIDER), /login codex-images/);
  assert.equal(requests.length, 0);
  assert.deepEqual(await credentials.read(IMAGE_AUTH_PROVIDER), incomplete);
});

test("stored refresh material cannot become a routing header", async () => {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(IMAGE_AUTH_PROVIDER, async () => ({ ...expired, expires: Date.now() + 3600000, accountId: expired.refresh }));
  const models = createModels({ credentials });
  models.setProvider(imageAuthProvider);
  await assert.rejects(models.getAuth(IMAGE_AUTH_PROVIDER), /login codex-images/);
});

test("conflicting token response metadata is never used to select or change an account", async t => {
  const fixtures = { accounts: inventory, usage: scopedUsage, metadata: { chatgpt_account_id: "other-workspace" } };
  const requests = mockDiscovery(t, fixtures);
  for (const access of [jwt(), "opaque-new"]) {
    fixtures.access = access;
    await assert.rejects(isolatedOAuth().oauth.login(interaction(async url => callback(url)).value), /login codex-images/);
  }
  assert.ok(requests.every(req => !req.url.endsWith("/usage")));
});

test("opaque login rejects ambiguous or unsafe discovery before sending an account header", async t => {
  const entry = extra => ({ ...inventory, accounts: [{ id: "test-account", ...extra }] });
  const fixtures = { usage: scopedUsage };
  const requests = mockDiscovery(t, fixtures);
  for (const accounts of [
    {}, { accounts: [] }, { accounts: inventory.accounts }, { ...inventory, inventory_complete: false },
    { ...inventory, accounts: [...inventory.accounts, { id: "other" }] }, { ...inventory, default_account_id: "other" },
    entry({ is_deactivated: true }), entry({ can_access_with_session: false }), entry({ is_fedramp_compliant_workspace: true }),
    entry({ workspace_backend_origin: "https://private.example" }), entry({ chatgpt_account_id: "other" }),
    { ...inventory, account_id: "other" },
    ...["", "PRIVATE\r\n", "x".repeat(129), REFRESH, "opaque-new"].map(id => ({ accounts: [{ id }], default_account_id: id })),
  ]) {
    fixtures.accounts = accounts;
    requests.length = 0;
    await assert.rejects(isolatedOAuth().oauth.login(interaction(async url => callback(url)).value), /login codex-images/);
    assert.equal(requests.length, 2);
  }
});

function pi(credentials, provider = imageAuthProvider) {
  const models = createModels({ credentials });
  models.setProvider(provider);
  return models;
}

async function store(credential = expired) {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(IMAGE_AUTH_PROVIDER, async () => credential);
  return credentials;
}

test("refresh rejects a positively different account without exposing it", async t => {
  const fixtures = { accounts: inventory };
  const requests = mockDiscovery(t, fixtures);
  for (const [accounts, usage] of [
    [inventory, { account_id: "PRIVATE_OTHER" }],
    [inventory, { ...scopedUsage, chatgpt_account_id: "PRIVATE_OTHER" }],
    [inventory, { account_id: "user-1", user_id: "user-1" }],
  ]) {
    Object.assign(fixtures, { accounts, usage });
    requests.length = 0;
    const credentials = await store();
    await assert.rejects(pi(credentials).getAuth(IMAGE_AUTH_PROVIDER), error =>
      /login codex-images/.test(error.message) && !/PRIVATE|opaque|test-account|test-only/.test(error.message));
    assert.deepEqual(await credentials.read(IMAGE_AUTH_PROVIDER), expired);
    assert.equal(requests.length, 3);
  }
});

test("deactivated and inaccessible workspaces do not make a single usable account ambiguous", async t => {
  const fixtures = { usage: scopedUsage };
  mockDiscovery(t, fixtures);
  for (const extra of [{ id: "other", is_deactivated: true }, { id: "other", can_access_with_session: false }]) {
    for (const accounts of [[extra, ...inventory.accounts], [...inventory.accounts, extra]]) {
      fixtures.accounts = { ...inventory, accounts };
      const login = await isolatedOAuth().oauth.login(interaction(async url => callback(url)).value);
      assert.equal(login.accountId, "test-account");
      assert.equal((await imageOAuth.refresh(expired, new AbortController().signal)).refresh, REFRESH);
    }
  }
});

const outages = {
  "HTTP 401": () => new Response("PRIVATE_BODY", { status: 401 }),
  "HTTP 429": () => new Response("PRIVATE_BODY", { status: 429 }),
  "HTTP 503": () => new Response("PRIVATE_BODY", { status: 503 }),
  "malformed body": () => new Response("PRIVATE_MALFORMED"),
  "null body": () => Response.json(null),
  "empty object": () => Response.json({}),
  "oversized body": () => Response.json({ ...inventory, ...scopedUsage, extra: "x".repeat(65537) }),
  "connection drop": () => { throw new Error(`PRIVATE_FETCH ${REFRESH}`); },
};
for (const step of ["accounts", "usage"]) for (const [name, outage] of Object.entries(outages)) {
  test(`refresh keeps rotated tokens when ${step} fails with ${name}, and the next call recovers`, async t => {
    const fixtures = { accounts: inventory, usage: scopedUsage, [step]: outage };
    const requests = mockDiscovery(t, fixtures);
    const credentials = await store();
    const models = pi(credentials);
    await assert.rejects(models.getAuth(IMAGE_AUTH_PROVIDER), error => {
      assert.match(String(error.cause?.message), /did not succeed.*login was kept/);
      return !/PRIVATE|opaque|test-account|test-only/.test(error.message + error.cause.message);
    });
    const kept = await credentials.read(IMAGE_AUTH_PROVIDER);
    assert.equal(kept.refresh, REFRESH, "the consumed refresh token is replaced");
    assert.equal(kept.access, "opaque-new");
    assert.equal(kept.accountId, "test-account");
    assert.doesNotMatch(JSON.stringify(kept), /PRIVATE/);

    // Serialize to cover a Pi restart between the outage and recovery.
    const restarted = await store(JSON.parse(JSON.stringify(kept)));
    Object.assign(fixtures, { accounts: inventory, usage: scopedUsage });
    requests.length = 0;
    const result = await pi(restarted).getAuth(IMAGE_AUTH_PROVIDER);
    assert.equal(result.auth.apiKey, "opaque-new");
    assert.equal(requests.length, 2, "recovery repeats the account check without rotating again");
    const saved = await restarted.read(IMAGE_AUTH_PROVIDER);
    assert.equal(saved.pendingExpires, undefined);
    assert.ok(saved.expires > Date.now() + 3000000);
    await pi(restarted).getAuth(IMAGE_AUTH_PROVIDER);
    assert.equal(requests.length, 2, "a confirmed login is not checked again");
  });
}

const inconclusive = {
  "no usable workspace": { ...inventory, accounts: [{ id: "test-account", is_deactivated: true }] },
  "several usable workspaces": { ...inventory, accounts: [...inventory.accounts, { id: "other" }] },
  "a government workspace": { ...inventory, accounts: [{ id: "test-account", is_fedramp_compliant_workspace: true }] },
  "another workspace host": { ...inventory, accounts: [{ id: "test-account", workspace_backend_origin: "https://private.example" }] },
};
for (const [name, accounts] of Object.entries(inconclusive)) {
  test(`refresh keeps rotated tokens unused when the inventory shows ${name}`, async t => {
    const fixtures = { accounts, usage: scopedUsage };
    const requests = mockDiscovery(t, fixtures);
    const credentials = await store();
    for (let call = 0; call < 2; call++) {
      await assert.rejects(pi(credentials).getAuth(IMAGE_AUTH_PROVIDER), error => /login was kept.*\/login codex-images/.test(error.cause?.message));
    }
    assert.equal((await credentials.read(IMAGE_AUTH_PROVIDER)).refresh, REFRESH);
    assert.ok(requests.every(req => !req.url.endsWith("/usage")));
    fixtures.accounts = inventory;
    assert.equal((await pi(credentials).getAuth(IMAGE_AUTH_PROVIDER)).auth.apiKey, "opaque-new");
  });
}

test("a conflicting token response is never stored as pending when discovery fails", async t => {
  const requests = mockDiscovery(t, { accounts: outages["HTTP 503"], metadata: { account_id: "other" } });
  const credentials = await store();
  await assert.rejects(pi(credentials).getAuth(IMAGE_AUTH_PROVIDER), /login codex-images/);
  assert.deepEqual(await credentials.read(IMAGE_AUTH_PROVIDER), expired);
  assert.equal(requests.length, 1);
});

test("a pending login stays unusable and is not rotated during a long outage", async t => {
  const requests = mockDiscovery(t, { accounts: outages["HTTP 503"] });
  const credentials = await store();
  for (let call = 0; call < 4; call++) await assert.rejects(pi(credentials).getAuth(IMAGE_AUTH_PROVIDER));
  assert.equal(requests.filter(req => req.url.endsWith("/oauth/token")).length, 1);
  assert.equal((await credentials.read(IMAGE_AUTH_PROVIDER)).refresh, REFRESH);
});

test("a pending login rotates with its new refresh token once rejected or expired", async t => {
  const pending = { ...expired, access: "opaque-pending", refresh: "pending-refresh" };
  const fixtures = { usage: scopedUsage };
  const requests = mockDiscovery(t, fixtures);
  for (const pendingExpires of [Date.now() + 3600000, Date.now() + 1000]) {
    fixtures.accounts = init => init.headers.Authorization === "Bearer opaque-pending"
      ? new Response("", { status: 401 }) : Response.json(inventory);
    requests.length = 0;
    const credentials = await store({ ...pending, pendingExpires });
    assert.equal((await pi(credentials).getAuth(IMAGE_AUTH_PROVIDER)).auth.apiKey, "opaque-new");
    const rotation = requests.filter(req => req.url.endsWith("/oauth/token"));
    assert.equal(rotation.length, 1);
    assert.equal(rotation[0].body.get("refresh_token"), "pending-refresh");
  }
});

test("a JWT login that rotates into an opaque bearer keeps its account and tokens", async t => {
  const fixtures = { accounts: outages["HTTP 503"], usage: scopedUsage };
  mockDiscovery(t, fixtures);
  const credentials = await store({ ...expired, access: jwt(), accountId: undefined });
  await assert.rejects(pi(credentials).getAuth(IMAGE_AUTH_PROVIDER));
  assert.equal((await credentials.read(IMAGE_AUTH_PROVIDER)).refresh, REFRESH);
  fixtures.accounts = inventory;
  assert.equal((await pi(credentials).getAuth(IMAGE_AUTH_PROVIDER)).auth.headers["chatgpt-account-id"], "test-account");
});

test("a pending login cannot be confirmed as a different account", async t => {
  const other = { accounts: [{ id: "other" }], default_account_id: "other" };
  const requests = mockDiscovery(t, { accounts: other, usage: { account_id: "other" } });
  const pending = { ...expired, pendingExpires: Date.now() + 3600000 };
  const credentials = await store(pending);
  await assert.rejects(pi(credentials).getAuth(IMAGE_AUTH_PROVIDER), /login codex-images/);
  assert.equal(requests.length, 1);
  assert.deepEqual(await credentials.read(IMAGE_AUTH_PROVIDER), pending);
});

test("Pi's refresh timeout during discovery keeps the rotated tokens", async t => {
  const controller = new AbortController();
  const requests = mockDiscovery(t, { accounts: () => { controller.abort(); return new Promise(() => {}); } });
  const kept = await imageOAuth.refresh(expired, controller.signal);
  assert.equal(requests.length, 2, "must stop before scoped usage");
  assert.equal(kept.refresh, REFRESH);
  await assert.rejects(imageOAuth.toAuth(kept), /login was kept/);
});

test("login has no earlier identity, so a failed account check still rejects it", async t => {
  const fixtures = {};
  mockDiscovery(t, fixtures);
  for (const step of ["accounts", "usage"]) for (const outage of Object.values(outages)) {
    Object.assign(fixtures, { accounts: inventory, usage: scopedUsage, [step]: outage });
    await assert.rejects(isolatedOAuth().oauth.login(interaction(async url => callback(url)).value),
      error => /login codex-images/.test(error.message) && !/PRIVATE/.test(error.message));
  }
});

test("OAuth failures are sanitized and failed refresh preserves existing credentials", async t => {
  for (const response of [
    () => new Response(`PRIVATE_BODY_${REFRESH}`, { status: 400 }),
    () => Response.json({ access_token: jwt(), refresh_token: REFRESH }),
    () => Response.json({ access_token: jwt(), refresh_token: REFRESH, expires_in: -1 }),
    () => { throw new Error(`PRIVATE_FETCH_${REFRESH}`); },
  ]) await t.test("rejected token response", async t => {
    mockTokenFetch(t, response);
    const credentials = new InMemoryCredentialStore();
    const existing = { type: "oauth", access: jwt(), refresh: REFRESH, expires: 0 };
    await credentials.modify(IMAGE_AUTH_PROVIDER, async () => existing);
    const models = createModels({ credentials });
    models.setProvider(imageAuthProvider);
    await assert.rejects(models.getAuth(IMAGE_AUTH_PROVIDER), error =>
      /login codex-images/.test(error.message) && !error.message.includes(REFRESH) && !error.message.includes("PRIVATE"));
    assert.deepEqual(await credentials.read(IMAGE_AUTH_PROVIDER), existing);
  });
});

test("token response bounds and cancellation do not expose credentials or hang", async t => {
  let cancelled = false;
  mockTokenFetch(t, () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.alloc(65537)); },
    cancel() { cancelled = true; },
  })));
  const credential = { type: "oauth", access: jwt(), refresh: REFRESH, expires: 0 };
  await assert.rejects(imageOAuth.refresh(credential, new AbortController().signal), /exchange failed/);
  assert.equal(cancelled, true);
  globalThis.fetch = async () => new Promise(() => {});
  const controller = new AbortController();
  const request = imageOAuth.refresh(credential, controller.signal);
  controller.abort();
  await assert.rejects(request, /cancelled/);
});

test("token request deadline aborts a stalled exchange even without caller cancellation", async t => {
  const timeout = AbortSignal.timeout;
  const deadline = new AbortController();
  const signal = new AbortController().signal;
  t.after(() => { AbortSignal.timeout = timeout; });
  AbortSignal.timeout = milliseconds => {
    assert.equal(milliseconds, 30000);
    return deadline.signal;
  };
  const h = mockTokenFetch(t, () => new Promise(() => {}));
  const request = imageOAuth.refresh({ type: "oauth", access: jwt(), refresh: REFRESH, expires: 0 }, signal);
  deadline.abort();
  await assert.rejects(request, /exchange failed/);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].signal.aborted, true);
  assert.equal(signal.aborted, false);
});

test("login deadline closes the callback and never exchanges a code", async t => {
  const timeout = AbortSignal.timeout;
  const deadline = new AbortController();
  t.after(() => { AbortSignal.timeout = timeout; });
  AbortSignal.timeout = milliseconds => {
    assert.equal(milliseconds, 600000);
    return deadline.signal;
  };
  const h = mockTokenFetch(t);
  const o = isolatedOAuth();
  const ui = interaction(async (authorize, params) => {
    deadline.abort();
    return pendingPrompt(authorize, params);
  });
  await assert.rejects(o.oauth.login(ui.value), /timed out/);
  assert.equal(h.requests.length, 0);
  assert.equal(ui.controller.signal.aborted, false);
  await assert.rejects(h.original(o.local()));
});

test("account routing claim cannot inject headers and does not authenticate a JWT locally", () => {
  assert.equal(extractImageAccountId(jwt()), "test-account");
  for (const value of [jwt("bad\r\nInjected: value"), jwt("test-account\n"), jwt("test-account\r"),
    jwt("test-account\u2028"), `${jwt()}\n`, jwt(""), jwt(null), "not-a-jwt",
    `header.${Buffer.from("null").toString("base64url")}.signature`]) {
    assert.throws(() => extractImageAccountId(value), error =>
      /valid ChatGPT account ID/.test(error.message) && !error.message.includes(value));
  }
});
