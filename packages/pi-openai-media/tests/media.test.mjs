import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import media from "../index.ts";
import { CleanupError, review } from "../src/review.ts";
import { AudioBudget, DurationCache } from "../src/audio.ts";
import { codexHarness, requestBody, textResponse } from "../../../tests/codex-harness.mjs";

process.env.CI = "1";
const tools = new Map();
media({ on() {}, registerTool(tool) { tools.set(tool.name, tool); } });
const question = "What happens at the start?";
const done = output => Response.json({ status: "completed", usage: { total_tokens: 31 }, output });
const answer = () => done([{ type: "message", content: [{ type: "output_text", text: "0:00 blue" }] }]);
test("client video never sends decoded audio beyond the requested window", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    requests.push(JSON.parse(init.body));
    return requests.length === 1 ? done([{ execution: "client", video_id: "clip", type: "video_read_call",
      call_id: "read", start_seconds: 0, end_seconds: 1, modalities: ["audio"] }]) : answer();
  });
  const clip = { metadata: { duration_seconds: 3, has_audio: true }, audio: async () => Buffer.alloc(96000) };
  await review(clip, "client", question, "fixture", new AbortController().signal);
  const url = requests[1].input.at(-1).output.audio.audio_url;
  assert.equal(Buffer.from(url.split(",")[1], "base64").length, 44 + 48000);
});
const ffmpeg = ["/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"].map(p => `${p}/ffmpeg`).find(existsSync);

test("Pi exposes recording tools to Astra without a provider override", async t => {
  const h = await codexHarness([media], { modelId: "gpt-6.3-astra" });
  t.after(() => h.close());
  let request;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    request = requestBody(init);
    return textResponse();
  });
  await h.session.prompt("List supported recording tools.");
  assert.equal(request.model, "gpt-6.3-astra");
  for (const name of tools.keys()) assert.ok(request.tools.some(tool => tool.name === name), name);
  assert.deepEqual(h.errors, []);
});

test("registered tools require trust and an interactive approval path", async () => {
  assert.deepEqual([...tools.keys()], ["inspect_media", "analyze_audio", "analyze_video"]);
  const tool = tools.get("analyze_audio");
  await assert.rejects(tool.execute("x", {}, undefined, undefined, { isProjectTrusted: () => false }), /trusted/);
  await assert.rejects(tool.execute("x", {}, undefined, undefined, { isProjectTrusted: () => true, mode: "print" }), /interactive/);
});

