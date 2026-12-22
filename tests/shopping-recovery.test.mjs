import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { NextRequest, NextResponse } from "next/server.js";
import { parseJsonEventStream, uiMessageChunkSchema } from "ai";
import { HookConflictError, HookNotFoundError, WorkflowStartError, WorkflowRunNotFoundError } from "workflow/errors";
import { checkStream, createShoppingSmokeClient } from "../scripts/shopping-smoke-client.mjs";
import { checkRecovery } from "../scripts/smoke-recovery.mjs";

// Route handlers, session serialization, admission, finalization, SSE and Chat
// are real. Substitute only the Next request context, Redis REST and Workflow.
process.env.NODE_ENV = "development";
process.env.KV_REST_API_URL = "https://redis.invalid";
process.env.KV_REST_API_TOKEN = "offline";
const root = new URL("../", import.meta.url);
const path = file => new URL(file, root).href;
const source = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
const cookies = globalThis.shoppingTestCookies = new AsyncLocalStorage();
const runtime = globalThis.shoppingTestRuntime = {};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") {
      return source("export const after = callback => globalThis.shoppingTestCookies.getStore().after.push(callback)");
    }
    if (specifier === "next/headers") {
      return source("export const cookies = async () => globalThis.shoppingTestCookies.getStore()");
    }
    if (specifier === "workflow/api") {
      return source(`
        const runtime = globalThis.shoppingTestRuntime;
        export const start = (...args) => runtime.start(...args);
        export const getRun = id => runtime.getRun(id);
        export const getHookByToken = token => runtime.getHookByToken(token);
        export const resumeHook = (...args) => runtime.resumeHook(...args);
      `);
    }
    if (specifier.startsWith("@/lib/")) return { url: path(`${specifier.slice(2)}.ts`), shortCircuit: true };
    if (context.parentURL?.startsWith(path("lib/")) && specifier.startsWith(".") && !specifier.endsWith(".ts")) {
      return { url: new URL(`${specifier}.ts`, context.parentURL).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const sessionRoute = await import(path("app/api/chat/session/route.ts"));
const chatRoute = await import(path("app/api/chat/route.ts"));
const streamRoute = await import(path("app/api/chat/[id]/stream/route.ts"));
const { finalizeShoppingTurn } = await import(path("lib/shopping-completion.ts"));
const { sessionScript, hash } = await import(path("lib/shopping-session.ts"));

async function routeFetch(url, init) {
  const request = new NextRequest(url, init);
  const outgoing = new NextResponse();
  const after = [];
  runtime.afterCallbacks = after;
  return cookies.run({
    after,
    get: name => request.cookies.get(name),
    set: (...args) => outgoing.cookies.set(...args),
  }, async () => {
    const { pathname } = request.nextUrl;
    let response;
    if (pathname === "/api/chat/session") response = await sessionRoute[request.method](request);
    else if (pathname === "/api/chat") response = await chatRoute.POST(request);
    else {
      const match = pathname.match(/^\/api\/chat\/([^/]+)\/stream$/);
      assert.ok(match);
      response = await streamRoute[request.method](request, { params: Promise.resolve({ id: decodeURIComponent(match[1]) }) });
    }
    for (const cookie of outgoing.headers.getSetCookie()) response.headers.append("Set-Cookie", cookie);
    for (const callback of after) await callback();
    return response;
  });
}

// Model a single atomic EVAL response. scripts/smoke-redis.mjs exercises the
// Lua itself against managed Redis, including racing reservations and writes.
const store = new Map();
const reply = result => Response.json({ result: JSON.stringify(result) });
globalThis.fetch = async (url, init) => {
  assert.equal(url, process.env.KV_REST_API_URL);
  const [command, script, count, key, op, owner, now, data] = JSON.parse(init.body);
  assert.equal(command, "EVAL");
  assert.equal(script, sessionScript);
  assert.equal(count, "1");
  if (runtime.outage === op) return new Response("internal storage error", { status: 503 });
  const input = JSON.parse(data);
  if (op === "create") store.set(key, input);
  const session = store.get(key);
  if (!session || session.ownerHash !== owner || session.expiresAt <= Number(now)) return reply({ status: 404 });
  const turn = session.turns[input.messageId];
  switch (op) {
    case "create":
    case "read":
      break;
    case "reserve":
      if (turn) return reply(turn.fingerprint === input.fingerprint ? { session } : { status: 409 });
      if (session.activeMessageId || input.revision !== session.revision
        || session.messages.some(m => JSON.parse(m).id === input.messageId)) return reply({ status: 409 });
      session.activeMessageId = input.messageId;
      session.messages.push(input.message);
      session.turns[input.messageId] = { ...input.turn, historyCount: session.messages.length };
      session.revision++;
      break;
    case "attach":
      if (!turn || (!turn.runId && (session.activeMessageId !== input.messageId || turn.state !== "starting")) || (turn.runId && turn.runId !== input.runId)) return reply({ status: 409 });
      turn.runId = input.runId;
      if (turn.state === "starting") turn.state = "running";
      break;
    case "wake":
      if (turn && turn.runId === input.runId && session.activeMessageId === input.messageId
        && ["starting", "running"].includes(turn.state) && (!turn.wake || Number(now) - turn.wake.at >= 60000)) {
        turn.wake = { id: input.wakeId, at: Number(now) };
      }
      break;
    case "fail-unadmitted":
      if (!turn || turn.runId || turn.state !== "starting") return reply({ status: 409 });
      turn.state = session.lastTurnState = "failed";
      if (session.activeMessageId === input.messageId) delete session.activeMessageId;
      session.revision++;
      break;
    case "finish":
      if (turn.runId && input.runId !== turn.runId) return reply({ status: 409 });
      turn.runId = input.runId;
      if (turn.state === "starting" || turn.state === "running") {
        if (input.message) session.messages.push(input.message);
        session.lastTurnState = turn.state = input.state;
        if (session.activeMessageId === input.messageId) delete session.activeMessageId;
        session.revision++;
      }
      break;
    default:
      assert.fail("Unexpected Redis operation");
  }
  return reply({ session });
};

const tool = { toolName: "searchProducts", toolCallId: "lookup", input: { limit: 2 } };
const raw = [
  { type: "model-call-start" },
  { type: "reasoning-start", id: "hidden" },
  { type: "reasoning-delta", id: "hidden", text: "private reasoning" },
  { type: "reasoning-end", id: "hidden" },
  { type: "tool-call", ...tool },
  { type: "tool-result", ...tool, output: { products: [], limit: 2, notice: "No matches" } },
  { type: "model-call-end" },
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", text: "A useful " },
  { type: "text-delta", id: "t", text: "answer" },
  { type: "text-end", id: "t" },
  { type: "finish" },
];

beforeEach(() => {
  store.clear();
  Object.assign(runtime, {
    runs: new Map(), hooks: new Map(), starts: [], lookups: [], offsets: [],
    hold: false, lostReply: false, outage: undefined, parts: raw, openTail: false,
    async start(flow, [history, context], { hook }) {
      this.starts.push({ flow, history, context, hook });
      const previous = this.hooks.get(hook.token);
      if (previous) throw new HookConflictError(hook.token, previous.runId, { kind: "start" });
      const runId = `run-${this.runs.size + 1}`;
      const done = Promise.withResolvers();
      // The real SDK creates this promise lazily; this eager fixture also
      // represents runs whose returnValue no response reader ever accesses.
      void done.promise.catch(() => {});
      const run = {
        runId, context, createdAt: Promise.resolve(new Date()), state: "running", exists: Promise.resolve(true),
        get status() { return Promise.resolve(this.state); },
        get readable() { return this.getReadable({ startIndex: 0 }); },
        getReadable({ startIndex }) {
          runtime.offsets.push(startIndex);
          const parts = runtime.parts;
          const stream = new ReadableStream({
            start(controller) {
              for (const part of parts.slice(startIndex)) controller.enqueue(part);
              if (!runtime.openTail) controller.close();
            },
          });
          stream.getTailIndex = async () => parts.length - 1;
          return stream;
        },
        returnValue: done.promise,
        end(state = "completed") {
          this.state = state;
          if (state === "completed") done.resolve({});
          else done.reject(new Error("internal workflow error"));
        },
      };
      this.runs.set(runId, run);
      this.hooks.set(hook.token, { runId });
      if (!this.hold) run.end();
      if (this.lostReply) throw new Error("Connection closed after admission");
      return run;
    },
    getRun(id) {
      this.lookups.push(id);
      return this.runs.get(id) ?? {
        exists: Promise.resolve(false),
        get status() { return Promise.reject(new WorkflowRunNotFoundError(id)); },
      };
    },
    async resumeHook(token) {
      throw new Error("Admission is still materializing");
    },
    async getHookByToken(token) {
      const hook = this.hooks.get(token);
      if (!hook) throw new HookNotFoundError(token);
      return { token, ...hook };
    },
  });
});

const base = "http://localhost:3000";
const open = (options = {}) => createShoppingSmokeClient({ base, fetchImpl: routeFetch, ...options });
const user = (id = "original", text = "Find mugs") => ({ id, role: "user", parts: [{ type: "text", text }] });
const submission = ({ id, revision }, message = user()) => ({ id, expectedRevision: revision, message });
const streamPath = (id, runId, cursor = 0) => `/api/chat/${runId}/stream?id=${id}&startIndex=${cursor}`;
async function chunks(response) {
  checkStream(response);
  const result = [];
  for await (const part of parseJsonEventStream({ stream: response.body, schema: uiMessageChunkSchema })) {
    assert.ok(part.success);
    result.push(part.value);
  }
  return result;
}

test("normalized NextRequest accepts loopback names and rejects foreign or malformed origins before starting work", async () => {
  for (const origin of [base, "http://127.0.0.1:3000", "http://[::1]:3000"]) {
    const client = await open({ base: origin });
    const answer = await client.send("Hello");
    assert.equal(client.chat.error, undefined);
    assert.ok(answer.parts.some(part => part.type === "text" && part.text === "A useful answer"));
  }
  const client = await open();
  const before = runtime.starts.length;
  for (const origin of ["https://example.com", "http://localhost:3001", "https://localhost:3000", "null", "bad origin"]) {
    const response = await client.request("/api/chat", {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(submission(client.initial)),
    });
    assert.equal(response.status, 403);
  }
  assert.equal(runtime.starts.length, before);
});

test("sessions, submissions and run streams reject missing, wrong and unknown credentials before workflow access", async () => {
  const owner = await open();
  const other = await open();
  const { id } = owner.initial;
  const response = await owner.post(submission(owner.initial));
  const runId = checkStream(response);
  await chunks(response);
  const before = runtime.lookups.length;
  const unknown = crypto.randomUUID();
  for (const [target, cookie] of [[id], [id, `shopping_session=${id}.${"0".repeat(64)}`], [unknown, `shopping_session=${unknown}.${"0".repeat(64)}`]]) {
    const headers = cookie ? { cookie } : {};
    const get = path => routeFetch(base + path, { headers });
    assert.equal((await get(`/api/chat/session?id=${target}`)).status, 404);
    assert.equal((await get(streamPath(target, runId))).status, 404);
    const denied = await routeFetch(base + "/api/chat", {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(submission({ id: target, revision: 0 })),
    });
    assert.equal(denied.status, 404);
  }
  assert.equal((await other.request(`/api/chat/session?id=${id}`)).status, 404);
  assert.equal((await other.post(submission(owner.initial))).status, 404);
  assert.equal((await other.request(streamPath(id, runId))).status, 404);
  assert.equal((await other.request(streamPath(other.initial.id, runId))).status, 404);
  assert.equal((await owner.request(streamPath(id, "unknown"))).status, 404);
  assert.equal((await owner.request(`/api/chat/${runId}/stream`)).status, 404);
  for (const cursor of ["", "-1", "1.5", "2e1", "9007199254740992"]) {
    assert.equal((await owner.request(streamPath(id, runId, cursor))).status, 400);
  }
  assert.equal(runtime.lookups.length, before);
  assert.equal(runtime.starts.length, 1);
  await owner.load();
  runtime.runs.get(runId).exists = Promise.resolve(false);
  assert.equal((await owner.request(streamPath(id, runId))).status, 404);
});

test("untrusted history, non-user content and invalid revisions never reach admission", async () => {
  const client = await open();
  const body = submission(client.initial);
  for (const invalid of [
    { ...body, messages: [user()] }, { ...body, expectedRevision: -1 }, { ...body, expectedRevision: 0.5 },
    { ...body, message: { ...user(), role: "assistant" } },
    { ...body, message: { ...user(), parts: [{ type: "tool-searchProducts" }] } },
    { ...body, message: user("blank", "   ") },
  ]) assert.equal((await client.post(invalid)).status, 400);
  assert.equal(runtime.starts.length, 0);
  assert.deepEqual(await client.load(), client.initial);
});

test("an unavailable session store rejects reads and reservations without starting or looking up any run", async () => {
  const client = await open();
  for (const op of ["read", "reserve"]) {
    runtime.outage = op;
    const response = await client.post(submission(client.initial));
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /internal storage error/);
  }
  runtime.outage = "create";
  await assert.rejects(open(), { status: 503 });
  assert.equal(runtime.starts.length, 0);
  assert.equal(runtime.lookups.length, 0);
  assert.deepEqual(await client.load(), client.initial);
});

test("simultaneous retries share a single admission and assistant, even after completion", { timeout: 5000 }, async () => {
  runtime.hold = true;
  const client = await open();
  const body = submission(client.initial);
  const [a, b] = await Promise.all([client.post(body), client.post(body)]);
  const runId = checkStream(a);
  assert.equal(checkStream(b), runId);
  assert.equal(a.headers.get("x-shopping-revision"), "1");
  assert.equal(b.headers.get("x-shopping-revision"), "1");
  const active = await client.load();
  assert.deepEqual(active.messages, [body.message]);
  assert.equal(active.activeTurn.messageId, body.message.id);
  assert.equal(active.activeTurn.runId, runId);
  const { assistantId } = active.activeTurn;
  assert.ok(assistantId);
  assert.equal(runtime.runs.size, 1);
  assert.equal(new Set(runtime.starts.map(s => s.hook.token)).size, 1);
  for (const { hook, context, history } of runtime.starts) {
    assert.equal(hook.minRetention, "2 days");
    assert.match(hook.token, /^shopping:[a-f0-9]{64}$/);
    assert.equal(context.assistantId, assistantId);
    assert.deepEqual(history, [body.message]);
  }
  const changed = submission(client.initial, user(body.message.id, "Different text"));
  assert.equal((await client.post(changed)).status, 409);
  runtime.runs.get(runId).end();
  const original = await chunks(a);
  assert.deepEqual(await chunks(b), original);
  assert.equal(original[0].messageId, assistantId);
  const saved = await client.load();
  const retry = await client.post(body);
  assert.equal(checkStream(retry), runId);
  assert.deepEqual(await chunks(retry), original);
  assert.equal((await client.post(changed)).status, 409);
  assert.deepEqual(await client.load(), saved);
  assert.equal(runtime.runs.size, 1);
});

test("concurrent different turns have one winner, then only the canonical revision and history can advance", async () => {
  runtime.hold = true;
  const client = await open();
  const tabs = [submission(client.initial, user("a")), submission(await client.load(), user("b"))];
  const responses = await Promise.all(tabs.map(body => client.post(body)));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const winningIndex = responses.findIndex(r => r.ok);
  const winner = responses[winningIndex];
  const loser = tabs[1 - winningIndex];
  const active = await client.load();
  assert.deepEqual(active.messages, [tabs[winningIndex].message]);
  assert.equal((await client.post(submission(active, loser.message))).status, 409);
  runtime.runs.get(checkStream(winner)).end();
  await chunks(winner);
  const saved = await client.load();
  assert.equal(saved.revision, 2);
  assert.equal((await client.post(loser)).status, 409);
  assert.equal((await client.post(submission(saved, user(saved.messages[1].id)))).status, 409);
  assert.equal(runtime.starts.length, 1);
  runtime.hold = false;
  await chunks(await client.post(submission(saved, loser.message)));
  assert.deepEqual(runtime.starts[1].history, [...saved.messages, loser.message]);
  assert.notEqual(runtime.starts[0].hook.token, runtime.starts[1].hook.token);
  assert.equal((await client.load()).revision, 4);
});

test("an ambiguous start or failed attachment recovers the admitted run using its original hook", async () => {
  runtime.lostReply = true;
  const first = await open();
  await chunks(await first.post(submission(first.initial)));
  assert.equal((await first.load()).revision, 2);

  runtime.lostReply = false;
  runtime.hold = true;
  runtime.outage = "attach";
  const second = await open();
  assert.equal((await second.post(submission(second.initial))).status, 503);
  runtime.outage = undefined;
  const recovered = await second.load();
  assert.equal(runtime.runs.size, 2);
  assert.equal(runtime.starts.length, 3);
  const [other, original, retry] = runtime.starts;
  assert.notEqual(other.hook.token, original.hook.token);
  assert.equal(retry.hook.token, original.hook.token);
  assert.equal(recovered.activeTurn.assistantId, original.context.assistantId);
  const run = runtime.runs.get(recovered.activeTurn.runId);
  assert.equal(run.context.id, second.initial.id);
  run.end();
  assert.equal((await second.load()).revision, 2);
});

for (const state of ["completed", "failed", "cancelled"]) {
  test(`${state} is persisted once when workflow finalization and session reads race`, async () => {
    runtime.hold = true;
    const client = await open();
    const response = await client.post(submission(client.initial));
    const runId = checkStream(response);
    const run = runtime.runs.get(runId);
    const { assistantId } = run.context;
    run.end(state);
    const [wire] = await Promise.all([
      chunks(response), client.load(), client.load(),
      finalizeShoppingTurn({ ...run.context, runId }, state !== "completed"),
    ]);
    assert.equal(wire.filter(c => c.type === "error").length, state === "completed" ? 0 : 1);
    assert.doesNotMatch(JSON.stringify(wire), /internal workflow error/);
    const saved = await client.load();
    assert.equal(saved.revision, 2);
    assert.equal(saved.activeTurn, undefined);
    assert.deepEqual(saved.messages.map(m => [m.role, m.id]), [["user", "original"], ["assistant", assistantId]]);
    assert.equal(saved.messages[1].parts.filter(p => p.type === "tool-searchProducts").length, 1);
    assert.ok(saved.messages[1].parts.some(p => p.text === "A useful answer"));
    assert.equal(saved.lastTurnState, state === "completed" ? "completed" : "failed");
    assert.deepEqual(await client.load(), saved);
  });
}

test("a failed workflow without EOF saves its last lookup and replays the sanitized error at the UI cursor", { timeout: 2000 }, async () => {
  runtime.parts = raw.slice(0, 6);
  runtime.hold = runtime.openTail = true;
  const client = await open();
  const response = await client.post(submission(client.initial));
  const runId = checkStream(response);
  runtime.runs.get(runId).end("failed");
  const all = await chunks(response);
  assert.deepEqual(all.map(c => c.type), [
    "start", "start-step", "tool-input-available", "tool-output-available", "finish-step", "error", "finish",
  ]);
  assert.doesNotMatch(JSON.stringify(all), /internal workflow error|private reasoning/);
  const replay = await client.request(streamPath(client.initial.id, runId, 5));
  assert.deepEqual(await chunks(replay), all.slice(5));
  const saved = await client.load();
  assert.equal(saved.lastTurnState, "failed");
  assert.equal(saved.messages[1].id, all[0].messageId);
  const lookup = saved.messages[1].parts.find(p => p.toolCallId === tool.toolCallId);
  assert.equal(lookup.state, "output-available");
  assert.deepEqual(lookup.output.products, []);
});

test("every resume cursor slices transformed SSE chunks, always replaying raw parts from zero", async () => {
  const client = await open();
  const response = await client.post(submission(client.initial));
  const runId = checkStream(response);
  const all = await chunks(response);
  assert.deepEqual(all.map(c => c.type), [
    "start", "start-step", "tool-input-available", "tool-output-available",
    "text-start", "text-delta", "text-delta", "text-end", "finish-step", "finish",
  ]);
  assert.equal(all[0].messageId, runtime.runs.get(runId).context.assistantId);
  assert.equal(all[6].delta, "answer");
  assert.equal(raw[6].type, "model-call-end");
  assert.doesNotMatch(JSON.stringify(all), /private reasoning/);
  runtime.offsets.length = 0;
  for (let cursor = 0; cursor <= all.length + 1; cursor++) {
    const replay = await client.request(streamPath(client.initial.id, runId, cursor));
    assert.equal(checkStream(replay), runId);
    assert.deepEqual(await chunks(replay), all.slice(cursor), `UI cursor ${cursor}`);
  }
  assert.deepEqual(runtime.offsets, Array(all.length + 2).fill(0));
});

test("WorkflowChatTransport resumes a cut POST at the precise UI cursor, then sends canonical history", async () => {
  let cut = false;
  const client = await open({ fetchImpl: async (url, init) => {
    const response = await routeFetch(url, init);
    if (cut || new URL(url).pathname !== "/api/chat") return response;
    const body = response.body.pipeThrough(new TransformStream({
      transform(bytes, controller) {
        controller.enqueue(bytes);
        if (new TextDecoder().decode(bytes).includes('"type":"text-delta"')) {
          cut = true;
          controller.terminate();
        }
      },
    }));
    return new Response(body, { headers: response.headers });
  } });
  const answer = await client.send("Find mugs");
  assert.ok(cut);
  assert.deepEqual(client.resumes, [{ runId: client.runs[0], startIndex: "6" }]);
  assert.deepEqual(answer.parts.filter(p => p.type === "text").map(p => p.text), ["A useful answer"]);
  assert.equal(answer.parts.filter(p => p.type === "tool-searchProducts").length, 1);
  const saved = await client.load();
  await client.send("What about hats?");
  assert.deepEqual(runtime.starts[1].history.slice(0, 2), saved.messages);
  assert.equal(runtime.starts[1].history[2].parts[0].text, "What about hats?");
  assert.equal(client.runs.length, 2);
});

test("fresh Chat and a partial assistant both resumeStream from zero without duplicate messages or lookups", { timeout: 5000 }, async () => {
  runtime.hold = true;
  const client = await open();
  const response = await client.post(submission(client.initial));
  const runId = checkStream(response);
  for await (const part of parseJsonEventStream({ stream: response.body, schema: uiMessageChunkSchema })) {
    assert.ok(part.success);
    if (part.value.type === "text-delta") break;
  }
  const active = await client.load();
  assert.equal(active.activeTurn.runId, runId);
  const { assistantId } = active.activeTurn;
  const { chat } = client.createChat(active);
  runtime.runs.get(runId).end();
  await chat.resumeStream();
  assert.equal(chat.error, undefined);
  const saved = await client.load();
  assert.deepEqual(saved.messages.map(m => m.id), ["original", assistantId]);
  assert.deepEqual(JSON.parse(JSON.stringify(chat.messages)), saved.messages);
  chat.messages = [user(), { id: assistantId, role: "assistant", parts: [
    { type: "tool-searchProducts", toolCallId: "lookup", state: "input-available", input: tool.input },
    { type: "text", text: "A useful ", state: "streaming" },
  ] }];
  await chat.resumeStream();
  assert.equal(chat.error, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(chat.messages)), saved.messages);
  assert.deepEqual(client.resumes, Array(2).fill({ runId, startIndex: "0" }));
  assert.equal(runtime.starts.length, 1);
});

