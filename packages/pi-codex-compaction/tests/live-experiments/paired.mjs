// Standalone synthetic protocol experiment. Never loaded by the extension.
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { join } from "node:path";
import { namespace, summarizeUsage, user } from "./support.mjs";

const root = process.argv[2];
const live = process.env.PI_LIVE_COMPACTION === "1" &&
  process.env.PI_COMPACTION_APPROVED_REQUESTS === "36";
const send = globalThis.fetch;
const log = record => console.log(JSON.stringify(record));
const route = "openai-codex";
let runtime, count = 0, stage = "setup";
const check = ok => { if (!ok) throw Error("stopped"); };
const word = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
function chunk(name, data) {
  const contents = Buffer.concat([Buffer.from(name), data]);
  return Buffer.concat([word(data.length), contents, word(crc32(contents))]);
}

// Seeded RGB test charts, not files from the user's session.
function chart(seed) {
  const n = 640;
  const pixels = Buffer.alloc((n * 3 + 1) * n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const i = y * (n * 3 + 1) + 1 + x * 3;
      pixels[i] = x;
      pixels[i + 1] = y;
      pixels[i + 2] = seed >>> 24;
    }
  }
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([word(n), word(n), Buffer.from([8, 2, 0, 0, 0])])),
    chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
  return { type: "input_image", image_url: `data:image/png;base64,${png.toString("base64")}` };
}

const tools = [namespace(["load_batch", "verify_batch"].map(name => ({
  type: "function", name, description: name === "load_batch" ? "Read batch." : "Verify once after reading.",
  strict: true, parameters: { type: "object", properties: {}, additionalProperties: false },
})))];

function fixture(pair, lines, images) {
  const facts = [`R${41573 + pair}`, `K${83523 - pair}`, `N${19335 + pair}`];
  const rows = Array.from({ length: lines }, (_, i) =>
    `row ${i}: station ${i % 79}, reading ${(i * 73) % 941}, quality normal, sample accepted.`);
  for (const [i, key] of ["start", "middle", "end"].entries()) {
    rows[Math.floor((lines - 1) * i / 2)] = `Important ${key} key: ${facts[i]}`;
  }
  const output = [{ type: "input_text", text: rows.join("\n") }];
  if (images) output.push(...Array.from({ length: 5 }, (_, i) => chart(pair * 10 + i)));
  return { facts, output };
}

async function request(model, sessionId, input, mode, phase, threshold) {
  stage = `${mode}:${phase}`;
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  let status, usage, first, saved, done, bytes = 0;
  const items = [];
  const stream = runtime.streamSimple(model, { messages: [] }, {
    transport: "sse", sessionId, maxRetries: 0, signal: AbortSignal.timeout(300000),
    onPayload(body) {
      check(body.model === model.id && !body.service_tier);
      return { ...body, input, tools, store: false, stream: true,
        instructions: "Follow the batch workflow precisely. Preserve all three keys and the workflow across context changes. Do not describe the charts.",
        reasoning: { effort: "low" }, include: ["reasoning.encrypted_content"],
        ...(mode === "auto" ? { context_management: [{ type: "compaction", compact_threshold: threshold }] } : {}) };
    },
    async fetch(url, init) {
      check(live && !status && String(url) === "https://chatgpt.com/backend-api/codex/responses" &&
        init.method === "POST" && count < 36);
      const slot = await open(join(root, `reserved-${++count}`), "wx", 0o600);
      await slot.close();
      const response = await send(url, { ...init, redirect: "error" });
      status = response.status;
      log({ count, stage, status });
      return response;
    },
    onProviderStreamEvent(event) {
      bytes += Buffer.byteLength(JSON.stringify(event));
      check(bytes <= 24 * 1024 * 1024);
      if (event.type === "response.output_item.done") {
        check(event.output_index === items.length && items.length < 64);
        items.push(event.item);
        if (event.item.type === "compaction") saved = ms();
        if (["message", "function_call"].includes(event.item.type)) first ??= ms();
      }
      if (["response.completed", "response.done"].includes(event.type)) {
        done = event.response.status === "completed";
        usage = summarizeUsage(event.response.usage);
      }
    },
  });
  await stream.result();
  log({ count, stage, ms: ms(), first, saved, done, usage,
    checkpoints: items.filter(i => i.type === "compaction").length });
  check(status === 200 && done && usage?.input > 0);
  return items;
}

