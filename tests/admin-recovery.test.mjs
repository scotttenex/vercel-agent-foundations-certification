import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { setImmediate } from "node:timers/promises";
import { parseJsonEventStream, uiMessageChunkSchema } from "ai";
import { HookConflictError, HookNotFoundError } from "workflow/errors";

// Real routes, cookie verification, session transitions, history validation,
// Workflow transform and AI SDK wire format. Replace only the I/O boundaries.
const runtime = globalThis.adminRecoveryFixture = {};
const root = new URL("../", import.meta.url);
const source = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "server-only") return source("");
  if (specifier === "next/headers") return source("export function cookies(){throw Error('missing request')}");
  if (specifier === "next/server") return source("export const after = cb => globalThis.adminRecoveryFixture.after.push(cb)");
  if (specifier === "workflow/api") return source(`
    const r = globalThis.adminRecoveryFixture;
    export const start = (...args) => r.start(...args);
    export const getRun = id => r.getRun(id);
    export const getHookByToken = token => r.getHookByToken(token);
    export const resumeHook = (...args) => r.resumeHook(...args);
  `);
  if (specifier.startsWith("@/lib/")) return { url: new URL(specifier.slice(2) + ".ts", root).href, shortCircuit: true };
  if (context.parentURL?.startsWith(new URL("lib/", root).href) && specifier.startsWith(".")) {
    return { url: new URL(specifier + ".ts", context.parentURL).href, shortCircuit: true };
  }
  return next(specifier, context);
} });

process.env.KV_REST_API_URL = "https://redis.invalid";
process.env.KV_REST_API_TOKEN = "offline";
process.env.ADMIN_PASSWORD = "offline-admin-fixture";
const auth = await import("../lib/admin-auth.ts");
const sessions = await import("../lib/admin-session.ts");
const sessionRoute = await import("../app/api/admin/chat/session/route.ts");
const chatRoute = await import("../app/api/admin/chat/route.ts");
const streamRoute = await import("../app/api/admin/chat/[id]/stream/route.ts");
const records = new Map();
const tool = { toolName: "getAllCategories", toolCallId: "categories", input: {} };
const raw = [
  { type: "model-call-start" },
  { type: "reasoning-start", id: "hidden" },
  { type: "reasoning-delta", id: "hidden", text: "sensitive reasoning" },
  { type: "reasoning-end", id: "hidden" },
  { type: "tool-call", ...tool },
  { type: "tool-result", ...tool, output: { categories: [] }, writeId: "result" },
  { type: "tool-result", ...tool, output: { categories: [] }, writeId: "result" },
  { type: "model-call-end" },
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", text: "No categories" },
  { type: "text-end", id: "t" },
  { type: "finish" },
];

globalThis.fetch = async (url, init) => {
  assert.equal(url, process.env.KV_REST_API_URL, "No store or model I/O during recovery");
  const [op, key, value, target, previous, next] = JSON.parse(init.body);
  if (op === "SET") {
    records.set(key, value);
    return Response.json({ result: "OK" });
  }
  if (op === "DEL") return Response.json({ result: Number(records.delete(key)) });
  assert.equal(op, "EVAL");
  if (key !== sessions.adminSessionScript) {
    assert.match(target, /^shipshop:admin:auth:/);
    runtime.authReads++;
    return Response.json({ result: records.get(target) ?? null });
  }
  runtime.conversationReads++;
  if (runtime.unavailable) throw Error("sensitive storage detail");
  if (next && (records.get(target) ?? "") === previous) {
    if (runtime.dropAttach && JSON.parse(next).turns.ask?.state === "running") throw Error("sensitive storage detail");
    records.set(target, next);
  }
  return Response.json({ result: records.get(target) ?? "" });
};