for (const kind of ["text", "tool"]) {
  test(`the ${kind} recovery smoke uses only the original run across disconnect and reload`, { timeout: 5000 }, async () => {
    runtime.hold = true;
    runtime.parts = kind === "text" ? raw.slice(7) : raw.map(part => part.type === "tool-result"
      ? { ...part, output: { ...part.output, products: [{ id: "a" }, { id: "b" }] } }
      : part);
    await checkRecovery(kind, { base, fetchImpl: async (url, init) => {
      const response = await routeFetch(url, init);
      if (new URL(url).pathname.endsWith("/stream") && response.ok) {
        runtime.runs.get(checkStream(response)).end();
      }
      return response;
    } });
    assert.equal(runtime.runs.size, 1);
    assert.equal(runtime.starts.length, 1);
  });
}

test("truncated persisted output rejects successful finalization before writing completed history", async () => {
  runtime.hold = true;
  const client = await open();
  const response = await client.post(submission(client.initial));
  const runId = checkStream(response);
  await response.body.cancel();
  const run = runtime.runs.get(runId);
  const original = run.getReadable;
  run.getReadable = () => {
    const stream = ReadableStream.from(raw.slice(7, 11));
    // The persisted tail promises another chunk that storage failed to return.
    stream.getTailIndex = async () => 4;
    return stream;
  };
  await assert.rejects(finalizeShoppingTurn({ ...run.context, runId }, false), /could not be saved/);
  const session = await client.load();
  assert.equal(session.messages.length, 1);
  assert.equal(session.activeTurn.runId, runId);
  run.getReadable = original;
  run.end();
});