test("registered tools inspect, confirm, decode and replay synthetic media", { skip: !ffmpeg }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "media-test-"));
  const previous = process.env.PI_OPENAI_MEDIA_API_KEY;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_OPENAI_MEDIA_API_KEY;
    else process.env.PI_OPENAI_MEDIA_API_KEY = previous;
    await rm(cwd, { force: true, recursive: true });
  });
  process.env.PI_OPENAI_MEDIA_API_KEY = "test-key";
  const path = "movie.mp4";
  execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=96x64:r=10:d=1",
    "-f", "lavfi", "-i", "sine=duration=1", "-f", "lavfi", "-i", "color=red:s=192x128:r=10:d=1",
    "-map", "0:v", "-map", "1:a", "-map", "2:v", "-disposition:v:0", "0", "-disposition:v:1", "default",
    "-c:v", "mpeg4", "-c:a", "aac", join(cwd, path)]);
  const calls = [];
  let approved = false;
  const ctx = { cwd, isProjectTrusted: () => true, mode: "tui", hasUI: true, ui: {
    confirm: async (title, message) => {
      assert.match(title, /Paid/);
      assert.ok(message.includes(question) && message.includes(path));
      assert.match(message.split("\n").at(-1), /^Send .*api\.openai\.com/);
      return approved;
    },
  } };
  const go = (name, args = {}) => tools.get(name).execute("id", { path, question, ...args }, undefined, undefined, ctx);
  const queue = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer test-key");
    assert.ok(url.startsWith("https://api.openai.com/v1/"));
    calls.push({ url, ...options });
    return queue.shift()();
  });
  await symlink("/etc/passwd", join(cwd, "bad.mp4"));
  await assert.rejects(go("inspect_media", { path: "bad.mp4" }), /Cannot inspect/);
  const info = await go("inspect_media");
  assert.equal(info.details.width, 96);
  assert.equal(info.details.has_audio, true);
  assert.ok(info.details.estimatedAudioContextTokens >= 10);
  assert.equal(info.details.decodedAudioBytes, Math.round(info.details.audioSeconds * 48000));
  assert.match((await go("analyze_audio")).content[0].text, /Cancelled/);
  assert.equal(calls.length, 0);
  approved = true;
  queue.push(answer);
  const audio = await go("analyze_audio");
  assert.doesNotMatch(JSON.stringify(audio), /base64|test-key/);
  const body = JSON.parse(calls.pop().body);
  assert.equal(body.store, false);
  assert.equal(body.model, "gpt-6.3-astra");
  assert.match(body.input[0].content[0].audio_url, /^data:audio\/wav;base64,UklG/);
  const wav = Buffer.from(body.input[0].content[0].audio_url.split(",")[1], "base64");
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.equal(audio.details.decodedAudioBytes, wav.length - 44);
  queue.push(() => Response.json({ id: "file-audio" }), answer, () => Response.json({ deleted: true }));
  await go("analyze_audio", { hosted: true });
  assert.equal(calls.shift().body.get("file").name, "clip.wav");
  const hosted = JSON.parse(calls.shift().body);
  assert.equal(hosted.tools, undefined);
  assert.deepEqual(hosted.input[0].content[0], { type: "input_audio", file_id: "file-audio" });
  assert.equal(calls.shift().method, "DELETE");

  queue.push(() => Response.json({ error: { code: "audio_too_large", message: "The combined audio input is too large." } }, { status: 400 }));
  await assert.rejects(go("analyze_audio"), /Combined audio.*Do not retry/);
  assert.equal(calls.splice(0).length, 1);

  const common = { execution: "client", video_id: "clip" };
  const read = { ...common, type: "video_read_call", call_id: "r", start_seconds: 0, end_seconds: 1,
    modalities: ["frames", "audio"], frames: { fps: 2, size: { width: 48, height: 32 } }, compression: 0.05 };
  queue.push(() => done([{ ...common, type: "video_metadata_call", call_id: "m" }, read]), answer);
  const video = await go("analyze_video");
  assert.equal(video.details.reportedTokens, 62);
  assert.match(video.content[0].text, /0:00 blue/);
  const replay = JSON.parse(calls.pop().body);
  assert.equal(replay.tools[0].execution, "client");
  assert.equal(replay.input[2].compression, 0.05);
  assert.equal(replay.input[3].output.source_fps, 10);
  const output = replay.input[4].output;
  assert.deepEqual(output.frames.map(f => f.timestamp_seconds), [0, 0.5]);
  assert.match(output.frames[0].image_url, /^data:image\/jpeg;base64,/);
  const pixel = execFileSync(ffmpeg, ["-v", "error", "-i", "pipe:0", "-vf", "scale=1:1",
    "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { input: Buffer.from(output.frames[0].image_url.split(",")[1], "base64") });
  assert.ok(pixel[2] > pixel[0], "validated first video, not the larger default stream");
  assert.match(output.audio.audio_url, /^data:audio\/wav;base64,/);
  assert.equal(calls.pop().url, "https://api.openai.com/v1/responses");

  queue.push(() => Response.json({ id: "file-test" }), answer, () => Response.json({ deleted: true }));
  await go("analyze_video", { hosted: true });
  assert.equal(calls[0].body.get("purpose"), "user_data");
  assert.equal(calls[0].body.get("expires_after[seconds]"), "3600");
  assert.equal(JSON.parse(calls[1].body).input[0].content[0].file_id, "file-test");
  assert.equal(calls[2].method, "DELETE");
  assert.deepEqual(await readdir(cwd), ["bad.mp4", path]);
});

