import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { setImmediate } from "node:timers/promises";
import { parseJsonEventStream, uiMessageChunkSchema } from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { HookConflictError, HookNotFoundError, WorkflowWorldError } from "workflow/errors";

// Real routes, cookie verification, session transitions, history validation,
// Workflow transform and AI SDK wire format. Replace only the I/O boundaries.
const runtime = globalThis.adminRecoveryFixture = {};
const root = new URL("../", import.meta.url);
const source = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "server-only") return source("");
  if (specifier === "next/headers") return source("export function cookies(){throw Error('missing request')}");
  if (specifier === "next/server") return source("export const after = cb => globalThis.adminRecoveryFixture.after.push(cb)");
  if (specifier === "workflow" && context.parentURL === new URL("lib/workflows/admin-chat-flow.ts", root).href) return source(`
    const r = globalThis.adminRecoveryFixture;
    export const getWritable = () => r.modelWritable;
    export const getWorkflowMetadata = () => ({ workflowRunId: r.modelRunId });
  `);
  if (specifier === "ai" && (context.parentURL === new URL("lib/admin-model.ts", root).href || context.parentURL === new URL("lib/model-stream.ts", root).href)) return source(`
    export { APICallError } from ${JSON.stringify(import.meta.resolve("ai"))};
    export const gateway = () => globalThis.adminRecoveryFixture.model;
  `);
  if (specifier === "workflow/api") return source(`
    const r = globalThis.adminRecoveryFixture;
    export const start = (...args) => r.start(...args);
    export const getRun = id => r.getRun(id);
    export const getHookByToken = token => r.getHookByToken(token);
    export const resumeHook = (...args) => r.resumeHook(...args);
  `);
  if (context.parentURL?.startsWith(new URL("lib/", root).href) && /(^|\/)admin-sandbox$/.test(specifier)) return source(`
    const r = globalThis.adminRecoveryFixture;
    function unexpected() { throw new Error("Recovery must not dispatch Sandbox work"); }
    export const executeAdminBash = unexpected;
    export const saveAdminMemory = (...args) => (r.saveMemory ?? unexpected)(...args);
    export const loadAdminMemory = (...args) => (r.loadMemory ?? unexpected)(...args);
    export const stageAdminArtifact = unexpected, getAnalysisResult = unexpected;
    export function listAdminOperationReceipts(context, assistantId) {
      r.receiptReads.push({ context, assistantId });
      if (r.receiptFailure) throw Error("sensitive ledger failure");
      return r.receipts.get(assistantId) ?? [];
    }
  `);
  if (specifier.startsWith("@/lib/")) return { url: new URL(specifier.slice(2) + ".ts", root).href, shortCircuit: true };
  if (context.parentURL?.startsWith(new URL("lib/", root).href) && specifier.startsWith(".") && !specifier.endsWith(".mjs")) {
    return { url: new URL(specifier + ".ts", context.parentURL).href, shortCircuit: true };
  }
  return next(specifier, context);
} });

process.env.KV_REST_API_URL = "https://redis.invalid";
process.env.KV_REST_API_TOKEN = "offline";
process.env.ADMIN_PASSWORD = "offline-admin-fixture";
const auth = await import("../lib/admin-auth.ts");
const sessions = await import("../lib/admin-session.ts");
const { reserveAdminToolOutput, acceptAdminToolInput, recordAdminToolOutput } = await import("../lib/admin-tool-budget.ts");
const { ensureAdminRun } = await import("../lib/admin-runs.ts");
const { finalizeAdminTurn, reconcileAdminOperationParts } = await import("../lib/admin-completion.ts");
const { operationIdFor } = await import("../lib/admin-workspace-store.ts");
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
    if (runtime.authWait) await runtime.authWait.promise;
    if (runtime.authUnavailable) throw Error("sensitive auth failure");
    const result = records.get(target) ?? null;
    if (runtime.onAuthReply) await runtime.onAuthReply(result);
    if (runtime.authReplyWait) await runtime.authReplyWait.promise;
    return Response.json({ result });
  }
  runtime.conversationReads++;
  if (runtime.exchangeWait) await runtime.exchangeWait.promise;
  if (runtime.unavailable) throw Error("sensitive storage detail");
  if (next && runtime.beforeConversationCompare) await runtime.beforeConversationCompare(JSON.parse(next));
  if (next && (records.get(target) ?? "") === previous) {
    if (runtime.dropAttach && JSON.parse(next).turns.ask?.state === "running") throw Error("sensitive storage detail");
    records.set(target, next);
    if (JSON.parse(next).turns.ask?.wake && runtime.onWakeWrite) await runtime.onWakeWrite();
    if (runtime.dropWakeReply && JSON.parse(next).turns.ask?.wake) { runtime.dropWakeReply = false; throw Error("lost wake claim acknowledgement"); }
  }
  return Response.json({ result: records.get(target) ?? "" });
};