test("failed-turn finalization retries storage errors and preserves completed tool results", async () => {
  runtime.hold = true;
  runtime.parts = [...raw.slice(0, 7), { type: "error", error: new Error("private model failure") }];
  const client = await open();
  const response = await client.post(submission(client.initial));
  const runId = checkStream(response);
  await response.body.cancel();
  const run = runtime.runs.get(runId);
  const original = run.getReadable;
  run.getReadable = options => {
    const stream = original(options);
    stream.getTailIndex = async () => { throw new Error("transient tail lookup failure"); };
    return stream;
  };
  await assert.rejects(finalizeShoppingTurn({ ...run.context, runId }, true), /could not be saved/);
  assert.equal((await client.load()).messages.length, 1);
  run.getReadable = original;
  await finalizeShoppingTurn({ ...run.context, runId }, true);
  const saved = await client.load();
  assert.equal(saved.lastTurnState, "failed");
  assert.equal(saved.activeTurn, undefined);
  assert.ok(saved.messages[1].parts.some(part => part.type === "tool-searchProducts" && part.state === "output-available"));
  run.end("failed");
});

test("text-end before a model error preserves the completed lookup alone for follow-up", async () => {
  runtime.hold = true;
  runtime.parts = [...raw.slice(0, -1), { type: "error", error: new Error("model failure") }];
  const client = await open();
  const response = await client.post(submission(client.initial));
  const run = runtime.runs.get(checkStream(response));
  run.end("failed");
  await chunks(response);
  const saved = await client.load();
  assert.equal(saved.lastTurnState, "failed");
  assert.equal(saved.messages[1].parts.find(p => p.type === "text").state, "streaming");
  runtime.hold = false;
  runtime.parts = raw;
  await chunks(await client.post(submission(saved, user("next"))));
  const previous = runtime.starts[1].history[1];
  assert.ok(previous.parts.some(p => p.toolCallId === "lookup" && p.state === "output-available"));
  assert.ok(!previous.parts.some(p => p.type === "text" || p.type === "reasoning"));
});