let token;
beforeEach(async () => {
  records.clear();
  Object.assign(runtime, {
    runs: new Map(), hooks: new Map(), starts: [], lookups: [], offsets: [], wakes: [], after: [],
    authReads: 0, conversationReads: 0, unavailable: false, dropAttach: false, lostReply: false,
    state: "completed", parts: raw, open: false, tail: undefined, tailFailure: false, tailWait: undefined, cancellations: 0,
    async start(flow, [history, context], { hook }) {
      this.starts.push({ flow, history, context, hook });
      if (this.hooks.has(hook.token)) throw new HookConflictError(hook.token, this.hooks.get(hook.token), { kind: "start" });
      const runId = "run-" + (this.runs.size + 1);
      const run = {
        runId, state: this.state, exists: true, createdAt: new Date(), parts: this.parts,
        get status() { return this.state; },
        get returnValue() { throw Error("Polling returnValue leaks readers"); },
        getReadable({ startIndex }) {
          runtime.offsets.push(startIndex);
          const parts = this.parts;
          const stream = new ReadableStream({
            start(controller) {
              for (const part of parts.slice(startIndex)) controller.enqueue(part);
              if (!runtime.open) controller.close();
            },
            cancel() { runtime.cancellations++; },
          });
          stream.getTailIndex = async () => {
            if (runtime.tailWait) await runtime.tailWait.promise;
            if (runtime.tailFailure) throw Error("sensitive read detail");
            return runtime.tail ?? parts.length - 1;
          };
          return stream;
        },
      };
      this.runs.set(runId, run);
      this.hooks.set(hook.token, runId);
      if (this.lostReply) throw Error("sensitive start detail");
      return run;
    },
    getRun(id) {
      this.lookups.push(id);
      return this.runs.get(id) ?? { exists: false };
    },
    async getHookByToken(token) {
      if (!this.hooks.has(token)) throw new HookNotFoundError(token);
      return { token, runId: this.hooks.get(token) };
    },
    async resumeHook(hook) { this.wakes.push(hook); },
  });
  token = await auth.issueAdminToken();
});

const base = "https://shop.invalid/api/admin/chat";
const user = (id = "ask", text = "Show categories") => ({ id, role: "user", parts: [{ type: "text", text }] });
const body = (s, message = user()) => ({ id: s.id, expectedRevision: s.revision, message });
const sessionPath = id => "/session?id=" + id;
const streamPath = (id, runId = "run-1", cursor = 0) => `/${runId}/stream?id=${id}&startIndex=${cursor}`;

