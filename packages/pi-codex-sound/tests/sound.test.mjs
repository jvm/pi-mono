import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import extension from "../index.ts";

const TASK = `audiogen_${"a".repeat(32)}`;
const TOKEN = `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } })).toString("base64url")}.s`;
const WAV = Buffer.from("RIFF-synthetic-wav");
const STATE = Buffer.from("state");
const HOST = "sdmntexample.oaiusercontent.com";
const link = (name, mimeType, bytes, url = `https://${HOST}/${name}?sig=SECRET`) =>
  ({ type: "resource_link", name, mimeType, size: bytes.length, uri: "sediment://file_1", _meta: { "openai/downloadUrl": url } });
const wav = link("sound-2s-b38081cb6dfd.wav", "audio/wav", WAV);
const state = link("sound-2s-b38081cb6dfd.dat", "application/octet-stream", STATE);
const receipt = { type: "text", text: `Task ID: ${TASK}` };
const rpc = result => ({ jsonrpc: "2.0", id: 1, result });
const sse = (...messages) => new Response(messages.map(m => `event: message\r\ndata: ${JSON.stringify(m)}\r\n\r\n`).join(""),
  { headers: { "content-type": "text/event-stream; charset=utf-8" } });
const complete = () => sse({ jsonrpc: "2.0", method: "notifications/progress", params: {} },
  rpc({ content: [wav, state, receipt], isError: false }));

async function setup(t, respond, { auth = { source: "OAuth", auth: { apiKey: TOKEN } }, onDownload } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-codex-sound-"));
  const saved = { dir: process.env.PI_CODING_AGENT_DIR, offline: process.env.PI_OFFLINE };
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_OFFLINE = "1";
  t.after(async () => {
    for (const [key, value] of [["PI_CODING_AGENT_DIR", saved.dir], ["PI_OFFLINE", saved.offline]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const calls = [];
  const downloads = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).hostname === HOST) {
      downloads.push({ url, init });
      await onDownload?.();
      return new Response(String(url).includes(".wav") ? WAV : STATE);
    }
    calls.push({ url, init, body: JSON.parse(init.body) });
    return respond(calls.length);
  });
  const tools = {};
  extension({ registerTool: tool => { tools[tool.name] = tool; } });
  const ctx = { sessionManager: { getSessionId: () => "session/1" }, modelRegistry: { getProviderAuth: async () => auth } };
  const run = (name, params, signal) => tools[name].execute("id", params, signal, undefined, ctx);
  return { calls, downloads, run, tools, output: join(dir, "generated-sounds", "session_1") };
}
const request = { description: "Door clicks shut", seconds: 2 };