test("legacy failed answers with done text stay out of follow-ups even after another success", async () => {
  const client = await open();
  await client.send("Find mugs");
  const record = [...store.values()][0];
  const legacy = JSON.parse(record.messages[1]);
  assert.equal(legacy.parts.find(p => p.type === "text").state, "done");
  Object.values(record.turns)[0].state = record.lastTurnState = "failed";
  await chunks(await client.post(submission(await client.load(), user("next"))));
  await chunks(await client.post(submission(await client.load(), user("third"))));
  const history = runtime.starts[2].history;
  assert.equal(history[1].id, legacy.id);
  assert.ok(history[1].parts.some(p => p.toolCallId === "lookup" && p.state === "output-available"));
  assert.ok(!history[1].parts.some(p => p.type === "text"));
  assert.ok(history[3].parts.some(p => p.type === "text" && p.text === "A useful answer"));
});

test("an assistant ID collision is rejected without reserving another turn", async () => {
  const client = await open();
  await client.send("Find mugs");
  const saved = await client.load();
  assert.equal((await client.post(submission(saved, user(saved.messages[1].id)))).status, 409);
  assert.deepEqual(await client.load(), saved);
});

test("an expired owned session requires an explicit new chat", async () => {
  const client = await open();
  store.clear();
  const restore = await client.request("/api/chat/session", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(restore.status, 404);
  const reset = await client.request("/api/chat/session", { method: "POST", headers: { "content-type": "application/json" }, body: '{"reset":true}' });
  assert.equal(reset.status, 200);
  assert.notEqual((await reset.json()).id, client.initial.id);
  assert.equal(runtime.starts.length, 0);
});


test("recovery requeues an admitted stale pending owner with the same token", async () => {
  runtime.hold = true;
  const client = await open();
  const original = runtime.start.bind(runtime);
  runtime.start = async (...args) => {
    const run = await original(...args);
    run.state = "pending";
    run.createdAt = Promise.resolve(new Date(Date.now() - 120000));
    throw new WorkflowStartError(run.runId, "queue", new Error("queue unavailable"));
  };
  const response = await client.post(submission(client.initial));
  const runId = checkStream(response);
  await response.body.cancel();
  runtime.resumeHook = async hook => {
    runtime.runs.get(hook.runId).state = "running";
    return hook;
  };
  await client.load();
  await client.load();
  assert.equal(runtime.starts.length, 1);
  assert.equal(new Set(runtime.starts.map(s => s.hook.token)).size, 1);
  assert.equal(runtime.runs.size, 1);
  assert.equal(runtime.runs.get(runId).state, "running");
  runtime.runs.get(runId).end();
});

test("an unmaterialized candidate stays retryable and is never attached as an expired run", async () => {
  const client = await open();
  const original = runtime.start.bind(runtime);
  runtime.start = async (flow, args, { hook }) => {
    runtime.hooks.set(hook.token, { runId: "candidate" });
    throw new HookConflictError(hook.token, "candidate", { kind: "start" });
  };
  assert.equal((await client.post(submission(client.initial))).status, 503);
  assert.equal((await client.request(`/api/chat/session?id=${client.initial.id}`)).status, 503);
  const record = [...store.values()][0];
  assert.equal(record.turns.original.runId, undefined);
  runtime.resumeHook = async token => {
    runtime.hooks.delete(token);
    throw new HookNotFoundError(token);
  };
  runtime.start = original;
  const restored = await client.load();
  assert.equal(restored.activeTurn, undefined);
  assert.equal(restored.messages.length, 2);
  assert.equal(runtime.runs.size, 1);
});

test("failed unknown tool history permits follow-ups while invalid history cannot reserve a turn", async () => {
  const client = await open();
  await client.send("Find mugs");
  const record = [...store.values()][0];
  const previous = JSON.parse(record.messages[1]);
  previous.parts.unshift({ type: "dynamic-tool", toolName: "unknownCatalogTool", toolCallId: "bad", state: "output-error", input: {}, errorText: "private" });
  previous.parts.unshift({ type: "tool-unknownCatalogTool", toolCallId: "streamed-bad", state: "output-error", input: {}, errorText: "private" });
  record.messages[1] = JSON.stringify(previous);
  const saved = await client.load();
  await chunks(await client.post(submission(saved, user("next"))));
  assert.equal(runtime.starts.length, 2);
  assert.ok(!runtime.starts[1].history[1].parts.some(p => p.type === "dynamic-tool"));
  assert.ok(!runtime.starts[1].history[1].parts.some(p => p.type === "tool-unknownCatalogTool"));
  assert.ok(runtime.starts[1].history[1].parts.some(p => p.type === "tool-searchProducts" && p.state === "output-available"));
  const invalid = JSON.parse(record.messages[1]);
  invalid.parts.push({ type: "file", url: "https://invalid.example/", mediaType: "text/plain" });
  record.messages[1] = JSON.stringify(invalid);
  const before = await client.load();
  for (const id of ["invalid", "constructor", "__proto__"]) {
    assert.equal((await client.post(submission(before, user(id)))).status, 400);
  }
  const after = await client.load();
  assert.equal(after.activeTurn, undefined);
  assert.equal(after.revision, before.revision);
});

test("automatic stream reconnect requeues the same stale pending owner", async () => {
  runtime.hold = true;
  const client = await open();
  const original = runtime.start.bind(runtime);
  runtime.start = async (...args) => {
    const run = await original(...args);
    run.state = "pending";
    run.createdAt = Promise.resolve(new Date(Date.now() - 120000));
    throw new WorkflowStartError(run.runId, "queue", new Error("queue unavailable"));
  };
  const response = await client.post(submission(client.initial));
  const runId = checkStream(response);
  await response.body.cancel();
  runtime.resumeHook = async hook => {
    runtime.runs.get(hook.runId).state = "running";
    return hook;
  };
  const replay = await client.request(streamPath(client.initial.id, runId, 2));
  checkStream(replay, runId);
  await replay.body.cancel();
  assert.equal(runtime.starts.length, 1);
  assert.equal(runtime.runs.size, 1);
  assert.equal(runtime.runs.get(runId).state, "running");
  runtime.runs.get(runId).end();
});

for (const legacy of [false, true]) {
  test(`a missing attached ${legacy ? "legacy candidate" : "confirmed run"} requires New chat without another admission`, async () => {
    runtime.hold = true;
    const client = await open();
    const response = await client.post(submission(client.initial));
    const runId = checkStream(response);
    await response.body.cancel();
    const run = runtime.runs.get(runId);
    const turn = [...store.values()][0].turns.original;
    if (legacy) turn.state = "starting";
    runtime.runs.delete(runId);
    runtime.hooks.clear();
    const starts = runtime.starts.length;
    assert.equal((await client.request(`/api/chat/session?id=${client.initial.id}`)).status, 404);
    assert.equal((await client.request(streamPath(client.initial.id, runId))).status, 404);
    assert.equal((await client.post(submission(client.initial))).status, 404);
    assert.equal(runtime.starts.length, starts);
    assert.equal(turn.runId, runId);
    run.end();
  });
}

for (const resumed of [false, true]) {
  test(`an open ${resumed ? "resumed" : "initial"} stream wakes its young pending owner after one minute`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    runtime.hold = runtime.openTail = true;
    runtime.parts = [];
    const client = await open();
    const original = runtime.start.bind(runtime);
    runtime.start = async (...args) => {
      const run = await original(...args);
      run.state = "pending";
      throw new WorkflowStartError(run.runId, "queue", new Error("queue unavailable"));
    };
    let response = await client.post(submission(client.initial));
    const runId = checkStream(response);
    const run = runtime.runs.get(runId);
    const token = runtime.starts[0].hook.token;
    const wakes = [];
    runtime.resumeHook = async hook => {
      assert.equal(hook.token, token);
      assert.equal(hook.runId, runId);
      wakes.push(Date.now());
      return hook;
    };
    const advance = async milliseconds => {
      t.mock.timers.tick(milliseconds);
      for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
    };
    if (resumed) {
      await response.body.cancel();
      await advance(5000);
      response = await client.request(streamPath(client.initial.id, runId));
    }
    await advance(resumed ? 50000 : 55000);
    assert.equal(wakes.length, 0);
    await advance(5000);
    assert.equal(wakes.length, 1);
    await advance(55000);
    assert.equal(wakes.length, 1);
    await advance(5000);
    assert.equal(wakes.length, 2);
    assert.ok(wakes[1] - wakes[0] >= 60000);
    assert.equal(runtime.starts.length, 1);
    await response.body.cancel();
    await advance(0);
    await advance(120000);
    assert.equal(wakes.length, 2);
    assert.equal(run.state, "pending");
    run.end();
  });
}