let token;
beforeEach(async () => {
  records.clear();
  Object.assign(runtime, {
    receipts: new Map(), receiptReads: [], receiptFailure: false, beforeConversationCompare: undefined,
    saveMemory: undefined, loadMemory: undefined,
    runs: new Map(), hooks: new Map(), starts: [], lookups: [], offsets: [], wakes: [], after: [],
    onWakeWrite: undefined, dropWakeReply: false, authReads: 0, conversationReads: 0, unavailable: false, dropAttach: false, lostReply: false,
    admissionWait: undefined, exchangeWait: undefined, controllers: [], onAuthReply: undefined, authReplyWait: undefined, authWait: undefined, authUnavailable: false, statusWait: undefined,
    state: "completed", parts: raw, open: false, tail: undefined, tailFailure: false, tailWait: undefined, readFailure: false, cancellations: 0,
    async start(flow, [history, context], { hook }) {
      this.starts.push({ flow, history, context, hook });
      if (this.admissionWait) await this.admissionWait.promise;
      if (this.hooks.has(hook.token)) throw new HookConflictError(hook.token, this.hooks.get(hook.token), { kind: "start" });
      const runId = "run-" + (this.runs.size + 1);
      const run = {
        runId, state: this.state, exists: true, createdAt: new Date(), parts: this.parts,
        get status() { return runtime.statusWait?.promise ?? this.state; },
        get returnValue() { throw Error("Polling returnValue leaks readers"); },
        getReadable({ startIndex }) {
          runtime.offsets.push(startIndex);
          const parts = this.parts;
          const stream = new ReadableStream({
            start(controller) {
              runtime.controllers.push(controller);
              for (const part of parts.slice(startIndex)) controller.enqueue(part);
              if (runtime.readFailure) controller.error(Error("sensitive read failure"));
              else if (!runtime.open) controller.close();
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

async function startMemoryTurn(session, ref, revision = 1) {
  runtime.parts = [];
  runtime.state = "failed";
  const reserved = await sessions.reserveAdminTurn(ref, session.revision, user("save-request", "Remember my reporting period."));
  const run = await ensureAdminRun(reserved, reserved.turns["save-request"]);
  const context = { ...runtime.starts.at(-1).context, runId: run.runId };
  const input = { key: "period", kind: "preference", text: "Calendar weeks" };
  await acceptAdminToolInput(context, "saveMemory", "save", input);
  await reserveAdminToolOutput(context, "save", 1024);
  const output = {
    operationId: operationIdFor(context, "save"), assistantId: context.assistantId, toolCallId: "save",
    status: "saved", revision, key: "period",
  };
  return { context, receipt: { toolName: "saveMemory", toolCallId: "save", input, output } };
}

test("a committed ledger receipt survives a missing stream tail and reload is idempotent", async () => {
  const session = await create();
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
  const { context, receipt } = await startMemoryTurn(session, ref);
  runtime.receipts.set(context.assistantId, [receipt]);
  runtime.tail = 0; // The known persisted tail is missing from the readable.
  const saved = await restore(session);
  assert.equal(saved.lastTurnState, "failed");
  assert.deepEqual(saved.interruptedAssistantIds, [context.assistantId]);
  const assistant = saved.messages.at(-1);
  assert.equal(assistant.id, context.assistantId);
  assert.deepEqual(assistant.parts.filter(part => part.type === "tool-saveMemory"), [{
    type: "tool-saveMemory", toolCallId: "save", state: "output-available", input: receipt.input, output: receipt.output,
  }]);
  assert.deepEqual(await restore(session), saved);
  const privateSession = await sessions.readAdminSession(ref);
  assert.equal(privateSession.memoryRequiredRevision, receipt.output.revision);
  assert.equal(Object.hasOwn(saved, "memoryRequiredRevision"), false);
  assert.equal(runtime.starts.length, 1);
});

for (const ledger of ["restored receipt", "empty", "uncertain recorded result"]) {
  test(`a missing stream tail waits for the ledger before finalizing with ${ledger}`, async () => {
    const session = await create();
    const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
    const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
    const { context, receipt } = await startMemoryTurn(session, ref, 2);
    const old = { status: "loaded", context: "Use fiscal weeks.", revision: 1 };
    await sessions.checkpointAdminConversationMemory(context, old);
    if (ledger !== "empty") runtime.receipts.set(context.assistantId, [receipt]);
    if (ledger === "uncertain recorded result") {
      await recordAdminToolOutput(context, "save", { ...receipt.output, status: "uncertain", revision: undefined });
    }
    runtime.tail = 0;
    runtime.receiptFailure = true;
    await denied(await request(sessionPath(session.id)), 503);
    const active = await sessions.readAdminSession(ref);
    assert.equal(active.activeMessageId, context.messageId);
    assert.equal(active.turns[context.messageId].state, "running");
    assert.equal(active.messages.length, 1);
    await assert.rejects(sessions.reserveAdminTurn(ref, active.revision, user("follow")), { status: 409 });

    runtime.receiptFailure = false;
    runtime.beforeConversationCompare = async proposed => {
      if (!proposed.activeMessageId && ledger !== "empty") {
        assert.equal(proposed.memoryRequiredRevision, receipt.output.revision);
        assert.deepEqual(proposed.messages.at(-1).parts[0].output, receipt.output);
      }
    };
    const saved = await restore(session);
    runtime.beforeConversationCompare = undefined;
    assert.equal(saved.activeTurn, undefined);
    assert.equal(saved.lastTurnState, "failed");
    if (ledger === "empty") {
      assert.equal(saved.messages.at(-1).parts[0].state, "input-available");
      runtime.receipts.set(context.assistantId, [receipt]);
    }
    const repaired = await restore(session);
    assert.equal(repaired.messages.at(-1).id, context.assistantId);
    assert.deepEqual(repaired.messages.at(-1).parts[0].output, receipt.output);
    const canonical = await sessions.readAdminSession(ref);
    assert.equal(canonical.memoryRequiredRevision, 2);
    const follow = await sessions.reserveAdminTurn(ref, canonical.revision, user("follow"));
    assert.equal(follow.turns.follow.memoryRequiredRevision, 2);
    runtime.tail = undefined;
    const fresh = { status: "loaded", context: "Use calendar weeks.", revision: 2 };
    runtime.loadMemory = async () => fresh;
    const prompts = await runModelTurn(follow, "follow", [modelReply("Done.")]);
    assert.deepEqual(promptMemory(prompts[0]), fresh);
  });
}

test("a truncated reply can keep a recorded command result during a ledger outage", async () => {
  const session = await create();
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
  runtime.parts = [];
  runtime.state = "failed";
  const reserved = await sessions.reserveAdminTurn(ref, session.revision, user());
  const run = await ensureAdminRun(reserved, reserved.turns.ask);
  const context = { ...runtime.starts.at(-1).context, runId: run.runId };
  const input = { mode: "script", description: "Fixture", artifactIds: [], script: "printf 3" };
  const output = { operationId: operationIdFor(context, "bash"), assistantId: context.assistantId, toolCallId: "bash",
    status: "completed", exitCode: 0, stdout: "3", stderr: "", truncated: false, verified: false };
  await acceptAdminToolInput(context, "bash", "bash", input);
  await reserveAdminToolOutput(context, "bash", 3072);
  runtime.tail = 0;
  runtime.receiptFailure = true;
  await denied(await request(sessionPath(session.id)), 503);

  await recordAdminToolOutput(context, "bash", output);
  const saved = await restore(session);
  assert.equal(saved.activeTurn, undefined);
  assert.deepEqual(saved.messages.at(-1).parts[0], {
    type: "tool-bash", toolCallId: "bash", input, state: "output-available", output,
  });
});

for (const ledger of ["bound receipt", "empty", "invalid receipts", "unavailable"]) {
  test(`a terminal advertised-prefix timeout handles a ledger read with ${ledger}`, { timeout: 2000 }, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const session = await create();
    const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
    const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
    const { context, receipt } = await startMemoryTurn(session, ref);
    if (ledger === "bound receipt") runtime.receipts.set(context.assistantId, [receipt]);
    if (ledger === "empty") await recordAdminToolOutput(context, "save", receipt.output);
    if (ledger === "invalid receipts") runtime.receipts.set(context.assistantId, [
      { ...receipt, input: { ...receipt.input, text: "Another input" } },
      { ...receipt, output: { ...receipt.output, assistantId: "another-assistant" } },
      { ...receipt, output: { ...receipt.output, operationId: operationIdFor({ ...context, messageId: "another-message" }, "save") } },
      { ...receipt, output: { ...receipt.output, toolCallId: "another-call" } },
      { ...receipt, output: { ...receipt.output, revision: -1 } },
    ]);
    if (ledger === "unavailable") runtime.receiptFailure = true;
    runtime.open = true;
    runtime.tail = 0;
    const pending = request(sessionPath(session.id));
    await setImmediate();
    t.mock.timers.tick(5000);
    const response = await pending;
    if (ledger === "unavailable") {
      await denied(response, 503);
      assert.equal((await sessions.readAdminSession(ref)).turns[context.messageId].state, "running");
      return;
    }
    const saved = await json(response);
    assert.equal(saved.lastTurnState, "failed");
    assert.deepEqual(saved.interruptedAssistantIds, [context.assistantId]);
    assert.deepEqual(saved.messages.at(-1).parts[0], {
      type: "tool-saveMemory", toolCallId: "save", input: receipt.input,
      ...(ledger === "bound receipt" ? { state: "output-available", output: receipt.output } : { state: "input-available" }),
    });
    runtime.receipts.set(context.assistantId, [receipt]);
    const repaired = await restore(session);
    assert.deepEqual(repaired.messages.at(-1).parts[0].output, receipt.output);
    assert.deepEqual(repaired.interruptedAssistantIds, [context.assistantId]);
    assert.equal(runtime.starts.length, 1);
  });
}

for (const legacy of [false, true]) {
test(`timeout recovery preserves a confirmed redacted save receipt and revision (legacy=${legacy})`, { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const session = await create();
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
  const { context, receipt } = await startMemoryTurn(session, ref);
  await recordAdminToolOutput(context, "save", receipt.output);
  if (legacy) {
    const [key, raw] = [...records].find(([, raw]) => JSON.parse(raw).id === session.id);
    const stored = JSON.parse(raw);
    stored.toolBudget.calls[0].input = { key: "rejected-memory", kind: "context", text: "Sensitive content was not saved." };
    records.set(key, JSON.stringify(stored));
  } else {
    await reserveAdminToolOutput(context, "save", 1024, { input: receipt.input, sensitive: true });
    runtime.receipts.set(context.assistantId, [receipt]);
  }
  runtime.open = true;
  runtime.tail = 0;
  const pending = request(sessionPath(session.id));
  await setImmediate();
  t.mock.timers.tick(5000);
  const saved = await json(await pending);
  const part = saved.messages.at(-1).parts[0];
  assert.equal(part.state, "output-available");
  assert.equal(part.output.status, "saved");
  assert.equal(part.output.revision, 1);
  assert.equal(part.output.key, "[redacted]");
  assert.equal(part.input.key, "rejected-memory");
  assert.equal((await sessions.readAdminSession(ref)).memoryRequiredRevision, 1);
  assert.deepEqual(await restore(session), saved);
});
}

for (const late of [false, true]) {
test(`confirmed ledger saves supersede redacted rejection without disclosing input (late=${late})`, async () => {
  const session = await create();
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
  const { context, receipt } = await startMemoryTurn(session, ref);
  await reserveAdminToolOutput(context, "save", 1024, { input: receipt.input, sensitive: true });
  await recordAdminToolOutput(context, "save", { ...receipt.output, status: "failed", revision: undefined,
    key: undefined, message: "Save rejected on redelivery." });
  runtime.tail = 0;
  if (!late) runtime.receipts.set(context.assistantId, [receipt]);
  const initial = await restore(session);
  assert.equal(initial.messages.at(-1).parts[0].output.status, late ? "failed" : "saved");
  runtime.receipts.set(context.assistantId, [receipt]);
  const saved = await restore(session);
  const part = saved.messages.at(-1).parts[0];
  assert.equal(part.state, "output-available");
  assert.equal(part.output.status, "saved");
  assert.equal(part.output.revision, 1);
  assert.equal(part.output.key, "[redacted]");
  assert.equal(part.input.key, "rejected-memory");
  assert.equal((await sessions.readAdminSession(ref)).memoryRequiredRevision, 1);
  assert.deepEqual(await restore(session), saved);
  assert.equal(runtime.starts.length, 1);
});
}

test("a running workflow needs explicit producer completion before timeout salvage", { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const session = await create();
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
  const { context, receipt } = await startMemoryTurn(session, ref);
  const run = runtime.runs.get(context.runId);
  run.state = "running";
  runtime.receipts.set(context.assistantId, [receipt]);
  runtime.open = true;
  runtime.tail = 0;
  const early = assert.rejects(finalizeAdminTurn(context, true), /Response history could not be saved/);
  await setImmediate();
  t.mock.timers.tick(5000);
  await early;
  assert.equal((await sessions.readAdminSession(ref)).turns[context.messageId].state, "running");
  const finished = finalizeAdminTurn(context, false, "producer-finished");
  await setImmediate();
  t.mock.timers.tick(5000);
  assert.equal(await finished, "failed");
  const saved = await sessions.readAdminSession(ref);
  assert.deepEqual(saved.messages.at(-1).parts[0].output, receipt.output);
});

test("a terminal producer without a reserved operation retries an advertised-prefix timeout", { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const session = await create();
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
  const reserved = await sessions.reserveAdminTurn(ref, session.revision, user());
  runtime.open = true;
  runtime.parts = [];
  runtime.tail = 0;
  await ensureAdminRun(reserved, reserved.turns.ask);
  const pending = request(sessionPath(session.id));
  await setImmediate();
  t.mock.timers.tick(5000);
  await denied(await pending, 503);
  assert.equal((await sessions.readAdminSession(ref)).turns.ask.state, "running");
  assert.equal(runtime.receiptReads.length, 0);
});

for (const failure of ["tail lookup deadline", "reader failure"]) {
  test(`a ${failure} stays retryable despite a bound receipt`, { timeout: 2000 }, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const session = await create();
    const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
    const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
    const { context, receipt } = await startMemoryTurn(session, ref);
    runtime.receipts.set(context.assistantId, [receipt]);
    runtime.tail = 0;
    if (failure === "tail lookup deadline") runtime.tailWait = Promise.withResolvers();
    else runtime.readFailure = true;
    const pending = request(sessionPath(session.id));
    await setImmediate();
    t.mock.timers.tick(5000);
    await denied(await pending, 503);
    assert.equal((await sessions.readAdminSession(ref)).turns[context.messageId].state, "running");
    runtime.tailWait?.resolve();
    runtime.tailWait = undefined;
    runtime.readFailure = false;
    assert.equal((await restore(session)).lastTurnState, "failed");
  });
}

for (const ledgerUnavailable of [false, true]) {
  test(`a typed tail-index 404 stays retryable with ledger unavailable=${ledgerUnavailable}`, async () => {
    const session = await create();
    const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
    const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
    const { context, receipt } = await startMemoryTurn(session, ref);
    runtime.receipts.set(context.assistantId, [receipt]);
    runtime.receiptFailure = ledgerUnavailable;
    const run = runtime.runs.get(context.runId);
    const getReadable = run.getReadable;
    run.getReadable = function(options) {
      return Object.assign(getReadable.call(this, options), {
        getTailIndex: async () => { throw new WorkflowWorldError("Stream info not found", { status: 404 }); },
      });
    };
    await denied(await request(sessionPath(session.id)), 503);
    assert.equal((await sessions.readAdminSession(ref)).turns[context.messageId].state, "running");
    run.getReadable = getReadable;
    runtime.receiptFailure = false;
    const saved = await restore(session);
    assert.equal(saved.lastTurnState, "failed");
    assert.deepEqual(saved.messages.at(-1).parts.find(part => part.type === "tool-saveMemory").output, receipt.output);
  });
}

for (const damage of ["overflow", "tool framing"]) {
  test(`a step-limited lookup with ${damage} saves one notice`, async () => {
    const session = await create();
    const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
    const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
    const reserved = await sessions.reserveAdminTurn(ref, session.revision, user());
    const run = await ensureAdminRun(reserved, reserved.turns.ask);
    const context = { ...runtime.starts.at(-1).context, runId: run.runId };
    await acceptAdminToolInput(context, tool.toolName, tool.toolCallId, tool.input);
    await reserveAdminToolOutput(context, tool.toolCallId, 1024);
    await recordAdminToolOutput(context, tool.toolCallId, { categories: [] });
    await sessions.markAdminStepLimit(context);
    if (damage === "overflow") runtime.tail = 100000;
    else runtime.runs.get(run.runId).parts = [...raw.slice(0, 8), { type: "tool-input-delta", id: "missing-start", delta: "{}" }];
    assert.equal(await finalizeAdminTurn(context, true, "producer-finished"), "failed");
    const saved = await restore(session);
    const assistant = saved.messages.at(-1);
    assert.equal(assistant.parts.filter(part => part.type === "text").length, 1);
    assert.match(assistant.parts.find(part => part.type === "text").text, /step limit/i);
    if (damage === "tool framing") assert.deepEqual(assistant.parts.find(part => part.type === "tool-getAllCategories").output, { categories: [] });
    assert.deepEqual(await restore(session), saved);
  });
}

test("terminal reconciliation reprojects a step-limit reason that wins the final CAS", async () => {
  const session = await create();
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
  const { context, receipt } = await startMemoryTurn(session, ref);
  const run = runtime.runs.get(context.runId);
  run.state = "completed";
  const call = { toolName: "saveMemory", toolCallId: "save", input: receipt.input };
  run.parts = [{ type: "model-call-start" }, { type: "tool-call", ...call },
    { type: "tool-result", ...call, output: receipt.output, writeId: "save" },
    { type: "model-call-end" }, ...modelReply("Interrupted speculation."), { type: "finish" }];
  runtime.receipts.set(context.assistantId, [receipt]);
  runtime.beforeConversationCompare = async proposed => {
    if (proposed.turns[context.messageId].state !== "completed") return;
    runtime.beforeConversationCompare = undefined;
    await sessions.markAdminStepLimit(context);
    await sessions.markAdminStepLimit(context);
  };
  const saved = await restore(session);
  assert.equal(saved.lastTurnState, "failed");
  assert.equal((await sessions.readAdminSession(ref)).turns[context.messageId].incompleteReason, "step-limit");
  assert.equal(saved.revision, 2);
  assert.doesNotMatch(JSON.stringify(saved), /incompleteReason/);
  const assistant = saved.messages.at(-1);
  assert.deepEqual(assistant.parts.find(part => part.type === "tool-saveMemory").output, receipt.output);
  assert.equal(assistant.parts.filter(part => part.type === "text" && /step limit/i.test(part.text)).length, 1);
  assert.deepEqual(await restore(session), saved);
  runtime.state = "completed";
  runtime.parts = raw;
  await chunks(await request("", body(saved, user("follow"))));
  const history = runtime.starts.at(-1).history.find(message => message.id === context.assistantId);
  assert.ok(history.parts.some(part => part.type === "tool-saveMemory"));
  assert.ok(!history.parts.some(part => part.type === "text"));
});

test("late terminal receipts repair the exact slot after a new turn has frozen admission", async () => {
  const session = await create();
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
  const { context, receipt } = await startMemoryTurn(session, ref, 2);
  const oldMemory = { status: "loaded", context: "Use fiscal weeks.", revision: 1 };
  await sessions.checkpointAdminConversationMemory(context, oldMemory);
  // A receipt for the wrong run cannot replace the assigned slot.
  runtime.receipts.set(context.assistantId, [{
    ...receipt, output: { ...receipt.output, operationId: operationIdFor({ ...context, runId: "different" }, "save") },
  }]);
  const pending = await restore(session);
  assert.equal(pending.messages.at(-1).parts[0].state, "input-available");
  assert.equal(pending.activeTurn, undefined);
  const next = user("follow", "Use the current reporting period.");
  const reserved = await sessions.reserveAdminTurn(ref, pending.revision, next);
  runtime.receipts.set(context.assistantId, [receipt]);
  const [a, b] = await Promise.all([reconcileAdminOperationParts(reserved), reconcileAdminOperationParts(reserved)]);
  assert.equal(a.revision, reserved.revision + 1);
  assert.equal(a.revision, b.revision);
  assert.equal(a.messages[1].id, context.assistantId);
  assert.deepEqual(a.messages[1].parts[0].output, receipt.output);
  assert.deepEqual(a.messages[1].parts.slice(1), pending.messages[1].parts.slice(1));
  assert.deepEqual(a.pendingAdmissionHistory, reserved.pendingAdmissionHistory);
  assert.equal(a.pendingAdmissionHistory[1].parts[0].state, "input-available");
  assert.equal(a.memoryRequiredRevision, 2);
  assert.equal(a.turns.follow.memoryRequiredRevision, reserved.turns.follow.memoryRequiredRevision);
  assert.deepEqual(await reconcileAdminOperationParts(a), a);
  const freshMemory = { status: "loaded", context: "Use calendar weeks.", revision: 2 };
  let loads = 0;
  runtime.loadMemory = async () => { loads++; return freshMemory; };
  const admittedPrompts = await runModelTurn(a, "follow", [modelReply("Done.")]);
  assert.deepEqual(runtime.starts.at(-1).history, [pending.messages[0], next]);
  assert.deepEqual(promptMemory(admittedPrompts[0]), oldMemory);
  assert.equal(loads, 0);
  const privateSession = await sessions.readAdminSession(ref);
  assert.equal(privateSession.pendingAdmissionHistory, undefined);
  const third = await sessions.reserveAdminTurn(ref, privateSession.revision, user("later"));
  assert.equal(third.turns.later.memoryRequiredRevision, 2);
  assert.equal(Object.hasOwn(sessions.publicAdminSession(third).activeTurn, "memoryRequiredRevision"), false);
  const refreshedPrompts = await runModelTurn(third, "later", [modelReply("Done.")]);
  assert.deepEqual(promptMemory(refreshedPrompts[0]), freshMemory);
  assert.equal(loads, 1);
  const publicSession = await restore(session);
  assert.equal(Object.hasOwn(publicSession, "memory"), false);
  assert.equal(Object.hasOwn(publicSession, "memoryRequiredRevision"), false);
  assert.equal(runtime.starts.length, 3);
});

for (const [failure, result] of [
  ["unavailable", { status: "unavailable", context: "", notice: "Shared context unavailable." }],
  ["stale", { status: "loaded", context: "Use fiscal weeks.", revision: 1 }],
]) {
  test(`a ${failure} required refresh uses unavailable context and the next turn can recover`, async () => {
    const session = await create();
    const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
    const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
    const { context, receipt } = await startMemoryTurn(session, ref, 2);
    await sessions.checkpointAdminConversationMemory(context, { status: "loaded", context: "Use fiscal weeks.", revision: 1 });
    runtime.receipts.set(context.assistantId, [receipt]);
    const saved = await restore(session);
    const follow = await sessions.reserveAdminTurn(ref, saved.revision, user("follow"));
    let loads = 0;
    runtime.loadMemory = async () => {
      loads++;
      return loads === 1 ? result : { status: "loaded", context: "Use calendar weeks.", revision: 2 };
    };
    const failedPrompts = await runModelTurn(follow, "follow", [modelReply("Done.")]);
    assert.equal(promptMemory(failedPrompts[0]).status, "unavailable");
    assert.equal(promptMemory(failedPrompts[0]).context, "");
    const privateSession = await sessions.readAdminSession(ref);
    assert.equal(privateSession.memory.status, "unavailable");
    assert.equal(privateSession.memory.revision, 2);
    const later = await sessions.reserveAdminTurn(ref, privateSession.revision, user("later"));
    const recoveredPrompts = await runModelTurn(later, "later", [modelReply("Done.")]);
    assert.deepEqual(promptMemory(recoveredPrompts[0]), { status: "loaded", context: "Use calendar weeks.", revision: 2 });
    assert.equal(loads, 2);
  });
}

test("an unexpected required-memory loader exception fails without caching unavailability", async () => {
  const session = await create();
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
  const { context, receipt } = await startMemoryTurn(session, ref, 2);
  const old = { status: "loaded", context: "Use fiscal weeks.", revision: 1 };
  await sessions.checkpointAdminConversationMemory(context, old);
  runtime.receipts.set(context.assistantId, [receipt]);
  const repaired = await restore(session);
  const follow = await sessions.reserveAdminTurn(ref, repaired.revision, user("follow"));
  runtime.loadMemory = async () => { throw new Error("Invalid receipt binding"); };
  await assert.rejects(runModelTurn(follow, "follow", [modelReply("Must not run")]), /Admin response failed/);
  const failed = await sessions.readAdminSession(ref);
  assert.equal(failed.turns.follow.state, "failed");
  assert.deepEqual(failed.memory, old);
  const later = await sessions.reserveAdminTurn(ref, failed.revision, user("later"));
  const fresh = { status: "loaded", context: "Use calendar weeks.", revision: 2 };
  runtime.loadMemory = async () => fresh;
  const prompts = await runModelTurn(later, "later", [modelReply("Done")]);
  assert.deepEqual(promptMemory(prompts[0]), fresh);
});

test("a redelivered unavailable preload stays pinned until the next turn retries", async () => {
  const session = await create();
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
  const unavailable = { status: "unavailable", context: "", notice: "Shared context is unavailable." };
  const empty = { status: "empty", context: "" };
  const loads = [];
  runtime.loadMemory = async context => {
    loads.push(context.runId);
    return loads.length === 1 ? unavailable : empty;
  };
  const first = await sessions.reserveAdminTurn(ref, session.revision, user("first"));
  const firstPrompts = await runModelTurn(first, "first", [modelReply("Done")], {
    async beforeFlow(context) {
      // The preload checkpoint committed, but the step result still needs redelivery.
      assert.deepEqual(await sessions.checkpointAdminConversationMemory(context, await runtime.loadMemory(context)), unavailable);
    },
  });
  assert.deepEqual(promptMemory(firstPrompts[0]), unavailable);
  assert.deepEqual(loads, ["run-1"]);
  const saved = await sessions.readAdminSession(ref);
  const follow = await sessions.reserveAdminTurn(ref, saved.revision, user("follow"));
  const followPrompts = await runModelTurn(follow, "follow", [modelReply("Done")]);
  assert.deepEqual(promptMemory(followPrompts[0]), empty);
  assert.deepEqual(loads, ["run-1", "run-2"]);
});

for (const [refresh, redelivered] of [["same run", false], ["foreign revision", true], ["unavailable refresh", true]]) {
  test(`the first Gateway prompt stays pinned through ${redelivered ? "redelivery" : "initial delivery"} with a ${refresh} save refresh`, async () => {
    const session = await create();
    const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
    const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
    const { context: prior, receipt: priorReceipt } = await startMemoryTurn(session, ref, 2);
    const selected = { status: "loaded", context: "Use fiscal weeks.", revision: 1 };
    await sessions.checkpointAdminConversationMemory(prior, selected);
    await finalizeAdminTurn(prior, true);
    const saved = await sessions.readAdminSession(ref);
    const next = await sessions.reserveAdminTurn(ref, saved.revision, user("next", "Remember to use calendar weeks."));
    const delayed = { status: "loaded", context: "Avoid monthly rollups.", revision: 2 };
    const confirmed = { status: "loaded", context: "Use calendar weeks.", revision: 3 };
    const foreign = { status: "loaded", context: "Use a quarter-to-date view.", revision: 4 };
    const loaded = refresh === "same run" ? confirmed : foreign;
    runtime.saveMemory = async (context, toolCallId, input) => ({
      operationId: operationIdFor(context, toolCallId), assistantId: context.assistantId, toolCallId,
      status: "saved", revision: confirmed.revision, key: input.key,
    });
    runtime.loadMemory = async (_context, refreshId) => {
      assert.equal(refreshId, "$memory-refresh:save");
      if (refresh === "unavailable refresh") throw new Error("Receipt refresh temporarily unavailable.");
      return loaded;
    };
    let advanced = false;
    const advancePriorRefresh = async () => {
      runtime.receipts.set(prior.assistantId, [priorReceipt]);
      await sessions.recordAdminMemorySave(prior, "save", priorReceipt.output, delayed);
      advanced = true;
    };
    const prompts = await runModelTurn(next, "next", [[{
      type: "tool-call", toolCallId: "save", toolName: "saveMemory",
      input: JSON.stringify({ key: "period", kind: "correction", text: confirmed.context }),
    }], modelReply("Saved.")], {
      async beforeFlow(context) {
        if (redelivered) {
          assert.deepEqual(await sessions.checkpointAdminConversationMemory(context), selected);
          await advancePriorRefresh();
          assert.deepEqual(await sessions.checkpointAdminConversationMemory(context), selected);
        } else {
          runtime.onAuthReply = async () => {
            const snapshot = await sessions.readAdminSession(ref);
            if (!snapshot.turns.next.preloadMemory) return;
            runtime.onAuthReply = undefined;
            await advancePriorRefresh();
          };
        }
      },
    });
    assert.equal(advanced, true);
    assert.deepEqual(promptMemory(prompts[0]), selected);
    const correction = promptMemory(prompts[1]);
    if (refresh === "same run") assert.deepEqual(correction, confirmed);
    else {
      assert.equal(correction.status, "unavailable");
      assert.equal(correction.revision, confirmed.revision);
      assert.equal(correction.context, "");
    }
    const final = await sessions.readAdminSession(ref);
    const future = refresh === "unavailable refresh" ? confirmed : loaded;
    if (refresh === "unavailable refresh") {
      assert.deepEqual(final.memory, correction);
      runtime.loadMemory = async () => future;
    } else assert.deepEqual(final.memory, future);
    const follow = await sessions.reserveAdminTurn(ref, final.revision, user("follow"));
    const followPrompts = await runModelTurn(follow, "follow", [modelReply("Done.")]);
    assert.deepEqual(promptMemory(followPrompts[0]), future);
  });
}

function modelReply(text) {
  return [
    { type: "text-start", id: "answer" },
    { type: "text-delta", id: "answer", delta: text },
    { type: "text-end", id: "answer" },
  ];
}

function promptMemory(prompt) {
  const instructions = prompt.find(message => message.role === "system").content;
  return JSON.parse(instructions.split("\n").find(line => line.startsWith('{"status":')));
}

async function runModelTurn(session, messageId, replies, { beforeFlow, finishReason, failed = false } = {}) {
  runtime.state = "running";
  runtime.parts = [];
  const run = await ensureAdminRun(session, session.turns[messageId]);
  const { flow, history, context } = runtime.starts.at(-1);
  runtime.modelRunId = run.runId;
  runtime.modelWritable = new WritableStream({ write(part) { run.parts.push(part); } });
  const prompts = [];
  runtime.model = new MockLanguageModelV4({
    async doStream({ prompt }) {
      const reply = replies[prompts.length];
      assert.ok(reply, "Unexpected model call");
      prompts.push(prompt);
      const reason = finishReason ?? (reply.some(part => part.type === "tool-call") ? "tool-calls" : "stop");
      return { stream: convertArrayToReadableStream([
        { type: "stream-start", warnings: [] }, ...reply,
        { type: "finish", finishReason: { unified: reason, raw: reason }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } },
      ]) };
    },
  });
  await beforeFlow?.({ ...context, runId: run.runId });
  if (failed) await assert.rejects(flow(history, context), /Admin response failed/);
  else assert.deepEqual(await flow(history, context), { state: "completed" });
  assert.equal(prompts.length, replies.length);
  return prompts;
}

test("premature tool-calls termination saves a generic interrupted response", async () => {
  const session = await create();
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
  const reserved = await sessions.reserveAdminTurn(ref, session.revision, user());
  runtime.loadMemory = async () => ({ status: "empty", context: "" });
  await runModelTurn(reserved, "ask", [modelReply("Partial answer")], { finishReason: "tool-calls", failed: true });
  const saved = await sessions.readAdminSession(ref);
  assert.equal(saved.lastTurnState, "failed");
  assert.equal(saved.turns.ask.incompleteReason, undefined);
  const text = saved.messages.at(-1).parts.filter(part => part.type === "text");
  assert.ok(text.some(part => /try again/i.test(part.text)));
  assert.ok(text.every(part => part.state === "streaming"));
});

for (const lastStep of ["tool-calls", "stop"]) {
  test(`the installed WorkflowAgent classifies ${lastStep} at twelve steps`, async () => {
    const session = await create();
    const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
    const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
    const reserved = await sessions.reserveAdminTurn(ref, session.revision, user());
    const failed = lastStep === "tool-calls";
    const toolCallCount = failed ? 12 : 11;
    runtime.loadMemory = async () => ({ status: "empty", context: "" });
    runtime.saveMemory = async (context, toolCallId) => ({
      operationId: operationIdFor(context, toolCallId), assistantId: context.assistantId, toolCallId,
      status: "failed", message: "The reporting period could not be saved.",
    });
    const replies = Array.from({ length: toolCallCount }, (_, i) => [{
      type: "tool-call", toolName: "saveMemory", toolCallId: `save-${i}`,
      input: JSON.stringify({ key: "period", kind: "preference", text: "Use calendar weeks." }),
    }]);
    if (!failed) replies.push(modelReply("The saves failed."));
    await runModelTurn(reserved, "ask", replies, { failed });
    const saved = await sessions.readAdminSession(ref);
    assert.equal(saved.lastTurnState, failed ? "failed" : "completed");
    assert.equal(saved.turns.ask.incompleteReason, failed ? "step-limit" : undefined);
    const parts = saved.messages.at(-1).parts;
    assert.equal(parts.filter(part => part.type === "tool-saveMemory" && part.state === "output-available").length, toolCallCount);
    assert.equal(parts.filter(part => part.type === "text" && /step limit/i.test(part.text)).length, failed ? 1 : 0);
  });
}

test("WorkflowAgent can correct a rejected save and preserve its completed acknowledgment for follow-ups", async () => {
  const session = await create();
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
  const reserved = await sessions.reserveAdminTurn(ref, session.revision, user("save-request", "Remember my reporting period."));
  const attempts = [];
  const input = { key: "period", kind: "preference", text: "Use calendar weeks." };
  const loads = [];
  const freshMemory = { status: "loaded", context: "Use calendar weeks.", revision: 2 };
  runtime.loadMemory = async (_context, refreshId) => {
    loads.push(refreshId);
    return refreshId ? freshMemory : { status: "loaded", context: "Use fiscal weeks.", revision: 1 };
  };
  runtime.saveMemory = async (context, toolCallId, value) => {
    attempts.push({ toolCallId, value });
    return { status: "saved", key: value.key, revision: 2, toolCallId,
      assistantId: context.assistantId, operationId: operationIdFor(context, toolCallId) };
  };
  const saveCall = (id, value) => [
    { type: "tool-input-start", id, toolName: "saveMemory" },
    { type: "tool-input-delta", id, delta: JSON.stringify(value) },
    { type: "tool-input-end", id },
    { type: "tool-call", toolCallId: id, toolName: "saveMemory", input: JSON.stringify(value) },
  ];
  const acknowledgment = "I saved your preference.";
  const prompts = await runModelTurn(reserved, "save-request", [
    saveCall("rejected", { text: "private rejected arguments" }),
    saveCall("saved", input),
    modelReply(acknowledgment),
  ]);
  assert.deepEqual(attempts, [{ toolCallId: "saved", value: input }]);
  assert.deepEqual(promptMemory(prompts.at(-1)), freshMemory);
  const run = runtime.runs.get(runtime.modelRunId);
  assert.ok(run.parts.some(part => part.type === "tool-error" && part.toolCallId === "rejected"));
  const saved = await restore(session);
  assert.equal(saved.lastTurnState, "completed");
  assert.deepEqual(saved.interruptedAssistantIds, []);
  const parts = saved.messages.at(-1).parts;
  assert.deepEqual(parts.filter(part => part.type === "tool-saveMemory").map(part => part.toolCallId), ["saved"]);
  assert.ok(parts.some(part => part.type === "text" && part.state === "done" && part.text === acknowledgment));
  assert.doesNotMatch(JSON.stringify(parts), /rejected|Invalid input|response is incomplete/);
  const follow = await sessions.reserveAdminTurn(ref, saved.revision, user("follow"));
  assert.equal(follow.turns.follow.memoryRequiredRevision, 2);
  const followPrompts = await runModelTurn(follow, "follow", [modelReply("Done.")]);
  assert.deepEqual(promptMemory(followPrompts[0]), freshMemory);
  assert.match(JSON.stringify(followPrompts), /I saved your preference/);
  assert.doesNotMatch(JSON.stringify(followPrompts), /rejected|Invalid input/);
  assert.equal(attempts.length, 1);
  assert.deepEqual(loads, [undefined, "$memory-refresh:saved"]);
});

test("an uncertain receipt upgrades in place and preserves the interrupted-turn outcome", async () => {
  const session = await create();
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const ref = { id: session.id, authId: owner.id, ownerHash: owner.ownerHash };
  const { context, receipt } = await startMemoryTurn(session, ref);
  runtime.receipts.set(context.assistantId, [{
    ...receipt, output: { ...receipt.output, status: "uncertain", revision: undefined },
  }]);
  const uncertain = await restore(session);
  assert.equal(uncertain.messages[1].parts[0].output.status, "uncertain");
  runtime.receipts.set(context.assistantId, [receipt]);
  const repaired = await restore(session);
  assert.deepEqual(repaired.messages.map(message => message.id), uncertain.messages.map(message => message.id));
  assert.deepEqual(repaired.messages[1].parts[0].output, receipt.output);
  assert.deepEqual(repaired.messages[1].parts.slice(1), uncertain.messages[1].parts.slice(1));
  assert.equal(repaired.lastTurnState, "failed");
  assert.deepEqual(repaired.interruptedAssistantIds, uncertain.interruptedAssistantIds);
  assert.equal(runtime.starts.length, 1);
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
  await setImmediate(); // Recovery is independent of response delivery.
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


test("stalled Workflow status cannot suspend logout checks or reader cleanup", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create();
  runtime.state = "running";
  runtime.open = true;
  runtime.parts = [];
  const response = await request("", body(s));
  const output = chunks(response);
  await setImmediate();
  const wait = runtime.statusWait = Promise.withResolvers();
  t.mock.timers.tick(1000);
  await setImmediate();
  const reads = runtime.authReads;
  const cancelled = runtime.cancellations;
  await auth.revokeAdminToken(token);
  t.mock.timers.tick(4000);
  await setImmediate();
  assert.ok(runtime.authReads > reads);
  assert.equal(runtime.cancellations, cancelled + 1);
  assert.ok((await output).every(c => c.type === "start" || c.type === "start-step"));
  await Promise.all(runtime.after.map(cb => cb()));
  wait.resolve("running");
  await setImmediate();
  const stoppedReads = runtime.authReads;
  t.mock.timers.tick(10000);
  await setImmediate();
  assert.equal(runtime.authReads, stoppedReads);
});

for (const outcome of ["valid", "revoked", "unavailable"]) {
  test(`overdue authorization holds chunks during a slow ${outcome} lookup`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const s = await create();
    runtime.state = "running";
    runtime.open = true;
    runtime.parts = [];
    const response = await request("", body(s));
    const received = [];
    const consume = (async () => {
      for await (const item of parseJsonEventStream({ stream: response.body, schema: uiMessageChunkSchema })) {
        assert.ok(item.success);
        received.push(item.value);
      }
    })();
    await setImmediate();
    const baseline = [...received];
    const wait = runtime.authWait = Promise.withResolvers();
    t.mock.timers.tick(5000);
    await setImmediate();
    const reads = runtime.authReads;
    for (const part of raw) runtime.controllers.at(-1).enqueue(part);
    await setImmediate();
    assert.deepEqual(received, baseline);
    t.mock.timers.tick(5000);
    await setImmediate();
    assert.equal(runtime.authReads, reads, "authorization is single flight");
    if (outcome === "revoked") await auth.revokeAdminToken(token);
    if (outcome === "unavailable") runtime.authUnavailable = true;
    runtime.authWait = undefined;
    wait.resolve();
    await setImmediate();
    if (outcome === "valid") {
      runtime.runs.get("run-1").state = "completed";
      t.mock.timers.tick(1000);
      await setImmediate();
    }
    await consume;
    assert.equal(received.some(c => c.type === "text-delta"), outcome === "valid");
    if (outcome !== "valid") assert.deepEqual(received, baseline);
    await Promise.all(runtime.after.map(cb => cb()));
  });
}

for (const path of ["", "/session"]) {
  test(`logout during a delayed ${path || "chat"} POST body blocks conversation access`, async () => {
    const s = await create();
    const reads = runtime.conversationReads;
    let controller;
    const req = new Request(base + path, {
      method: "POST", duplex: "half",
      headers: { cookie: "admin_auth=" + token, origin: "https://shop.invalid", "content-type": "application/json" },
      body: new ReadableStream({ start(c) { controller = c; } }),
    });
    const pending = path ? sessionRoute.POST(req) : chatRoute.POST(req);
    await setImmediate();
    await auth.revokeAdminToken(token);
    controller.enqueue(new TextEncoder().encode(JSON.stringify(path ? {} : body(s))));
    controller.close();
    await denied(await pending, 401);
    assert.equal(runtime.conversationReads, reads);
    assert.equal(runtime.starts.length, 0);
  });
}

for (const boundary of ["session reconciliation", "replay existence", "duplicate admission"]) {
 for (const status of [401, 503]) {
  test(`authorization failure ${status} during ${boundary} denies the protected response`, async () => {
    const s = await create();
    await chunks(await request("", body(s)));
    const run = runtime.runs.get("run-1");
    const wait = Promise.withResolvers();
    let pending;
    if (boundary === "duplicate admission") await restore(s);
    if (boundary === "session reconciliation") {
      runtime.tailWait = wait;
      pending = request(sessionPath(s.id));
    } else {
      Object.defineProperty(run, "exists", { get() { return wait.promise; } });
      pending = boundary === "replay existence" ? request(streamPath(s.id)) : request("", body(s));
    }
    await setImmediate();
    if (status === 401) await auth.revokeAdminToken(token);
    else runtime.authUnavailable = true;
    wait.resolve(true);
    await denied(await pending, status);
    assert.equal(runtime.starts.length, 1);
    await denied(await request(sessionPath(s.id)), status);
  });
 }
}

for (const prose of [raw, raw.slice(0, -2), raw.slice(0, 8), []]) {
  test(`failed finalization preserves tools and excludes ended/interrupted prose (${prose.length} parts)`, async () => {
    const s = await create();
    runtime.state = "failed";
    runtime.parts = prose;
    const all = await chunks(await request("", body(s)));
    assert.equal(all.filter(c => c.type === "error").length, 1);
    assert.equal(all.at(-1).type, "finish");
    const saved = await restore(s);
    assert.equal(saved.lastTurnState, "failed");
    const parts = saved.messages.at(-1)?.role === "assistant" ? saved.messages.at(-1).parts : [];
    assert.ok(parts.filter(p => p.type === "text" || p.type === "reasoning").every(p => p.state === "streaming"));
    if (prose.length) assert.ok(parts.some(p => p.type === "tool-getAllCategories" && p.state === "output-available"));
    runtime.state = "completed";
    runtime.parts = raw;
    await chunks(await request("", body(saved, user("follow"))));
    const prior = runtime.starts[1].history.filter(m => m.role === "assistant");
    assert.ok(prior.every(m => !m.parts.some(p => p.type === "text" || p.type === "reasoning")));
    assert.equal(runtime.starts.length, 2);
  });
}


test("logout during conversation creation denies its response", async () => {
  const wait = runtime.exchangeWait = Promise.withResolvers();
  const pending = request("/session", {});
  await setImmediate();
  await auth.revokeAdminToken(token);
  runtime.exchangeWait = undefined;
  wait.resolve();
  await denied(await pending, 401);
  assert.equal(runtime.starts.length, 0);
});

test("a stalled wake cannot delay revocation or schedule further wake attempts", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create();
  runtime.state = "pending";
  runtime.open = true;
  runtime.parts = [];
  const response = await request("", body(s));
  const output = chunks(response);
  await setImmediate();
  runtime.runs.get("run-1").createdAt = new Date(Date.now() - 61000);
  const wait = Promise.withResolvers();
  runtime.resumeHook = async hook => { runtime.wakes.push(hook); await wait.promise; };
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(runtime.wakes.length, 1);
  await auth.revokeAdminToken(token);
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.ok((await output).every(c => c.type === "start" || c.type === "start-step"));
  t.mock.timers.tick(10000); // A dispatched, stalled wake reaches its bounded deadline.
  await setImmediate();
  await Promise.all(runtime.after.map(cb => cb()));
  wait.resolve();
  await setImmediate();
  t.mock.timers.tick(65000);
  await setImmediate();
  assert.equal(runtime.wakes.length, 1);
});

for (const ending of ["disconnect", "expiry"]) {
  test(`${ending} cleans up despite stalled authorization and status`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const s = await create();
    runtime.state = "running";
    runtime.open = true;
    runtime.parts = [];
    const controller = new AbortController();
    const response = await request("", body(s), { signal: controller.signal });
    const output = chunks(response);
    await setImmediate();
    const statusWait = runtime.statusWait = Promise.withResolvers();
    t.mock.timers.tick(1000);
    await setImmediate();
    const authWait = runtime.authWait = Promise.withResolvers();
    t.mock.timers.tick(4000);
    await setImmediate();
    const cancelled = runtime.cancellations;
    if (ending === "disconnect") controller.abort();
    else t.mock.timers.tick(86400000);
    await setImmediate();
    assert.equal(runtime.cancellations, cancelled + 1);
    await output;
    await Promise.all(runtime.after.map(cb => cb()));
    const reads = runtime.authReads;
    authWait.resolve();
    statusWait.resolve("running");
    await setImmediate();
    t.mock.timers.tick(10000);
    await setImmediate();
    assert.equal(runtime.authReads, reads);
  });
}


for (const ending of ["logout", "disconnect"]) {
 for (const lookupPoint of ["hook", "claim"]) {
 test(`a delayed ${lookupPoint} lookup cannot wake after ${ending}`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create();
  runtime.state = "pending";
  runtime.open = true;
  runtime.parts = [];
  const controller = new AbortController();
  const response = await request("", body(s), { signal: controller.signal });
  const output = chunks(response);
  await setImmediate();
  runtime.runs.get("run-1").createdAt = new Date(Date.now() - 61000);
  const wait = Promise.withResolvers();
  const lookup = runtime.getHookByToken.bind(runtime);
  if (lookupPoint === "hook") runtime.getHookByToken = async token => { await wait.promise; return lookup(token); };
  else runtime.exchangeWait = wait;
  t.mock.timers.tick(5000);
  await setImmediate();
  if (ending === "logout") await auth.revokeAdminToken(token);
  else controller.abort();
  t.mock.timers.tick(5000);
  await setImmediate();
  await output;
  wait.resolve();
  await setImmediate();
  assert.equal(runtime.wakes.length, 0);
  await Promise.all(runtime.after.map(cb => cb()));
  if (ending === "disconnect") {
    runtime.exchangeWait = undefined;
    runtime.getHookByToken = lookup;
    const reconnect = new AbortController();
    const next = await request(streamPath(s.id), undefined, { signal: reconnect.signal });
    assert.equal(next.status, 200);
    await setImmediate();
    assert.equal(runtime.wakes.length, 1, "an unused claim cannot throttle reconnect");
    reconnect.abort();
    await chunks(next);
  }
 });
}
}


for (const status of [401, 503]) {
 test(`authorization failure ${status} after new admission preserves its accepted run`, async () => {
  const s = await create();
  const wait = runtime.admissionWait = Promise.withResolvers();
  const pending = request("", body(s));
  await setImmediate();
  assert.equal(runtime.starts.length, 1);
  if (status === 401) await auth.revokeAdminToken(token);
  else runtime.authUnavailable = true;
  wait.resolve();
  await denied(await pending, status);
  const accepted = [...records.values()].map(v => JSON.parse(v)).find(v => v.id === s.id);
  assert.equal(accepted.activeMessageId, "ask");
  assert.equal(accepted.turns.ask.runId, "run-1");
  assert.equal(runtime.starts.length, 1);
  assert.equal(runtime.runs.size, 1);
 });
}

test("an early heartbeat timer reschedules until authorization is due", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => schedule(callback, delay === 5000 ? 4999 : delay, ...args));
  const s = await create();
  runtime.state = "running";
  runtime.open = true;
  runtime.parts = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await request("", body(s), { signal: controller.signal });
  const output = chunks(response);
  await setImmediate();
  const before = runtime.authReads;
  t.mock.timers.tick(4999);
  await setImmediate();
  await auth.revokeAdminToken(token);
  const cancellations = runtime.cancellations;
  t.mock.timers.tick(1);
  await setImmediate();
  assert.ok(runtime.authReads > before);
  assert.equal(runtime.cancellations, cancellations + 1);
  await output;
});


test("a delayed pre-logout identity snapshot cannot renew authorization", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create();
  runtime.state = "running";
  runtime.open = true;
  runtime.parts = [];
  const response = await request("", body(s));
  const received = [];
  const output = (async () => {
    for await (const item of parseJsonEventStream({ stream: response.body, schema: uiMessageChunkSchema })) {
      assert.ok(item.success);
      received.push(item.value);
    }
  })();
  await setImmediate();
  const baseline = [...received];
  const reads = runtime.authReads;
  const wait = runtime.authReplyWait = Promise.withResolvers();
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(runtime.authReads, reads + 1);
  await auth.revokeAdminToken(token);
  t.mock.timers.tick(6000);
  for (const part of raw) runtime.controllers.at(-1).enqueue(part);
  runtime.authReplyWait = undefined;
  wait.resolve();
  await setImmediate();
  await output;
  assert.ok(runtime.authReads >= reads + 2, "stale success requires a fresh check");
  assert.deepEqual(received, baseline);
});

test("chunk-triggered renewal replaces an overdue heartbeat instead of leaking a timer", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const timers = [];
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    const timer = { callback, delay, active: true };
    timers.push(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", timer => { if (timer) timer.active = false; });
  const s = await create();
  runtime.state = "running";
  runtime.open = true;
  runtime.parts = [];
  const controller = new AbortController();
  const response = await request("", body(s), { signal: controller.signal });
  const output = chunks(response);
  await setImmediate();
  t.mock.timers.tick(5001);
  for (const part of raw) runtime.controllers.at(-1).enqueue(part);
  await setImmediate();
  assert.equal(timers.filter(t => t.active && t.delay === 5000).length, 1);
  controller.abort();
  await output;
  await setImmediate();
  assert.equal(timers.filter(t => t.active && t.delay === 5000).length, 0);
});

test("oversized failed prose preserves bounded tools and excludes the fallback notice from model context", async () => {
  const s = await create();
  runtime.state = "failed";
  runtime.parts = raw.map(part => part.type === "text-delta" ? { ...part, text: "x".repeat(262145) } : part);
  await chunks(await request("", body(s)));
  const saved = await restore(s);
  assert.equal(saved.lastTurnState, "failed");
  const parts = saved.messages.at(-1).parts;
  assert.ok(parts.some(p => p.type === "tool-getAllCategories"));
  assert.ok(parts.some(p => p.type === "text" && p.state === "streaming" && /too large/.test(p.text)));
  runtime.state = "completed";
  runtime.parts = raw;
  await chunks(await request("", body(saved, user("follow"))));
  assert.ok(runtime.starts[1].history.filter(m => m.role === "assistant").every(m => !m.parts.some(p => p.type === "text" || p.type === "reasoning")));
});


for (const boundary of ["session", "submission", "replay"]) {
 test(`a stale final identity reply cannot release the ${boundary} response`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create();
  await chunks(await request("", body(s)));
  await restore(s);
  const wait = Promise.withResolvers();
  const captured = Promise.withResolvers();
  // Initial route authentication is current; hold the last response-boundary
  // check, after any body/conversation/admission work.
  let reads = 0;
  const target = boundary === "submission" ? 4 : 2;
  runtime.onAuthReply = async () => {
    if (++reads === target) { captured.resolve(); await wait.promise; }
  };
  const pending = boundary === "session" ? request(sessionPath(s.id))
    : boundary === "submission" ? request("", body(s)) : request(streamPath(s.id));
  await captured.promise;
  await auth.revokeAdminToken(token);
  t.mock.timers.tick(6000);
  wait.resolve();
  await denied(await pending, 401);
  assert.equal(runtime.starts.length, 1);
 });
}

