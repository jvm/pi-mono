import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { codexHarness, requestBody, testToken, textResponse } from "./codex-harness.mjs";
import goal from "../packages/pi-goal/extensions/index.ts";
import fast from "../packages/pi-fast/extensions/index.ts";
import compaction from "../packages/pi-codex-compaction/extensions/index.ts";

process.env.CI = "1";
process.env.PI_OFFLINE = "1";
const modelId = "gpt-6.3-astra";
const deadline = { type: "reasoning_deadline", reason: "activated", deadline: new Date(Date.now() + 86400000).toISOString() };

function sample() {
  const item = { type: "function_call", id: "fc_fixture", call_id: "call_fixture", name: "get_goal", arguments: "{}" };
  return new Response([
    { type: "response.output_item.added", output_index: 1, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", output_index: 1, item_id: item.id, delta: "{}" },
    { type: "response.output_item.done", output_index: 1, item },
    { type: "response.completed", response: { status: "completed", output: [deadline, item],
      usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } },
  ].map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

for (const provider of ["key", "siwc", "codex"]) {
  for (const factories of [[goal], [goal, compaction, fast], [fast, compaction, goal]]) {
    test(`persistent ${provider} ${factories.map(f => f.name).join("/")}`, { timeout: 10000 }, async t => {
      const requests = [];
      t.mock.method(globalThis, "WebSocket", function () { throw Error("offline"); });
      t.mock.method(globalThis, "fetch", async (_url, init) => {
        requests.push(requestBody(init));
        return requests.length === 1 && provider === "key" ? sample() : textResponse();
      });
      const credentials = new InMemoryCredentialStore();
      const oauth = { type: "oauth", access: testToken, refresh: "fixture", expires: Date.now() + 3600000 };
      await credentials.modify("openai-codex", async () => oauth);
      await credentials.modify("openai", async () => provider === "key" ? { type: "api_key", key: "sk-fixture" } : oauth);
      const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null, modelsStorePath: null });
      const h = await codexHarness(factories, { modelRuntime, modelId });
      t.after(async () => { await h.session.prompt("/goal pause"); await h.close(); });
      if (provider !== "codex") await h.session.setModel(modelRuntime.getModel("openai", modelId));
      if (factories.includes(fast)) await h.session.prompt("/fast on");
      await h.session.prompt(`/goal --persistent --budget ${provider === "key" ? 22 : 11} fixture`);
      await h.session.prompt("Proceed.");
      assert.deepEqual(h.errors, []);
      assert.equal(requests.length, provider === "key" ? 2 : 1);
      for (const p of requests) {
        assert.equal(p.service_tier, undefined);
        assert.equal(p.context_management, undefined);
        assert.equal(p.input.some(i => i.type === "configuration_update"), false);
        if (provider === "key") {
          assert.deepEqual(p.reasoning, { experimental: { persistent: { deadline: "24h" } } });
          assert.equal(p.tools.filter(t => t.type === "clock").length, 1);
        } else {
          assert.deepEqual(p.reasoning, { effort: "disabled" });
          assert.match(p.input.at(-1).content, /<persistent_mode>/);
        }
      }
      if (provider === "key") {
        const replay = requests[1].input.filter(i => i.type === "reasoning_deadline" || i.call_id === "call_fixture");
        assert.deepEqual(replay.map(i => i.type), ["reasoning_deadline", "function_call", "function_call_output"]);
        assert.deepEqual(replay[0], deadline);
      }
      await h.session.prompt("Ordinary request.");
      const ordinary = requests.at(-1);
      assert.equal(ordinary.reasoning?.experimental, undefined);
      assert.notEqual(ordinary.reasoning?.effort, "disabled");
      if (factories.includes(fast)) assert.ok(ordinary.service_tier);
    });
  }
}