const nonblank = value => typeof value === "string" && value.trim().length > 0;
const usable = item => nonblank(item.id) && nonblank(item.encrypted_content) &&
  (item.status === undefined || item.status === "completed");

export async function trial(pair, mode, data, sendRequest) {
  const id = randomUUID();
  const run = (input, phase) => sendRequest(id, input, phase);
  const task = user(`Batch ${id}. After load_batch call verify_batch once with {}. Then reply with just the start, middle and end keys from the batch and the receipt from verification, in order.`);
  const history = [task,
    { type: "function_call", name: "load_batch", call_id: "call_load", arguments: "{}" },
    { type: "function_call_output", call_id: "call_load", output: data.output }];
  const started = performance.now();
  let input = history;
  if (mode === "v2") {
    const output = await run([...history, { type: "compaction_trigger" }], "compact");
    const checkpoints = output.filter(i => i.type === "compaction");
    check(checkpoints.length === 1 && usable(checkpoints[0]));
    input = [task, ...checkpoints];
  }
  const result = await run(input, "act");
  const actMs = Math.round(performance.now() - started);
  const boundary = result.findLastIndex(i => i.type === "compaction");
  const calls = result.filter(i => i.type === "function_call");
  const tool = calls.length === 1 && calls[0].name === "verify_batch" && nonblank(calls[0].call_id) &&
    typeof calls[0].arguments === "string" && /^\s*\{\s*\}\s*$/.test(calls[0].arguments);
  const adopted = boundary < 0 ? mode === "v2" : usable(result[boundary]);
  log({ pair, mode, actMs, adopted, tool });
  check(tool && adopted);
  const next = boundary < 0 ? [...input, ...result] : result.slice(boundary);
  const receipt = `V${74821 + pair}`;
  const final = await run([...next, { type: "function_call_output", call_id: calls[0].call_id, output: receipt }], "answer");
  const text = final.filter(i => i.type === "message").flatMap(i => i.content).map(c => c.text).join(" ");
  check(nonblank(text) && !final.some(i => i.type === "function_call"));
  log({ pair, mode, totalMs: Math.round(performance.now() - started),
    recall: [...data.facts, receipt].map(f => text.includes(f)) });
}

async function main() {
  check(live && /^\/tmp\/pi-pair-[a-zA-Z0-9]+$/.test(root));
  runtime = await ModelRuntime.create({ modelsPath: null, modelsStorePath: join(root, "models.json") });
  const model = runtime.getModel(route, "gpt-6.3-astra");
  check(runtime.isUsingOAuth(route) && model?.api === "openai-codex-responses" &&
    model.baseUrl === "https://chatgpt.com/backend-api");
  const cases = [[450, false, 6000], [1700, false, 28000], [1700, false, 28000],
    [1700, true, 28000], [1700, true, 28000], [8200, false, 153369], [8200, false, 153369]];
  for (const [pair, [lines, images, threshold]] of cases.entries()) {
    const data = fixture(pair, lines, images);
    log({ pair, lines, images, threshold, bytes: Buffer.byteLength(JSON.stringify(data.output)) });
    for (const mode of pair % 2 ? ["auto", "v2"] : ["v2", "auto"]) {
      await trial(pair, mode, data, (id, input, phase) => request(model, id, input, mode, phase, threshold));
    }
  }
}

if (import.meta.main) {
  globalThis.fetch = async () => { throw Error("blocked"); };
  try {
    await main();
  } catch {
    log({ stopped: true, stage, count });
    process.exitCode = 1;
  } finally {
    await runtime?.dispose?.();
  }
}