test("repeatedly stale HTTP verification fails with a bounded 503", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create();
  let reads = 0;
  runtime.onAuthReply = async () => { if (++reads > 1) t.mock.timers.tick(5001); };
  await denied(await request(sessionPath(s.id)), 503);
  assert.equal(reads, 3, "one initial check and two bounded response checks");
});

test("a stalled wake does not delay terminal status or response completion", { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create();
  runtime.state = "pending";
  runtime.open = true;
  const response = await request("", body(s));
  const output = chunks(response);
  await setImmediate();
  const run = runtime.runs.get("run-1");
  run.createdAt = new Date(Date.now() - 61000);
  const wait = Promise.withResolvers();
  runtime.resumeHook = async hook => { runtime.wakes.push(hook); await wait.promise; };
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(runtime.wakes.length, 1);
  run.state = "completed";
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal((await output).at(-1).type, "finish");
  t.mock.timers.tick(10000); // A dispatched, stalled wake reaches its bounded deadline.
  await setImmediate();
  await Promise.all(runtime.after.map(cb => cb()));
  wait.resolve();
  await setImmediate();
  t.mock.timers.tick(65000);
  await setImmediate();
  assert.equal(runtime.wakes.length, 1);
});

test("a permanent wake ownership failure ends the stream instead of retrying", { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create();
  runtime.state = "pending";
  runtime.open = true;
  const controller = new AbortController();
  t.after(() => controller.abort());
  const output = chunks(await request("", body(s), { signal: controller.signal }));
  await setImmediate();
  runtime.runs.get("run-1").createdAt = new Date(Date.now() - 61000);
  let lookups = 0;
  runtime.getHookByToken = async token => { lookups++; return { token, runId: "foreign-run" }; };
  const before = runtime.cancellations;
  t.mock.timers.tick(5000);
  await setImmediate();
  const all = await output;
  assert.equal(all.filter(c => c.type === "error").length, 1);
  assert.equal(all.at(-1).type, "finish");
  assert.ok(runtime.cancellations > before);
  t.mock.timers.tick(15000);
  await setImmediate();
  assert.equal(lookups, 1);
  const replay = await request(streamPath(s.id));
  const replayOutput = chunks(replay);
  await setImmediate();
  t.mock.timers.tick(5000); await setImmediate();
  assert.equal((await replayOutput).filter(c => c.type === "error").length, 1);
  await Promise.all(runtime.after.map(cb => cb()));
});