for (const failAt of [1, 2]) {
  test(`a missing attached run at status lookup ${failAt} returns an expired conversation`, async () => {
    runtime.hold = true;
    const client = await open();
    const response = await client.post(submission(client.initial));
    const runId = checkStream(response);
    await response.body.cancel();
    await new Promise(resolve => setImmediate(resolve));
    const run = runtime.runs.get(runId);
    let reads = 0;
    Object.defineProperty(run, "status", { get() {
      return ++reads === failAt ? Promise.reject(new WorkflowRunNotFoundError(runId)) : Promise.resolve("running");
    } });
    assert.equal((await client.request(`/api/chat/session?id=${client.initial.id}`)).status, 404);
    if (failAt === 1) {
      reads = 0;
      assert.equal((await client.request(streamPath(client.initial.id, runId))).status, 404);
    }
    assert.equal(runtime.starts.length, 1);
    run.end();
  });
}

for (const leave of ["disconnect", "abort", "overflow"]) {
  test(`response completion monitoring stops on ${leave} without starting SDK return-value polling`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    runtime.hold = true;
    if (leave === "overflow") runtime.parts = Array(100001).fill({ type: "commit-step", commitAttemptId: "padding" });
    const client = await open();
    const original = runtime.start.bind(runtime);
    let completionPolls = 0;
    let statusReads = 0;
    runtime.start = async (...args) => {
      const run = await original(...args);
      const promise = run.returnValue;
      Object.defineProperty(run, "returnValue", { get() { completionPolls++; return promise; } });
      Object.defineProperty(run, "status", { get() { statusReads++; return Promise.resolve(run.state); } });
      return run;
    };
    const connection = new AbortController();
    const response = await client.post(submission(client.initial), connection.signal);
    assert.equal(completionPolls, 0);
    if (leave === "disconnect") await response.body.cancel();
    else if (leave === "abort") connection.abort();
    else assert.ok((await chunks(response)).some(chunk => chunk.type === "error"));
    for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
    const reads = statusReads;
    t.mock.timers.tick(10000);
    for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(statusReads, reads);
    runtime.runs.get(checkStream(response)).end();
  });
}