test("generates once, saves both files privately and hides signed links", async t => {
  const { calls, downloads, run, output } = await setup(t, complete);
  const result = await run("codex_sound_generate", { ...request, seconds: 2.04, sections: [{ description: "Click", start: 0.5, end: 1 }] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://chatgpt.com/backend-api/ps/mcp");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.headers["chatgpt-account-id"], "acct-1");
  assert.deepEqual(calls[0].body.params, { name: "sound.generate_audio", arguments: {
    seconds: 2, caption: { description: "Door clicks shut" }, sections: [{ description: "Click", start: 0.5, end: 1 }],
  } });
  assert.deepEqual(await readFile(result.details.wav), WAV);
  assert.deepEqual(await readFile(result.details.state), STATE);
  assert.equal((await stat(result.details.wav)).mode & 0o777, 0o600);
  assert.equal(result.details.taskId, TASK);
  assert.equal((await readdir(output)).length, 2);
  assert.ok(!JSON.stringify(result).match(/SECRET|oaiusercontent/));
  assert.ok(downloads.every(({ init }) => init.redirect === "error" && !init.headers));
});

test("returns as soon as the reply arrives on an open stream", async t => {
  const { run } = await setup(t, () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(rpc({ content: [wav, state, receipt] }))}\n\n`));
    },
  }), { headers: { "content-type": "text/event-stream" } }));
  assert.equal((await run("codex_sound_generate", request)).details.status, "complete");
});

test("recovers a clip without generating and keeps existing files", async t => {
  const { calls, downloads, run } = await setup(t, complete);
  const first = await run("codex_sound_result", { taskId: TASK });
  await run("codex_sound_result", { taskId: TASK });
  assert.deepEqual(calls.map(call => call.body.params.name), ["sound.get_audio_result", "sound.get_audio_result"]);
  assert.equal(downloads.length, 4);
  const edited = "x".repeat(WAV.length);
  await writeFile(first.details.wav, edited);
  await assert.rejects(run("codex_sound_result", { taskId: TASK }), /different file already exists/);
  assert.equal(await readFile(first.details.wav, "utf8"), edited);
});

test("never replaces a file created during the download", async t => {
  let output;
  const context = await setup(t, () => sse(rpc({ content: [wav, receipt] })), { onDownload: async () => {
    await mkdir(output, { recursive: true });
    await writeFile(join(output, wav.name), "newer");
  } });
  output = context.output;
  await assert.rejects(context.run("codex_sound_generate", request), /different file already exists/);
  assert.equal(await readFile(join(output, wav.name), "utf8"), "newer");
  assert.deepEqual(await readdir(output), [wav.name]);
});

test("saves the WAV once despite duplicate links and malformed continuation data", async t => {
  const { downloads, run } = await setup(t, () => sse(rpc({ content: [{ ...state, size: -1 }, wav, wav, receipt] })));
  const result = await run("codex_sound_generate", request);
  assert.equal(downloads.length, 1);
  assert.deepEqual(await readFile(result.details.wav), WAV);
  assert.match(result.content[0].text, /continuation state was not saved/);
});

test("does not accept an existing symlink to identical bytes", { skip: process.platform === "win32" }, async t => {
  const { run, output } = await setup(t, complete);
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "target"), WAV);
  await symlink("target", join(output, wav.name));
  await assert.rejects(run("codex_sound_result", { taskId: TASK }), /different file already exists/);
});

test("reports an incomplete task with its ID but not provider diagnostics", async t => {
  const { run } = await setup(t, () => sse(rpc({ content: [{ type: "text", text: `pending token SECRET https:\u200b//x.test/?sig=SECRET\nTask ID: ${TASK}` }] })));
  const result = await run("codex_sound_generate", request);
  assert.equal(result.details.status, "incomplete");
  assert.match(result.content[0].text, new RegExp(`codex_sound_result with task ID ${TASK}`));
  assert.doesNotMatch(result.content[0].text, /SECRET/);
});

test("reports blocks and never retries", async t => {
  const { calls, run } = await setup(t, () => sse(rpc({ isError: true, content: [{ type: "text", text: "moderation_blocked" }] })));
  await assert.rejects(run("codex_sound_generate", request), /content policy.*Do not rephrase/);
  assert.equal(calls.length, 1);
});

test("replaces provider error text with fixed messages", async t => {
  const { run } = await setup(t, n => sse(rpc({ isError: true, structuredContent: n === 1 ? { error_code: "NOT_FOUND" } : null,
    content: [{ type: "text", text: `Failed for token SECRET\nTask ID: ${TASK}` }] })));
  const safe = pattern => error => pattern.test(error.message) && !error.message.includes("SECRET");
  await assert.rejects(run("codex_sound_result", { taskId: TASK }), safe(/cannot find this task/));
  await assert.rejects(run("codex_sound_generate", request), safe(new RegExp(`unrecognized error. Task ID: ${TASK}`)));
  await assert.rejects(run("codex_sound_list", {}), safe(/unrecognized error/));
});

test("separates rejected requests from uncertain ones", async t => {
  const replies = [() => new Response("", { status: 429 }), () => new Response("", { status: 502 }),
    () => { throw new TypeError(`failed ${TOKEN}`); }, () => sse(),
    () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: TOKEN } })];
  const { calls, run } = await setup(t, n => replies[n - 1]());
  await assert.rejects(run("codex_sound_generate", request), /limit reached/);
  for (let i = 1; i < replies.length; i++) {
    await assert.rejects(run("codex_sound_generate", request), error => /may still be generated/.test(error.message) && !error.message.includes(TOKEN));
  }
  assert.equal(calls.length, replies.length);
});

test("rejects unexpected download hosts and keeps the task recoverable", async t => {
  for (const url of ["https://sdmntx.oaiusercontent.com.evil.test/a", "http://sdmntx.oaiusercontent.com/a", "https://sdmntx.oaiusercontent.com:444/a"]) {
    await t.test(url, async t => {
      const { downloads, run } = await setup(t, () => sse(rpc({ content: [{ ...wav, _meta: { "openai/downloadUrl": url } }, receipt] })));
      await assert.rejects(run("codex_sound_generate", request), new RegExp(`unexpected download host[\\s\\S]*${TASK}`));
      assert.equal(downloads.length, 0);
    });
  }
});

test("removes incomplete downloads", async t => {
  const { run, output } = await setup(t, () => sse(rpc({ content: [{ ...wav, size: WAV.length + 1 }, receipt] })));
  await assert.rejects(run("codex_sound_generate", request), /incomplete[\s\S]*codex_sound_result/);
  assert.deepEqual(await readdir(output), []);
});

test("rejects bad sections, API keys and cancelled calls before any request", async t => {
  const { calls, run } = await setup(t, complete);
  await assert.rejects(run("codex_sound_generate", { ...request, sections: [{ description: "Late", start: 1, end: 3 }] }), /No request was sent/);
  await assert.rejects(run("codex_sound_generate", request, AbortSignal.abort()));
  assert.equal(calls.length, 0);
  await t.test("API key", async t => {
    const { calls, run } = await setup(t, complete, { auth: { source: "environment", auth: { apiKey: "key" } } });
    await assert.rejects(run("codex_sound_generate", request), /ChatGPT login/);
    assert.equal(calls.length, 0);
  });
});

test("lists history as untrusted text", async t => {
  const { calls, run } = await setup(t, () => sse(rpc({ content: [], structuredContent: {
    generations: [{ task_id: TASK, created_at: "2026-12-24T16:48:56Z", prompt_preview: "Rain\n\u001b[31mred" }], next_cursor: "next",
  } })));
  const result = await run("codex_sound_list", { cursor: "before" });
  assert.deepEqual(calls[0].body.params, { name: "sound.list_generations", arguments: { limit: 5, after: "before" } });
  assert.match(result.content[0].text, /untrusted/);
  assert.equal(result.details.clips[0].prompt, "Rain [31mred");
  assert.equal(result.details.nextCursor, "next");
});