for (const boundary of ["restore", "replay", "duplicate"]) {
 test(`initial ${boundary} proceeds while an attached wake is stalled`, { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create();
  runtime.state = "pending";
  runtime.open = true;
  const first = new AbortController();
  const initial = await request("", body(s), { signal: first.signal });
  first.abort();
  await chunks(initial);
  const run = runtime.runs.get("run-1");
  run.createdAt = new Date(Date.now() - 61000);
  const wait = Promise.withResolvers();
  runtime.resumeHook = async hook => { runtime.wakes.push(hook); await wait.promise; };
  const controller = new AbortController();
  t.after(() => { controller.abort(); wait.resolve(); });
  const pending = boundary === "restore" ? request(sessionPath(s.id))
    : boundary === "replay" ? request(streamPath(s.id), undefined, { signal: controller.signal })
    : request("", body(s), { signal: controller.signal });
  await setImmediate();
  run.state = "completed";
  t.mock.timers.tick(1000);
  await setImmediate();
  const response = await pending;
  assert.equal(response.status, 200);
  if (boundary !== "restore") await chunks(response);
  assert.equal((await restore(s)).lastTurnState, "completed");
  assert.equal(runtime.starts.length, 1);
  wait.resolve();
  await Promise.all(runtime.after.map(cb => cb()));
 });
}