async function request(path, data, { cookie = token, headers = {}, signal, method } = {}) {
  const req = new Request(base + path, {
    method: method ?? (data === undefined ? "GET" : "POST"), signal,
    headers: { ...(cookie && { cookie: "admin_auth=" + cookie }), origin: "https://shop.invalid", "content-type": "application/json", ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (!path) return chatRoute.POST(req);
  if (path.startsWith("/session")) return sessionRoute[req.method](req);
  return streamRoute[req.method](req, { params: Promise.resolve({ id: path.split("/")[1] }) });
}
async function json(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("set-cookie"), null);
  const value = await response.json();
  assert.doesNotMatch(JSON.stringify(value), /ownerHash|authId|fingerprint|sensitive/);
  return value;
}
const create = async () => json(await request("/session", {}));
const restore = async s => json(await request(sessionPath(s.id)));
async function chunks(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.ok(response.headers.get("x-workflow-run-id"));
  assert.ok(response.headers.get("x-admin-revision"));
  const result = [];
  for await (const item of parseJsonEventStream({ stream: response.body, schema: uiMessageChunkSchema })) {
    assert.ok(item.success);
    result.push(item.value);
  }
  assert.doesNotMatch(JSON.stringify(result), /sensitive/);
  return result;
}
async function denied(response, status) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-workflow-run-id"), null);
  assert.doesNotMatch(await response.text(), /sensitive|run-1|ownerHash|Show categories/);
}

test("all routes enforce origin and live authentication before reading a conversation or Workflow", async () => {
  const s = await create();
  const before = runtime.conversationReads;
  for (const [path, data] of [["/session", {}], [sessionPath(s.id)], ["", body(s)], [streamPath(s.id)]]) {
    for (const cookie of ["", "forged", "b".repeat(64)]) await denied(await request(path, data, { cookie }), 401);
    for (const headers of [{ origin: "https://other.invalid" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }]) {
      await denied(await request(path, data, { headers }), 403);
    }
  }
  await auth.revokeAdminToken(token);
  await denied(await request(sessionPath(s.id)), 401);
  await denied(await request("", body(s)), 401);
  await denied(await request(streamPath(s.id)), 401);
  assert.equal(runtime.conversationReads, before);
  assert.deepEqual(runtime.lookups, []);
  assert.equal(runtime.starts.length, 0);
});

test("removing password configuration disables existing sessions on every API before store or Workflow access", async t => {
  const s = await create();
  const before = runtime.conversationReads;
  const password = process.env.ADMIN_PASSWORD;
  t.after(() => { process.env.ADMIN_PASSWORD = password; });
  delete process.env.ADMIN_PASSWORD;
  for (const [path, data] of [["/session", {}], [sessionPath(s.id)], ["", body(s)], [streamPath(s.id)]]) {
    await denied(await request(path, data), 503);
  }
  assert.equal(runtime.conversationReads, before);
  assert.deepEqual(runtime.lookups, []);
  assert.equal(runtime.starts.length, 0);
});

test("two conversations on one login are independent and neither foreign sessions nor unbound run IDs reach getRun", async () => {
  const a = await create();
  const b = await create();
  assert.notEqual(a.id, b.id);
  await chunks(await request("", body(a)));
  const before = runtime.lookups.length;
  const cookie = await auth.issueAdminToken();
  for (const [path, data] of [[sessionPath(a.id)], ["", body(a)], [streamPath(a.id)]]) await denied(await request(path, data, { cookie }), 404);
  for (const id of ["not-a-uuid", crypto.randomUUID()]) {
    await denied(await request(sessionPath(id)), 404);
    await denied(await request("", body({ ...a, id })), 404);
  }
  await denied(await request(streamPath(b.id)), 404);
  await denied(await request(streamPath(a.id, "shopping-run")), 404);
  for (const cursor of ["", "-1", "1.1", "2e1", "9007199254740992"]) await denied(await request(streamPath(a.id, "run-1", cursor)), 400);
  assert.equal((await request(streamPath(a.id), undefined, { method: "HEAD" })).status, 405);
  assert.equal(runtime.lookups.length, before);
  assert.equal(runtime.starts.length, 1);
  assert.deepEqual(await restore(b), b);
});

test("only a single bounded user text part is admitted, and failed storage cannot start a workflow", async () => {
  const s = await create();
  for (const data of [
    { ...body(s), messages: [] }, { ...body(s), expectedRevision: -1 }, body(s, { ...user(), role: "assistant" }),
    body(s, { ...user(), parts: [{ type: "tool-getSalesAnalytics" }] }), body(s, user("ask", " ")),
    body(s, user("ask", "a".repeat(4001))), body(s, { ...user(), ownerHash: "forged" }),
  ]) await denied(await request("", data), 400);
  await denied(await request("/session", { id: s.id }), 400);
  await denied(await request("", body(s), { headers: { "content-type": "text/plain" } }), 415);
  await denied(await request("", body(s, user("large", "a".repeat(131072)))), 413);
  runtime.unavailable = true;
  await denied(await request("", body(s)), 503);
  await denied(await request(sessionPath(s.id)), 503);
  assert.equal(runtime.starts.length, 0);
  assert.deepEqual(runtime.lookups, []);
});

test("simultaneous duplicate submissions, lost start replies and every UI cursor reuse one run and assistant", async () => {
  runtime.lostReply = true;
  const s = await create();
  const [a, b] = await Promise.all([request("", body(s)), request("", body(s))]);
  assert.equal(a.headers.get("x-admin-revision"), "1");
  assert.equal(a.headers.get("x-workflow-run-id"), b.headers.get("x-workflow-run-id"));
  const all = await chunks(a);
  assert.deepEqual(await chunks(b), all);
  assert.equal(runtime.runs.size, 1);
  assert.equal(new Set(runtime.starts.map(s => s.hook.token)).size, 1);
  assert.equal(all.filter(c => c.type === "tool-output-available").length, 1);
  for (const { context, history, hook } of runtime.starts) {
    assert.equal(context.assistantId, all[0].messageId);
    assert.equal(context.id, s.id);
    assert.ok(!JSON.stringify({ context, history, hook }).includes(token));
    assert.deepEqual(history, [user()]);
    assert.match(hook.token, /^admin:[a-f0-9]{64}$/);
    assert.equal(hook.minRetention, "2 days");
  }
  const finished = await restore(s);
  assert.equal(finished.revision, 2);
  assert.equal(finished.messages[1].id, all[0].messageId);
  assert.equal(finished.messages[1].parts.filter(part => part.type === "tool-getAllCategories").length, 1);
  const starts = runtime.starts.length;
  for (let i = 0; i <= all.length + 1; i++) {
    const response = await request(streamPath(s.id, "run-1", i));
    assert.equal(response.headers.get("x-admin-revision"), "2");
    assert.deepEqual(await chunks(response), all.slice(i));
  }
  assert.deepEqual(await chunks(await request("", body(s))), all);
  await denied(await request("", body(s, user("ask", "changed"))), 409);
  await denied(await request("", body(s, user("stale"))), 409);
  await denied(await request("", body(finished, user(all[0].messageId))), 409);
  assert.equal(runtime.starts.length, starts);
  assert.ok(runtime.offsets.every(offset => offset === 0));
  assert.deepEqual(await restore(s), finished);
  const next = user("more", "Which of these are available?");
  await chunks(await request("", body(finished, next)));
  assert.deepEqual(runtime.starts.at(-1).history, [...finished.messages, next]);
});

test("an interrupted attachment recovers the same admission and never replaces a missing bound run", async () => {
  const s = await create();
  runtime.dropAttach = true;
  runtime.state = "running";
  await denied(await request("", body(s)), 503);
  assert.equal(runtime.runs.size, 1);
  runtime.dropAttach = false;
  const active = await restore(s);
  assert.deepEqual(active.messages, [user()]);
  assert.equal(active.activeTurn.runId, "run-1");
  assert.equal(active.activeTurn.assistantId, runtime.starts[0].context.assistantId);
  assert.equal(runtime.starts[0].hook.token, runtime.starts[1].hook.token);
  assert.equal(runtime.runs.size, 1);
  runtime.runs.get("run-1").exists = false;
  runtime.hooks.clear();
  const starts = runtime.starts.length;
  await denied(await request(sessionPath(s.id)), 404);
  await denied(await request("", body(s)), 404);
  await denied(await request(streamPath(s.id)), 404);
  assert.equal(runtime.starts.length, starts);
});

test("only a released, never-attached candidate may be retried with its original hook", async () => {
  const s = await create();
  const start = runtime.start;
  let retry = false;
  runtime.start = async function (...args) {
    const { hook } = args[2];
    if (retry) return start.call(this, ...args);
    this.hooks.set(hook.token, "candidate");
    throw new HookConflictError(hook.token, "candidate", { kind: "start" });
  };
  await denied(await request("", body(s)), 503);
  const [admissionToken] = runtime.wakes;
  assert.equal(runtime.runs.size, 0);
  runtime.resumeHook = async hook => {
    assert.equal(hook, admissionToken);
    runtime.hooks.delete(hook);
    retry = true;
    throw new HookNotFoundError(hook);
  };
  const restored = await restore(s);
  assert.equal(runtime.starts[0].hook.token, admissionToken);
  assert.equal(restored.revision, 2);
  assert.equal(restored.messages.length, 2);
  assert.equal(runtime.runs.size, 1);
});

test("disconnect cancels the reader, while duplicate readers share the pending owner's wake and stop after logout", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create();
  runtime.state = "pending";
  runtime.open = true;
  const controller = new AbortController();
  const first = await request("", body(s), { signal: controller.signal });
  assert.equal(first.status, 200);
  controller.abort();
  await setImmediate();
  assert.ok(runtime.cancellations > 0);
  const run = runtime.runs.get("run-1");
  run.createdAt = new Date(Date.now() - 61000);
  const readers = await Promise.all([request(streamPath(s.id)), request(streamPath(s.id)), request("", body(s))]);
  for (const reader of readers) assert.equal(reader.status, 200);
  assert.equal(runtime.wakes.length, 1);
  assert.equal(runtime.wakes[0].runId, "run-1");
  const openReaders = runtime.cancellations;
  await auth.revokeAdminToken(token);
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(runtime.cancellations, openReaders + readers.length);
  t.mock.timers.tick(65000);
  await setImmediate();
  assert.equal(runtime.wakes.length, 1);
  assert.equal(runtime.starts.length, 1);
  await denied(await request(streamPath(s.id)), 401);
  await Promise.all(runtime.after.map(cb => cb()));
});