test("duplicate submissions and concurrent readers share one pending wake per minute", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  runtime.hold = true;
  const client = await open();
  const body = submission(client.initial);
  const response = await client.post(body);
  const runId = checkStream(response);
  await response.body.cancel();
  await new Promise(resolve => setImmediate(resolve));
  const run = runtime.runs.get(runId);
  run.state = "pending";
  run.createdAt = Promise.resolve(new Date(Date.now() - 120000));
  let wakes = 0;
  runtime.resumeHook = async hook => { wakes++; return hook; };
  const duplicate = await client.post(body);
  assert.equal(checkStream(duplicate), runId);
  await duplicate.body.cancel();
  assert.equal(wakes, 1);
  await client.load();
  const readers = await Promise.all(Array.from({ length: 8 }, () => client.request(streamPath(client.initial.id, runId))));
  for (const reader of readers) await reader.body.cancel();
  assert.equal(wakes, 1);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(60000);
  await client.load();
  assert.equal(wakes, 2);
  assert.equal(runtime.starts.length, 1);
  run.end();
});

test("a POST aborted during admission attaches the owner without starting a response watchdog", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  runtime.hold = true;
  const client = await open();
  const connection = new AbortController();
  const original = runtime.start.bind(runtime);
  let polls = 0;
  runtime.start = async (...args) => {
    const run = await original(...args);
    run.state = "pending";
    const promise = run.returnValue;
    Object.defineProperty(run, "returnValue", { get() { polls++; return promise; } });
    connection.abort();
    return run;
  };
  const response = await client.post(submission(client.initial), connection.signal);
  const runId = checkStream(response);
  assert.equal([...store.values()][0].turns.original.runId, runId);
  assert.equal(polls, 0);
  assert.equal(runtime.offsets.length, 0);
  const lookups = runtime.lookups.length;
  t.mock.timers.tick(120000);
  for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.lookups.length, lookups);
  await response.body.cancel();
  runtime.runs.get(runId).end();
});