test("a committed wake claim with a lost acknowledgement is released before immediate reconnect", async t => {
  const s = await create();
  runtime.state = "pending";
  runtime.open = true;
  const first = new AbortController();
  const initial = await request("", body(s), { signal: first.signal });
  first.abort(); await chunks(initial);
  runtime.runs.get("run-1").createdAt = new Date(Date.now() - 61000);
  runtime.dropWakeReply = true;
  await restore(s);
  await Promise.all(runtime.after.map(cb => cb()));
  assert.equal(runtime.wakes.length, 0);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const replay = await request(streamPath(s.id), undefined, { signal: controller.signal });
  await setImmediate();
  assert.equal(runtime.wakes.length, 1);
  controller.abort(); await chunks(replay);
  await Promise.all(runtime.after.map(cb => cb()));
});

test("completed tools survive a later malformed tool frame and remain available to follow-ups", async () => {
  const s = await create();
  runtime.parts = [...raw.slice(0, 8), { type: "tool-input-delta", id: "missing-start", delta: "{}" }];
  await chunks(await request("", body(s)));
  const saved = await restore(s);
  assert.equal(saved.lastTurnState, "failed");
  const assistant = saved.messages.at(-1);
  assert.equal(assistant.parts.filter(p => p.type === "tool-getAllCategories").length, 1);
  assert.ok(assistant.parts.some(p => p.type === "text" && p.state === "streaming" && /try again/i.test(p.text)));
  assert.deepEqual(await restore(s), saved);
  runtime.parts = raw;
  await chunks(await request("", body(saved, user("follow"))));
  const prior = runtime.starts[1].history.find(m => m.id === assistant.id);
  assert.ok(prior.parts.some(p => p.type === "tool-getAllCategories"));
  assert.ok(!prior.parts.some(p => p.type === "text" || p.type === "reasoning"));
});