test("logout closes a slow replay even after Workflow has reported completion", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create();
  runtime.state = "completed";
  runtime.open = true;
  runtime.tailWait = Promise.withResolvers();
  runtime.parts = raw.slice(0, 2);
  const response = await request("", body(s));
  assert.equal(response.status, 200);
  await setImmediate();
  const before = runtime.authReads;
  const cancellations = runtime.cancellations;
  await auth.revokeAdminToken(token);
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.ok(runtime.authReads > before);
  assert.equal(runtime.cancellations, cancellations + 1);
  runtime.tailWait.resolve();
  await Promise.all(runtime.after.map(cb => cb()));
});

test("an active turn with an unreadable or truncated persisted tail remains retryable and is saved exactly once", async () => {
  const s = await create();
  await chunks(await request("", body(s)));
  runtime.tailFailure = true;
  await denied(await request(sessionPath(s.id)), 503);
  runtime.tailFailure = false;
  runtime.tail = raw.length;
  await denied(await request(sessionPath(s.id)), 503);
  runtime.tail = undefined;
  const [a, b] = await Promise.all([restore(s), restore(s)]);
  assert.deepEqual(a, b);
  assert.equal(a.revision, 2);
  assert.equal(a.messages.length, 2);
  assert.equal(a.lastTurnState, "completed");
  assert.equal(runtime.starts.length, 1);
});