test("duration LRU uses content identity, evicts old counts and clears without storing recordings", async () => {
  const cache = new DurationCache();
  let decodes = 0;
  const measure = id => cache.measure(Buffer.from([id]), async () => { decodes++; return Buffer.alloc(48000); });
  for (let i = 0; i < 128; i++) await measure(i);
  assert.equal(await measure(0), 24000);
  await measure(128);
  await measure(0);
  assert.equal(decodes, 129);
  await measure(1);
  assert.equal(decodes, 130);
  cache.clear();
  await measure(0);
  assert.equal(decodes, 131);
});

test("preflight rejects short, oversize and combined audio before sending it", () => {
  const budget = new AudioBudget();
  assert.throws(() => budget.inline(Buffer.alloc(598)), /12.5 ms/);
  assert.throws(() => budget.inline(Buffer.alloc(58_000_000)), /20 minutes/);
  assert.throws(() => budget.inline(Buffer.alloc(40_000_000)), /50 MiB/);
  assert.equal(budget.samples, 0);
  budget.encode(Buffer.alloc(40_000_000), false);
  assert.throws(() => budget.encode(Buffer.alloc(30_000_000), false), /64 MiB/);
});

test("provider validation failures return actionable diagnostics without raw details or fallback", async t => {
  const queue = [
    { code: "invalid_audio_format", message: "sensitive file name" },
    { code: "audio_too_large", message: "Audio duration 1260.01 exceeds maximum duration of 1200.0." },
  ];
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ status: "failed", error: queue.shift() }));
  const run = () => review({ audio: async () => Buffer.alloc(48000) }, "audio", question, "fixture", new AbortController().signal);
  await assert.rejects(run(), error => /PCM WAV/.test(error.message) && !error.message.includes("sensitive"));
  await assert.rejects(run(), /too long/);
  assert.equal(fetch.mock.callCount(), 2);
});

test("a failed hosted analysis deletes its upload even after cancellation", async t => {
  const abort = new AbortController();
  const methods = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    methods.push(init.method);
    if (url.endsWith("/files")) return Response.json({ id: "file-test" });
    if (url.endsWith("/responses")) {
      abort.abort();
      throw new Error("cancelled");
    }
    assert.equal(init.signal.aborted, false);
    assert.ok(url.endsWith("/files/file-test"));
    return Response.json({ deleted: true });
  });
  await assert.rejects(review({ bytes: Buffer.alloc(1) }, "server", question, "fixture", abort.signal), /cancelled/);
  assert.deepEqual(methods, ["POST", "POST", "DELETE"]);
});

test("oversized client requests do not start a decoder or cause unbounded replay", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (++calls > 1) assert.match(JSON.parse(init.body).input.at(-1).output, /shorter/);
    return done([{ execution: "client", video_id: "clip", type: "video_read_call", call_id: String(calls),
      start_seconds: 0, end_seconds: 100, frames: { fps: 30 }, modalities: ["frames"] }]);
  });
  const clip = { metadata: { duration_seconds: 100, width: 100, height: 100 } };
  await assert.rejects(review(clip, "client", question, "fixture", new AbortController().signal), /limit/);
  assert.equal(calls, 6);
});

test("unconfirmed hosted deletion is surfaced even when analysis succeeded", async t => {
  const queue = [Response.json({ id: "file-test" }), answer(), new Response("private error", { status: 503 })];
  t.mock.method(globalThis, "fetch", async () => queue.shift());
  await assert.rejects(review({ bytes: Buffer.alloc(1) }, "server", question, "fixture", new AbortController().signal), CleanupError);
  assert.equal(queue.length, 0);
});