for (const boundary of ["hook", "dispatch"]) {
 test(`a stalled ${boundary} has a bounded recovery lifetime and late replies cannot start another wake`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { wakeAdminRun } = await import("../lib/admin-wake.ts");
  const s = await create();
  runtime.state = "pending"; runtime.open = true;
  const controller = new AbortController();
  const initial = await request("", body(s), { signal: controller.signal });
  controller.abort(); await chunks(initial);
  runtime.runs.get("run-1").createdAt = new Date(Date.now() - 61000);
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const saved = await sessions.readAdminSession({ id: s.id, authId: owner.id, ownerHash: owner.ownerHash });
  const wait = Promise.withResolvers();
  const lookup = runtime.getHookByToken.bind(runtime);
  if (boundary === "hook") runtime.getHookByToken = async token => { await wait.promise; return lookup(token); };
  else runtime.resumeHook = async hook => { runtime.wakes.push(hook); await wait.promise; };
  const recovery = wakeAdminRun(saved, saved.turns.ask);
  const rejected = assert.rejects(recovery, /deadline/i);
  await setImmediate();
  t.mock.timers.tick(10000); await setImmediate();
  await rejected;
  const expected = boundary === "hook" ? 0 : 1;
  assert.equal(runtime.wakes.length, expected);
  wait.resolve(); await setImmediate();
  assert.equal(runtime.wakes.length, expected);
  const current = await sessions.readAdminSession(saved);
  assert.equal(Boolean(current.turns.ask.wake), boundary === "dispatch", "only dispatched/ambiguous work remains throttled");
 });
}