for (const state of ["failed", "cancelled"]) {
  test(`${state} without EOF recovers completed tool output, drops interrupted text from future model context and replays one safe error`, { timeout: 3000 }, async () => {
    const s = await create();
    runtime.state = state;
    runtime.open = true;
    runtime.parts = [...raw.slice(0, -2), { type: "error", error: "sensitive provider error" }];
    const all = await chunks(await request("", body(s)));
    assert.equal(all.filter(c => c.type === "error").length, 1);
    assert.equal(all.at(-1).type, "finish");
    assert.deepEqual(await chunks(await request(streamPath(s.id, "run-1", 4))), all.slice(4));
    const saved = await restore(s);
    assert.equal(saved.lastTurnState, "failed");
    assert.equal(saved.activeTurn, undefined);
    assert.deepEqual(saved.interruptedAssistantIds, [all[0].messageId]);
    const parts = saved.messages.at(-1).parts;
    assert.ok(parts.some(part => part.type === "text" && part.state === "streaming"));
    assert.deepEqual(parts.find(part => part.type === "tool-getAllCategories").output, { categories: [] });
    runtime.state = "completed";
    runtime.open = false;
    runtime.parts = raw;
    await chunks(await request("", body(saved, user("follow"))));
    const history = runtime.starts[1].history;
    assert.ok(!history[1].parts.some(part => part.type === "text"));
    assert.ok(history[1].parts.some(part => part.type === "tool-getAllCategories"));
  });
}

