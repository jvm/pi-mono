import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { duplexPair } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { accepted, closeReasoning, created, fixture, reasoning, steerOn, terminal, text } from "./fixture.mjs";

// Use the actual extension entry, Pi's Jiti aliases and both ends of ws.
// Only the HTTPS request is replaced. No DNS, TCP or live credentials.
function loopback(t) {
  const server = new WebSocketServer({ noServer: true });
  const upgrades = [], frames = [];
  t.after(() => {
    for (const ws of server.clients) ws.terminate();
    server.close();
  });
  t.mock.method(https, "request", options => {
    upgrades.push({ host: options.host, path: options.path, tls: options.rejectUnauthorized });
    const request = new EventEmitter();
    request.end = () => queueMicrotask(() => {
      const [client, peer] = duplexPair();
      const headers = Object.fromEntries(new Headers(options.headers));
      client.once("data", bytes => {
        const lines = bytes.toString().trim().split("\r\n");
        assert.match(lines.shift(), /^HTTP\/1\.1 101/);
        const response = Object.fromEntries(lines.map(line => {
          const colon = line.indexOf(":");
          return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
        }));
        request.emit("upgrade", { headers: response }, client, Buffer.alloc(0));
      });
      server.handleUpgrade({ headers, method: "GET", url: options.path }, peer, Buffer.alloc(0), ws => {
        ws.on("message", data => {
          const frame = JSON.parse(data);
          frames.push(frame);
          const events = frame.type === "response.create"
            ? [created("resp_a"), { type: "response.output_item.added", output_index: 0, item: reasoning }]
            : [accepted("resp_a"), closeReasoning, ...terminal("resp_a", [], "steered"),
              created("resp_b", "resp_a"), ...terminal("resp_b", [text("new")])];
          for (const event of events) ws.send(JSON.stringify(event));
        });
      });
    });
    return request;
  });
  return { upgrades, frames };
}

for (const mode of ["print", "json", "rpc", "tui"]) {
  test(`Pi loads the package entry and steers over real ws framing in ${mode} mode`, { timeout: 10000 }, async t => {
    const { upgrades, frames } = loopback(t);
    const route = mode === "rpc" ? "codex" : mode === "json" ? "signin" : "key";
    const h = await fixture(t, { mode, route, disabled: true, paths: [fileURLToPath(new URL("../index.ts", import.meta.url))] });
    const before = h.runtime.getProvider(h.model.provider).streamSimple;
    for (let i = 0; i < 2; i++) {
      if (i) await h.session.reload();
      steerOn(h);
      await h.session.prompt(`initial ${i}`);
      assert.deepEqual(h.errors, []);
      assert.equal(h.requests.length, 0);
      assert.equal(h.history().at(-1).content[0]?.text, "new", h.history().at(-1).errorMessage);
      assert.equal(h.runtime.getProvider(h.model.provider).streamSimple, before);
      assert.equal(Object.hasOwn(h.session.agent, "steer"), false);
    }
    assert.deepEqual(frames.map(f => f.type), ["response.create", "response.steer", "response.create", "response.steer"]);
    assert.equal(upgrades.length, 2);
    for (const upgrade of upgrades) assert.deepEqual(upgrade, route === "codex"
      ? { host: "chatgpt.com", path: "/backend-api/codex/responses", tls: true }
      : { host: "api.openai.com", path: "/v1/responses", tls: true });
  });
}