test("disconnect lifetime includes cleanup of a delayed committed claim", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create();
  runtime.state = "pending"; runtime.open = true; runtime.parts = [];
  const controller = new AbortController();
  const output = chunks(await request("", body(s), { signal: controller.signal }));
  await setImmediate();
  runtime.runs.get("run-1").createdAt = new Date(Date.now() - 61000);
  const wait = Promise.withResolvers();
  let written = false;
  runtime.onWakeWrite = async () => { written = true; await wait.promise; };
  t.mock.timers.tick(5000); await setImmediate();
  assert.equal(written, true);
  controller.abort(); await output;
  let finished = false;
  const cleanup = Promise.all(runtime.after.map(cb => cb())).then(() => { finished = true; });
  await setImmediate(); assert.equal(finished, false, "request lifetime must retain pending claim cleanup");
  runtime.onWakeWrite = undefined;
  wait.resolve(); await cleanup;
  assert.equal(runtime.wakes.length, 0);
  const saved = await restore(s);
  await setImmediate();
  assert.equal(saved.activeTurn.runId, "run-1");
  assert.equal(runtime.wakes.length, 1, "the released claim permits immediate recovery");
});

test("cleanup has its own total deadline when the claim acknowledgement never arrives", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { wakeAdminRun } = await import("../lib/admin-wake.ts");
  const s = await create(); runtime.state = "pending"; runtime.open = true;
  const controller = new AbortController();
  const initial = await request("", body(s), { signal: controller.signal });
  controller.abort(); await chunks(initial);
  runtime.runs.get("run-1").createdAt = new Date(Date.now() - 61000);
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const saved = await sessions.readAdminSession({ id: s.id, authId: owner.id, ownerHash: owner.ownerHash });
  const wait = Promise.withResolvers();
  runtime.onWakeWrite = () => wait.promise;
  let done = false;
  const recovery = wakeAdminRun(saved, saved.turns.ask).catch(() => { done = true; });
  await setImmediate();
  t.mock.timers.tick(10000); await setImmediate();
  assert.equal(done, false);
  t.mock.timers.tick(10000); await setImmediate();
  await recovery;
  assert.equal(done, true);
  assert.equal(runtime.wakes.length, 0);
  runtime.onWakeWrite = undefined; wait.resolve(); await setImmediate();
  assert.equal(runtime.wakes.length, 0, "late acknowledgement cannot initiate a wake");
});


for (const boundary of ["restore", "replay", "duplicate"]) {
 test(`initial ${boundary} also stays responsive during a stalled hook lookup`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create(); runtime.state = "pending"; runtime.open = true;
  const controller = new AbortController();
  const initial = await request("", body(s), { signal: controller.signal });
  controller.abort(); await chunks(initial);
  runtime.runs.get("run-1").createdAt = new Date(Date.now() - 61000);
  const wait = Promise.withResolvers();
  const lookup = runtime.getHookByToken.bind(runtime);
  runtime.getHookByToken = async token => { await wait.promise; return lookup(token); };
  const current = new AbortController();
  const response = boundary === "restore" ? await request(sessionPath(s.id))
    : boundary === "replay" ? await request(streamPath(s.id), undefined, { signal: current.signal })
    : await request("", body(s), { signal: current.signal });
  assert.equal(response.status, 200);
  current.abort(); if (boundary !== "restore") await chunks(response);
  t.mock.timers.tick(20000); await setImmediate();
  await Promise.all(runtime.after.map(cb => cb()));
  wait.resolve(); await setImmediate();
  assert.equal(runtime.wakes.length, 0);
 });
}