test("provider-executed tool errors and abort reasons stay out of both wire and restored history", async () => {
  const s = await create();
  runtime.state = "failed";
  runtime.parts = [
    { type: "tool-call", ...tool },
    { type: "tool-error", ...tool, providerExecuted: true, error: "sensitive provider error",
      providerMetadata: { provider: { detail: "sensitive provider metadata" } } },
    { type: "abort", reason: "sensitive abort reason" },
  ];
  const all = await chunks(await request("", body(s)));
  assert.ok(all.some(part => part.type === "tool-output-error"));
  assert.equal((await restore(s)).lastTurnState, "failed");
});

for (const damage of ["overflow", "tool framing"]) {
  test(`deterministic ${damage} saves one bounded failure under the original assistant ID`, async () => {
    const s = await create();
    if (damage === "tool framing") runtime.parts = [{ type: "tool-input-delta", id: "missing-start", delta: "{}" }];
    const wire = await chunks(await request("", body(s)));
    if (damage === "overflow") runtime.tail = 100000;
    const saved = await restore(s);
    assert.equal(saved.lastTurnState, "failed");
    assert.equal(saved.activeTurn, undefined);
    assert.equal(saved.revision, 2);
    assert.equal(saved.messages[1].id, wire[0].messageId);
    assert.equal(saved.messages[1].parts.length, 1);
    assert.match(saved.messages[1].parts[0].text, /try again/i);
    assert.deepEqual(await restore(s), saved);
  });
}

test("the admin client resumes a severed POST at its UI cursor and submits only the next user message", { timeout: 8000 }, async t => {
  const { createAdminClient } = await import("../lib/admin-client.ts");
  const storage = new Map();
  globalThis.sessionStorage = {
    getItem: id => storage.get(id) ?? null, setItem: (id, value) => storage.set(id, value), removeItem: id => storage.delete(id),
  };
  const redis = globalThis.fetch;
  const cursors = [];
  let cut = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === process.env.KV_REST_API_URL) return redis(url, init);
    const path = String(url).slice("/api/admin/chat".length);
    if (path.includes("/stream")) cursors.push(new URL(base + path).searchParams.get("startIndex"));
    const response = await request(path, init.body && JSON.parse(init.body), { signal: init.signal });
    if (path || cut) return response;
    return new Response(response.body.pipeThrough(new TransformStream({
      transform(bytes, controller) {
        controller.enqueue(bytes);
        if (new TextDecoder().decode(bytes).includes('"type":"text-delta"')) {
          cut = true;
          controller.terminate();
        }
      },
    })), { headers: response.headers });
  });
  let view;
  const client = createAdminClient(next => { view = next; });
  t.after(() => { client.stop(); delete globalThis.sessionStorage; });
  await client.restore();
  await client.send("Show categories");
  assert.ok(cut);
  assert.deepEqual(cursors, ["6"]);
  assert.equal(view.phase, "ready");
  assert.deepEqual([...storage.values()], [view.chat.id]);
  const saved = view.chat.messages;
  assert.equal(saved.length, 2);
  assert.equal(saved[1].parts.filter(p => p.type === "tool-getAllCategories").length, 1);
  assert.equal(saved[1].parts.find(p => p.type === "text").text, "No categories");
  await client.send("Are there any others?");
  assert.equal(runtime.starts.length, 2);
  assert.deepEqual(runtime.starts[1].history.slice(0, 2), saved);
});