test("cancelling a reader retains its in-flight pending wake through the route lifetime", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  runtime.hold = runtime.openTail = true;
  runtime.parts = [];
  const client = await open();
  const response = await client.post(submission(client.initial));
  const callbacks = runtime.afterCallbacks;
  const run = runtime.runs.get(checkStream(response));
  run.state = "pending";
  const gate = Promise.withResolvers();
  let wakes = 0;
  runtime.resumeHook = async hook => { wakes++; await gate.promise; return hook; };
  t.mock.timers.tick(60000);
  for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(wakes, 1);
  let settled = false;
  const retained = Promise.all(callbacks.map(callback => callback())).then(() => { settled = true; });
  await response.body.cancel();
  for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  gate.resolve();
  await retained;
  assert.equal(settled, true);
  t.mock.timers.tick(120000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wakes, 1);
  run.end();
});

test("a pending watchdog stops checking once the original owner runs, while its response continues", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  runtime.hold = true;
  const client = await open();
  const response = await client.post(submission(client.initial));
  const runId = checkStream(response);
  const run = runtime.runs.get(runId);
  run.state = "pending";
  t.mock.timers.tick(5000);
  await new Promise(resolve => setImmediate(resolve));
  run.state = "running";
  t.mock.timers.tick(5000);
  await new Promise(resolve => setImmediate(resolve));
  const lookups = runtime.lookups.length;
  t.mock.timers.tick(120000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.lookups.length, lookups);
  run.end();
  t.mock.timers.tick(1000);
  const wire = await chunks(response);
  assert.ok(wire.some(chunk => chunk.type === "text-delta"));
  assert.equal(wire.at(-1).type, "finish");
  assert.equal(wire.some(chunk => chunk.type === "error"), false);
});

for (const [name, unfinished] of [
  ["unknown streamed input", [{ type: "tool-input-start", id: "interrupted", toolName: "unknownCatalogTool" }, { type: "tool-input-delta", id: "interrupted", delta: '{"product' }]],
  ["known streamed input", [{ type: "tool-input-start", id: "interrupted", toolName: "getProductDetails" }, { type: "tool-input-delta", id: "interrupted", delta: '{"product' }]],
  ["known input without a result", [{ type: "tool-call", toolCallId: "interrupted", toolName: "getProductDetails", input: { productId: "mug_001" } }]],
]) {
  test(`an interrupted ${name} cannot poison the next model invocation`, async () => {
    runtime.parts = [...unfinished, { type: "error", error: new Error("private failure") }];
    runtime.hold = true;
    const client = await open();
    const response = await client.post(submission(client.initial));
    const runId = checkStream(response);
    runtime.runs.get(runId).end("failed");
    await chunks(response);
    const saved = await client.load();
    assert.equal(saved.lastTurnState, "failed");
    assert.ok(saved.messages[1].parts.some(part => part.state === "input-streaming" || part.state === "input-available"));
    runtime.parts = raw;
    runtime.hold = false;
    await chunks(await client.post(submission(saved, user("after-interruption"))));
    assert.equal(runtime.runs.size, 2);
    assert.ok(!runtime.starts[1].history.flatMap(message => message.parts).some(part => part.toolCallId === "interrupted"));
  });
}

test("successful unknown tool results still fail validation before reservation", async () => {
  const client = await open();
  await client.send("Find mugs");
  const record = [...store.values()][0];
  const original = JSON.parse(record.messages[1]);
  const saved = await client.load();
  for (const type of ["dynamic-tool", "tool-unknownCatalogTool"]) {
    record.messages[1] = JSON.stringify({ ...original, parts: [...original.parts, {
      type, toolName: "unknownCatalogTool", toolCallId: "untrusted-success", state: "output-available", input: {}, output: { success: true },
    }] });
    assert.equal((await client.post(submission(saved, user("must-not-reserve")))).status, 400);
    assert.equal(record.activeMessageId, undefined);
    assert.equal(record.revision, saved.revision);
  }
  assert.equal(runtime.starts.length, 1);
});