test("a failed initial wake is handled while its response stream stays open", async t => {
  const s = await create(); runtime.state = "pending"; runtime.open = true;
  const first = new AbortController();
  const initial = await request("", body(s), { signal: first.signal });
  first.abort(); await chunks(initial);
  runtime.runs.get("run-1").createdAt = new Date(Date.now() - 61000);
  runtime.resumeHook = async () => { throw Error("sensitive wake transport error"); };
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await request(streamPath(s.id), undefined, { signal: controller.signal });
  await setImmediate(); await setImmediate();
  assert.equal(response.status, 200);
  // node:test treats any unhandled rejection as a failure before after() runs.
  controller.abort(); await chunks(response);
  await Promise.all(runtime.after.map(cb => cb()));
});


test("framing recovery keeps valid tools while rejecting invalid completed output and incomplete calls", async () => {
  const s = await create();
  const invalid = { toolName: "getAllCategories", toolCallId: "invalid", input: {} };
  const inventory = {
    toolName: "getInventoryStock", toolCallId: "legacy-inventory",
    input: { productIds: Array.from({ length: 201 }, (_, i) => `p${i}`), lowStock: false, inStock: false },
  };
  const inventoryOutput = {
    data: [], meta: { pagination: { page: 1, limit: 25, total: 0, totalPages: 0, hasNextPage: false, hasPreviousPage: false } },
  };
  runtime.parts = [
    ...raw.slice(0, 8),
    { type: "tool-call", ...inventory },
    { type: "tool-result", ...inventory, output: inventoryOutput, writeId: "inventory-result" },
    { type: "tool-call", ...invalid },
    { type: "tool-result", ...invalid, output: { categories: "invalid output" }, writeId: "invalid-result" },
    { type: "tool-call", toolName: "getAllCategories", toolCallId: "unfinished", input: {} },
    { type: "tool-input-delta", id: "missing-start", delta: "{}" },
  ];
  await chunks(await request("", body(s)));
  const saved = await restore(s);
  assert.equal(saved.lastTurnState, "failed");
  const tools = saved.messages.at(-1).parts.filter(p => p.type === "tool-getAllCategories");
  assert.deepEqual(tools.map(p => p.toolCallId), ["categories"]);
  assert.equal(tools[0].state, "output-available");
  assert.deepEqual(saved.messages.at(-1).parts.find(part => part.toolCallId === inventory.toolCallId)?.input, inventory.input);
  runtime.parts = raw;
  await chunks(await request("", body(saved, user("follow"))));
  assert.ok(runtime.starts[1].history.some(m => m.parts.some(p => p.toolCallId === "categories")));
  assert.ok(runtime.starts[1].history.some(m => m.parts.some(p => p.toolCallId === inventory.toolCallId)));
});


test("schema validation cannot retain a malformed static tool as a dynamic tool", async () => {
  const s = await create();
  const bad = { toolName: "getProductDetails", toolCallId: "bad", input: {} };
  runtime.parts = [...raw.slice(0, 7), { type: "tool-call", ...bad },
    { type: "tool-result", ...bad, output: { product: null, stock: null, notice: "missing" } },
    { type: "model-call-end" }, { type: "tool-input-delta", id: "missing-start", delta: "{}" }];
  await chunks(await request("", body(s)));
  const saved = await restore(s);
  assert.equal(saved.lastTurnState, "failed");
  assert.ok(!saved.messages.at(-1).parts.some(p => p.type === "dynamic-tool"));
  runtime.parts = raw;
  await chunks(await request("", body(saved, user("follow"))));
  assert.ok(runtime.starts[1].history.some(m => m.parts.some(p => p.toolCallId === "categories")));
});

for (const boundary of ["createdAt", "authorization"]) {
 test(`a reader wake deadline includes its ${boundary} preflight`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create(); runtime.state = "pending"; runtime.open = true; runtime.parts = [];
  const controller = new AbortController();
  const output = chunks(await request("", body(s), { signal: controller.signal }));
  await setImmediate();
  const wait = Promise.withResolvers();
  const run = runtime.runs.get("run-1");
  if (boundary === "createdAt") Object.defineProperty(run, "createdAt", { get: () => wait.promise });
  else { run.createdAt = new Date(Date.now() - 61000); runtime.authWait = wait; }
  t.mock.timers.tick(5000); await setImmediate();
  controller.abort(); await output;
  let done = false;
  const lifetime = Promise.all(runtime.after.map(cb => cb())).then(() => { done = true; });
  t.mock.timers.tick(20000); await setImmediate();
  assert.equal(done, true);
  await lifetime;
  wait.resolve(new Date(Date.now() - 61000)); await setImmediate();
  assert.equal(runtime.wakes.length, 0);
 });
}


test("a fresh authorization retry releases data using the successful lookup start", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create(); runtime.state = "running"; runtime.open = true; runtime.parts = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await request("", body(s), { signal: controller.signal });
  const seen = [];
  const output = (async () => { for await (const item of parseJsonEventStream({ stream: response.body, schema: uiMessageChunkSchema })) seen.push(item.value); })();
  await setImmediate();
  const wait = Promise.withResolvers();
  let reads = 0;
  runtime.onAuthReply = async () => {
    if (++reads > 2) await wait.promise;
    else if (reads === 1) t.mock.timers.setTime(Date.now() + 5001);
  };
  t.mock.timers.setTime(Date.now() + 5000);
  for (const part of raw) runtime.controllers.at(-1).enqueue(part);
  await setImmediate(); await setImmediate();
  assert.ok(seen.some(part => part.type === "tool-output-available"), "the fresh second lookup must open delivery");
  assert.equal(reads, 2);
  runtime.onAuthReply = undefined; wait.resolve(); controller.abort(); await output;
});


for (const boundary of ["replay", "duplicate"]) {
 test(`an initial ${boundary} ownership mismatch remains an error when the run completes before the next wake poll`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const s = await create(); runtime.state = "pending"; runtime.open = true;
  const first = new AbortController();
  const initial = await request("", body(s), { signal: first.signal });
  first.abort(); await chunks(initial);
  const run = runtime.runs.get("run-1"); run.createdAt = new Date(Date.now() - 61000);
  runtime.getHookByToken = async token => ({ token, runId: "foreign-run" });
  const controller = new AbortController(); t.after(() => controller.abort());
  const response = boundary === "replay" ? await request(streamPath(s.id), undefined, { signal: controller.signal })
    : await request("", body(s), { signal: controller.signal });
  const output = chunks(response);
  await setImmediate();
  run.state = "completed";
  t.mock.timers.tick(1000); await setImmediate();
  const received = await output;
  assert.equal(received.filter(p => p.type === "error").length, 1);
  assert.equal(runtime.wakes.length, 0);
  await Promise.all(runtime.after.map(cb => cb()));
 });
}


for (const boundary of ["status", "first guard", "second guard", "identity reply"]) {
 test(`late ${boundary} replies cannot start I/O after the recovery deadline`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { wakeAdminRun } = await import("../lib/admin-wake.ts");
  const s = await create(); runtime.state = "pending"; runtime.open = true;
  const controller = new AbortController();
  const initial = await request("", body(s), { signal: controller.signal });
  controller.abort(); await chunks(initial);
  const run = runtime.runs.get("run-1");
  const owner = await auth.requireAdminSession(new Request(base, { headers: { cookie: "admin_auth=" + token } }));
  const saved = await sessions.readAdminSession({ id: s.id, authId: owner.id, ownerHash: owner.ownerHash });
  const wait = Promise.withResolvers();
  let createdReads = 0; let guardReads = 0;
  Object.defineProperty(run, "createdAt", { get() { createdReads++; return new Date(Date.now() - 61000); } });
  if (boundary === "status") Object.defineProperty(run, "status", { get: () => wait.promise });
  if (boundary === "identity reply") runtime.onAuthReply = () => wait.promise;
  const canWake = async () => {
    guardReads++;
    if ((boundary === "first guard" && guardReads === 1) || (boundary === "second guard" && guardReads === 2)) return wait.promise;
    return true;
  };
  const wake = wakeAdminRun(saved, saved.turns.ask, canWake);
  const rejected = assert.rejects(wake, /deadline/i);
  await setImmediate();
  t.mock.timers.tick(10000); await setImmediate(); await rejected;
  const counts = [createdReads, runtime.authReads, runtime.lookups.length, runtime.wakes.length];
  wait.resolve(boundary === "status" ? "pending" : true); await setImmediate(); await setImmediate();
  assert.deepEqual([createdReads, runtime.authReads, runtime.lookups.length, runtime.wakes.length], counts);
 });
}


test("a transient replay read after a committed operation retries without discarding the completed answer",async()=>{
  const session=await create();
  const owner=await auth.requireAdminSession(new Request(base,{headers:{cookie:"admin_auth="+token}}));
  const ref={id:session.id,authId:owner.id,ownerHash:owner.ownerHash};
  const {context,receipt}=await startMemoryTurn(session,ref);
  runtime.receipts.set(context.assistantId,[receipt]);
  const call={toolName:"saveMemory",toolCallId:"save",input:receipt.input};
  runtime.runs.get(context.runId).parts=[{type:"model-call-start"},{type:"tool-call",...call},
    {type:"tool-result",...call,output:receipt.output,writeId:"saved"},{type:"model-call-end"},
    {type:"text-start",id:"answer"},{type:"text-delta",id:"answer",text:"Preference saved."},
    {type:"text-end",id:"answer"},{type:"finish"}];
  runtime.state="completed";
  runtime.runs.get(context.runId).state="completed";
  runtime.tailFailure=true;
  await denied(await request(sessionPath(session.id)),503);
  assert.equal((await sessions.readAdminSession(ref)).turns[context.messageId].state,"running");
  runtime.tailFailure=false;
  const result=await restore(session);
  assert.equal(result.lastTurnState,"completed",JSON.stringify(result.messages.at(-1)));
  assert.equal(result.messages.at(-1).parts.find(part=>part.type==="text").text,"Preference saved.");
  assert.equal(runtime.starts.length,1);
});
