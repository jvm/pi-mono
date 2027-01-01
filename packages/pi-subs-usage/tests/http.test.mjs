import assert from "node:assert/strict";
import test from "node:test";
import { fetchResetCredits, fetchUsageJson, MAX_RESPONSE_BYTES, abortable } from "../src/http.ts";
import { ENDPOINTS } from "../src/auth.ts";
import { errorMessage } from "../src/types.ts";
import { cases } from "./fixtures.mjs";

const request = { provider: "opencode-go", url: ENDPOINTS["opencode-go"], headers: { Authorization: "Bearer unused-fixture" } };
const signal = () => new AbortController().signal;

test("quota HTTP uses read-only requests, no redirect forwarding, and no response cache", async () => {
  const result = await fetchUsageJson(request, signal(), async (url, init) => {
    assert.equal(url, ENDPOINTS["opencode-go"]);
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    return Response.json({ usage: { rolling: { percent: 5 } } });
  });
  assert.deepEqual(result, { usage: { rolling: { percent: 5 } } });
});

test("reset inventory rejects unrelated providers and crossed regional credentials before sending", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("unexpected request"));
  await assert.rejects(fetchResetCredits(request, signal()), /custom endpoint unsupported/);
  for (const provider of ["zai", "openai-codex"]) {
    const crossed = { ...request, provider, url: ENDPOINTS["zai-coding-cn"] };
    await assert.rejects(fetchResetCredits(crossed, signal()), /custom endpoint unsupported/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("Radius reads identity, then that organization's membership, with the resolved bearer", async () => {
  const radius = cases.find(c => c.provider === "radius");
  const seen = [];
  const result = await fetchUsageJson({
    provider: "radius", url: ENDPOINTS.radius, headers: { Authorization: `Bearer ${radius.token}` },
  }, signal(), async (url, init) => {
    seen.push(url);
    assert.equal(init.headers.Authorization, `Bearer ${radius.token}`);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    return Response.json(url === ENDPOINTS.radius ? radius.payload.context : radius.payload.membership);
  });
  assert.deepEqual(seen, [ENDPOINTS.radius, "https://radius.pi.dev/v1/organizations/org_fixture/billing/membership"]);
  // Identity and seats stay distinct so a parser can never mix up another member.
  assert.deepEqual(result, { membership: radius.payload.membership, context: radius.payload.context });
  await assert.rejects(fetchUsageJson({ provider: "radius", url: ENDPOINTS.mistral, headers: {} }, signal(), () => {
    assert.fail("must not fetch");
  }), /custom endpoint unsupported/);
  // An organization ID that could rewrite the path never reaches a second request.
  const { context } = radius.payload;
  for (const invalid of [
    ...[undefined, "", "..", "a/b", "org?x=1", 7].map(id => ({ ...context, organization: { id } })),
    ...[undefined, "", " ", 7].map(principal_id => ({ ...context, actor: { principal_id } })),
    { ...context, ok: false },
  ]) {
    const fetcher = test.mock.fn(async () => Response.json(invalid));
    await assert.rejects(fetchUsageJson({ provider: "radius", url: ENDPOINTS.radius, headers: {} }, signal(), fetcher),
      /invalid quota data/);
    assert.equal(fetcher.mock.callCount(), 1);
  }
});

test("rejects arbitrary destinations, oversized bodies, invalid JSON, and HTTP failures", async () => {
  for (const url of ["https://evil.test", "https://hyper.charm.land/v1/credits"]) {
    await assert.rejects(fetchUsageJson({ ...request, url }, signal(), () => {
      assert.fail("must not fetch");
    }), /custom endpoint unsupported/);
  }
  for (const response of [
    new Response("{}", { headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } }),
    new Response(" ".repeat(MAX_RESPONSE_BYTES + 1)),
    new Response("this is not json"),
  ]) await assert.rejects(fetchUsageJson(request, signal(), async () => response), /invalid quota data/);
  for (const [status, message] of [[401, "access denied"], [403, "access denied"], [429, "rate limited"], [500, "request failed"], [302, "request failed"]]) {
    const response = new Response("sensitive upstream message", { status });
    await assert.rejects(fetchUsageJson(request, signal(), async () => response), new RegExp(message));
    assert.equal(response.bodyUsed, true);
  }
  assert.equal(errorMessage(new Error("Bearer secret")), "request failed");
});

test("auth and stream-body hangs can be cancelled without unhandled late results", async () => {
  const controller = new AbortController();
  const hung = abortable(new Promise(() => {}), controller.signal);
  controller.abort();
  await assert.rejects(hung, /request failed/);
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const c = new AbortController();
  const pending = fetchUsageJson(request, c.signal, async () => new Response(body));
  await new Promise(resolve => setImmediate(resolve));
  c.abort();
  await assert.rejects(pending, /request failed/);
  assert.equal(cancelled, true);
});