test("legacy invalid reservations without an admitted owner release the active slot atomically", async () => {
  const client = await open();
  const record = [...store.values()][0];
  const message = user("legacy");
  record.messages = [JSON.stringify({ id: "invalid", role: "assistant", parts: [{ type: "file", url: "https://invalid.example", mediaType: "text/plain" }] }), JSON.stringify(message)];
  record.turns.legacy = { messageId: "legacy", assistantId: "legacy-assistant", fingerprint: "old", historyCount: 2, state: "starting" };
  record.activeMessageId = "legacy";
  record.revision = 1;
  const recovered = await client.load();
  assert.equal(recovered.activeTurn, undefined);
  assert.equal(recovered.lastTurnState, "failed");
  assert.equal(recovered.revision, 2);
  assert.deepEqual(await client.load(), recovered);
  assert.equal(runtime.starts.length, 0);
});

test("unfinished assistant text stays visibly interrupted but is omitted from later model context", async () => {
  runtime.hold = true;
  runtime.parts = raw.slice(0, 9);
  const client = await open();
  const response = await client.post(submission(client.initial));
  const runId = checkStream(response);
  runtime.runs.get(runId).end("failed");
  await chunks(response);
  const interrupted = await client.load();
  const assistant = interrupted.messages[1];
  assert.ok(assistant.parts.some(part => part.type === "text" && part.state === "streaming"));
  assert.deepEqual(interrupted.interruptedAssistantIds, [assistant.id]);
  runtime.parts = raw;
  runtime.hold = false;
  await chunks(await client.post(submission(interrupted, user("followup"))));
  const context = runtime.starts[1].history;
  assert.ok(!context.flatMap(message => message.parts).some(part => part.type === "text" && part.text === "A useful "));
  assert.ok(context.flatMap(message => message.parts).some(part => part.type === "tool-searchProducts" && part.state === "output-available"));
  const later = await client.load();
  assert.equal(later.lastTurnState, "completed");
  assert.deepEqual(later.interruptedAssistantIds, [assistant.id]);
  assert.deepEqual(later.messages[1], assistant);
  assert.deepEqual(await client.load(), later);
});

for (const otherActive of [false, true]) {
  test(`a failed unadmitted legacy turn cannot restart ${otherActive ? "beside an active turn" : "after release"}`, async () => {
    runtime.hold = true;
    const client = await open();
    const record = [...store.values()][0];
    const legacy = user("legacy-failed");
    record.messages = [JSON.stringify(legacy)];
    record.turns[legacy.id] = { messageId: legacy.id, assistantId: "legacy-assistant", fingerprint: hash(JSON.stringify(legacy)), historyCount: 1, state: "failed" };
    record.revision = 2;
    record.lastTurnState = "failed";
    let response;
    if (otherActive) response = await client.post(submission(await client.load(), user("other-active")));
    const starts = runtime.starts.length;
    const duplicate = await client.post(submission({ ...client.initial, revision: 0 }, legacy));
    assert.equal(duplicate.status, 409);
    assert.equal(runtime.starts.length, starts);
    assert.equal(record.turns[legacy.id].runId, undefined);
    assert.equal(record.turns[legacy.id].state, "failed");
    if (response) {
      assert.equal(record.activeMessageId, "other-active");
      await response.body.cancel();
      runtime.runs.get(checkStream(response)).end();
    }
  });
}

for (const resumed of [false, true]) {
  test(`the first pending wake is not inferred from ${resumed ? "crossing the threshold during setup" : "a slow initial admission"}`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    runtime.hold = runtime.openTail = true;
    runtime.parts = [];
    const client = await open();
    const original = runtime.start.bind(runtime);
    let wakes = 0;
    runtime.resumeHook = async hook => { wakes++; return hook; };
    runtime.start = async (...args) => {
      const run = await original(...args);
      run.state = "pending";
      if (!resumed) run.createdAt = Promise.resolve(new Date(Date.now() - 120000));
      throw new WorkflowStartError(run.runId, "queue", new Error("queue unavailable"));
    };
    let response = await client.post(submission(client.initial));
    const runId = checkStream(response);
    const run = runtime.runs.get(runId);
    if (resumed) {
      await response.body.cancel();
      await new Promise(resolve => setImmediate(resolve));
      run.createdAt = Promise.resolve(new Date(Date.now() - 59999));
      const readable = run.getReadable.bind(run);
      run.getReadable = args => { t.mock.timers.tick(2); return readable(args); };
      response = await client.request(streamPath(client.initial.id, runId));
    }
    assert.equal(wakes, 0);
    t.mock.timers.tick(5000);
    for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(wakes, 1);
    assert.equal(runtime.starts.length, 1);
    await response.body.cancel();
    run.end();
  });
}

test("HEAD does not open a replay reader or pending watchdog", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const client = await open();
  const lookups = runtime.lookups.length;
  const response = await client.request(streamPath(client.initial.id, "unused"), { method: "HEAD" });
  assert.equal(response.status, 405);
  assert.equal(response.body, null);
  assert.equal(response.headers.get("Allow"), "GET");
  t.mock.timers.tick(120000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.lookups.length, lookups);
  assert.equal(runtime.starts.length, 0);
  assert.equal(runtime.offsets.length, 0);
});

for (const scenario of ["lookup failure", "recent reconnect"]) {
  test(`a pending ${scenario} retries eligibility on the next five-second check`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    runtime.hold = runtime.openTail = true;
    runtime.parts = [];
    const client = await open();
    let response = await client.post(submission(client.initial));
    const runId = checkStream(response);
    const run = runtime.runs.get(runId);
    run.state = "pending";
    let wakes = 0;
    runtime.resumeHook = async hook => { wakes++; return hook; };
    const advance = async milliseconds => {
      t.mock.timers.tick(milliseconds);
      for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
    };
    if (scenario === "lookup failure") {
      const lookup = runtime.getHookByToken.bind(runtime);
      let fail = true;
      runtime.getHookByToken = async token => {
        if (fail) { fail = false; throw new Error("transient hook service failure"); }
        return lookup(token);
      };
      await advance(60000);
      assert.equal(wakes, 0);
      await advance(5000);
      assert.equal(wakes, 1);
    } else {
      await advance(60000);
      assert.equal(wakes, 1);
      await response.body.cancel();
      await advance(0);
      await advance(54000);
      response = await client.request(streamPath(client.initial.id, runId));
      await advance(5000);
      assert.equal(wakes, 1);
      await advance(5000);
      assert.equal(wakes, 2);
    }
    await response.body.cancel();
    run.end();
  });
}
