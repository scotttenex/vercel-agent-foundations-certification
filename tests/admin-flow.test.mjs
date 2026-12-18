import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";

const runtime = globalThis.adminFlowFixture = {};
const lib = new URL("../lib/", import.meta.url);
const source = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
const flowURL = new URL("workflows/admin-chat-flow.ts", lib).href;
const agentURL = new URL("admin-agent.ts", lib).href;
registerHooks({ resolve(specifier, context, next) {
  if (!context.parentURL?.startsWith(lib.href)) return next(specifier, context);
  if (specifier === "server-only") return source("");
  if (specifier === "next/headers") return source("export function cookies(){ throw Error('unexpected cookie read') }");
  if ((context.parentURL === flowURL || context.parentURL === agentURL) && specifier.endsWith("admin-session")) return source(`
    export async function readAdminRunMemory() { return globalThis.adminFlowFixture.correction; }
    export async function checkpointAdminConversationMemory(context, value) {
      const r = globalThis.adminFlowFixture;
      r.preloads.push({ context, value });
      if (value) r.memory ??= value;
      return r.memory;
    }
    export async function markAdminStepLimit(context) {
      const r = globalThis.adminFlowFixture;
      r.events.push({ type: "step-limit", context });
      if (r.metadataError) throw Error("metadata unavailable");
    }
  `);
  if (specifier.endsWith("admin-sandbox")) return source(`
    export async function loadAdminMemory() {
      const r=globalThis.adminFlowFixture; r.memoryLoads++;
      return r.loadedMemory;
    }
    export const executeAdminBash=async()=>{throw Error("unexpected Sandbox execution")};
    export const saveAdminMemory=executeAdminBash, getAnalysisResult=executeAdminBash, stageAdminArtifact=executeAdminBash;
  `);
  if (specifier === "./admin-tool-budget") return source(`
    export class AdminToolBudgetError extends Error {}
    export const acceptAdminToolInput=async()=>{}, reserveAdminToolOutput=async()=>{}, recordAdminToolOutput=async(_c,_id,output)=>output;
  `);
  if (context.parentURL === flowURL) {
    if (specifier === "workflow") return source(`
      export const getWritable = () => globalThis.adminFlowFixture.writable;
      export const getWorkflowMetadata = () => ({workflowRunId: "actual-run"});
    `);
    if (specifier === "../admin-completion") return source(`
      export async function finalizeAdminTurn(context, failed, boundary) {
        const r = globalThis.adminFlowFixture;
        r.writes.push({context, failed});
        r.events.push({ type: "finalize", boundary });
        if (r.writeError) throw Error("save unavailable");
        return failed ? "failed" : r.outcome;
      }
    `);
  }
  if (specifier === "@ai-sdk/workflow" && context.parentURL === agentURL) return source(`
    export class WorkflowAgent {
      constructor(options) { globalThis.adminFlowFixture.settings = options; }
      async stream(input) { return globalThis.adminFlowFixture.stream(input); }
    }
  `);
  if (specifier.startsWith(".") && !specifier.endsWith(".mjs")) return { url: new URL(specifier + ".ts", context.parentURL).href, shortCircuit: true };
  return next(specifier, context);
} });

process.env.KV_REST_API_URL = "https://redis.invalid";
process.env.KV_REST_API_TOKEN = "offline";
process.env.ADMIN_PASSWORD = "offline-admin-fixture";
process.env.API_BASE_URL = "https://store.invalid";
const { adminChatFlow } = await import(flowURL);
const { adminToolNames } = await import("../lib/admin-contract.ts");
const { prepareAdminHistory } = await import("../lib/admin-history.ts");
const context = {
  id: crypto.randomUUID(), authId: crypto.randomUUID(), ownerHash: "a".repeat(64),
  messageId: "user", assistantId: "assistant",
};
const owner = { id: context.authId, ownerHash: context.ownerHash };
const user = { id: "user", role: "user", parts: [{ type: "text", text: "Which categories are available?" }] };
const completed = {
  type: "tool-getAllCategories", toolCallId: "read", state: "output-available", input: {},
  output: { categories: [{ name: "Shirts", slug: "shirts", productCount: 1 }] },
};

beforeEach(() => {
  Object.assign(runtime, {
    writable: {}, outcome: "completed", writeError: false, writes: [], authReads: 0,
    result: { messages: [], steps: Array(2), finishReason: "stop" },
    metadataError: false, events: [],
    models: 0, storeReads: 0, revoked: false, revokeAfter: Infinity, outage: false,
    memory: undefined, correction: undefined, memoryLoads: 0, preloads: [], loadedMemory: {status:"empty",context:""},
    async stream(input) {
      this.input = input;
      for (let step = 0; step < 2; step++) {
        await this.settings.prepareStep({ stepNumber: step });
        this.models++;
        if (step === 0) {
          await this.settings.tools.getAllCategories.onInputAvailable({input:{},toolCallId:"read"});
          await this.settings.tools.getAllCategories.execute({}, {toolCallId:"read",messages:[]});
        }
      }
      return this.result;
    },
  });
});
globalThis.fetch = async (url, init) => {
  if (url === process.env.KV_REST_API_URL) {
    runtime.authReads++;
    if (runtime.outage) throw new Error("sensitive redis detail");
    assert.equal(JSON.parse(init.body)[0], "EVAL");
    const revoked = runtime.revoked || runtime.authReads > runtime.revokeAfter;
    return Response.json({ result: revoked ? null : JSON.stringify({ id: owner.id, expiresAt: Date.now() + 10000 }) });
  }
  runtime.storeReads++;
  assert.match(url, /^https:\/\/store\.invalid\/categories/);
  return Response.json({ success: true, data: completed.output.categories });
};

test("the admin-only registry is serialized and bounded to twelve steps with memory before the model", async () => {
  await adminChatFlow([user], context);
  const { settings, input } = runtime;
  assert.equal(settings.model.modelId, "openai/gpt-5.4-mini");
  assert.deepEqual(Object.keys(settings.tools).sort(), [...adminToolNames].sort());
  assert.equal(settings.stopWhen({ steps: Array(11) }), false);
  assert.equal(settings.stopWhen({ steps: Array(12) }), true);
  assert.equal(settings.toolCallConcurrency,1);
  assert.equal(runtime.memoryLoads,1);
  const turn = { ...context, runId: "actual-run" };
  assert.deepEqual(runtime.preloads, [{ context: turn, value: undefined }, { context: turn, value: runtime.loadedMemory }]);
  assert.equal(input.writable, runtime.writable);
  assert.ok(!JSON.stringify([settings.instructions, input.messages]).includes(context.ownerHash));
  assert.ok(!JSON.stringify([settings.instructions, input.messages]).includes(context.authId));
  assert.deepEqual([runtime.authReads, runtime.models, runtime.storeReads], [7, 2, 1]);
  assert.deepEqual(runtime.writes, [{ context: turn, failed: false }]);
});

for (const [point, authReads, models, storeReads] of [
  ["before the first model", 0, 0, 0], ["before a tool", 2, 1, 0], ["between model calls", 5, 1, 1],
]) {
  test(`logout ${point} stops execution and finalizes once`, async () => {
    runtime.revokeAfter = authReads;
    await assert.rejects(adminChatFlow([user], context), /Admin response failed/);
    assert.deepEqual([runtime.models, runtime.storeReads], [models, storeReads]);
    assert.deepEqual(runtime.writes.map(write => write.failed), [true]);
  });
}

test("an auth service failure cannot send model input or expose Redis errors", async () => {
  runtime.outage = true;
  await assert.rejects(adminChatFlow([user], context), { message: "Admin response failed." });
  assert.equal(runtime.models, 0);
  assert.deepEqual(runtime.writes.map(write => write.failed), [true]);
});

test("saved file context reaches the first model and later turns reuse the private conversation preload",async()=>{
  runtime.loadedMemory={status:"loaded",context:"Prefer concise inventory answers.",revision:2};
  await adminChatFlow([user],context);
  assert.ok(runtime.settings.instructions.includes("Prefer concise inventory answers."));
  assert.equal(runtime.memoryLoads,1);
  runtime.loadedMemory={status:"loaded",context:"A later file change",revision:3};
  await adminChatFlow([user],{...context,messageId:"next",assistantId:"next-assistant"});
  assert.equal(runtime.memoryLoads,1);
  assert.ok(runtime.settings.instructions.includes("Prefer concise inventory answers."));
  assert.ok(!runtime.settings.instructions.includes("A later file change"));
});

test("unavailable memory is distinct from empty and does not prevent fresh store reads",async()=>{
  runtime.loadedMemory={status:"unavailable",context:"",notice:"Saved context could not be loaded."};
  await adminChatFlow([user],context);
  assert.ok(runtime.settings.instructions.includes('"status":"unavailable"'));
  assert.equal(runtime.storeReads,1);
});

for (const stepCount of [2, 12]) {
  test(`stop completes the turn once after ${stepCount} steps`, async () => {
    runtime.result.steps = Array(stepCount);
    assert.deepEqual(await adminChatFlow([user], context), { state: "completed" });
    assert.deepEqual(runtime.writes, [{ context: { ...context, runId: "actual-run" }, failed: false }]);
    assert.deepEqual(runtime.events, [{ type: "finalize", boundary: "producer-finished" }]);
  });
}

test("the final tool-call step records the limit before finalization", async () => {
  runtime.result = { ...runtime.result, finishReason: "tool-calls", steps: Array(12) };
  runtime.outcome = "failed";
  await assert.rejects(adminChatFlow([user], context));
  assert.deepEqual(runtime.events, [
    { type: "step-limit", context: { ...context, runId: "actual-run" } },
    { type: "finalize", boundary: "producer-finished" },
  ]);
});

test("a step-limit metadata retry does not enter the agent failure path", async () => {
  runtime.result = { ...runtime.result, finishReason: "tool-calls", steps: Array(12) };
  runtime.metadataError = true;
  await assert.rejects(adminChatFlow([user], context), { message: "metadata unavailable" });
  assert.deepEqual(runtime.writes, []);
  assert.equal(runtime.models, 2);
});

for (const finishReason of ["tool-calls", "length", "content-filter", "error", "other", "unknown", "unexpected", undefined]) {
  test(`${finishReason ?? "missing"} finishReason fails the turn once`, async () => {
    if (finishReason === undefined) delete runtime.result.finishReason;
    else runtime.result.finishReason = finishReason;
    await assert.rejects(adminChatFlow([user], context), { message: "Admin response failed." });
    assert.deepEqual(runtime.writes, [{ context: { ...context, runId: "actual-run" }, failed: true }]);
    assert.deepEqual(runtime.events, [{ type: "finalize", boundary: "producer-finished" }]);
  });
}

for (const mode of ["thrown", "streamed", "streamed with undefined error"]) {
  test(`model failure (${mode}) is sanitized, preserves the run identity and saves once`, async () => {
    runtime.stream = async () => {
      if (mode === "thrown") throw Error("sensitive provider detail");
      return { ...runtime.result, error: mode === "streamed" ? "sensitive provider detail" : undefined };
    };
    await assert.rejects(adminChatFlow([user], context), { message: "Admin response failed." });
    assert.deepEqual(runtime.writes, [{ context: { ...context, runId: "actual-run" }, failed: true }]);
    assert.deepEqual(runtime.events, [{ type: "finalize", boundary: mode === "thrown" ? undefined : "producer-finished" }]);
  });
}

for (const [finishReason, failed] of [["stop", false], ["length", true]]) {
  test(`write failure after ${finishReason} does not re-enter the agent or finalize twice`, async () => {
    runtime.result.finishReason = finishReason;
    runtime.writeError = true;
    await assert.rejects(adminChatFlow([user], context), { message: "save unavailable" });
    assert.deepEqual(runtime.writes.map(write => write.failed), [failed]);
    assert.equal(runtime.models, 2);
    assert.equal(runtime.storeReads, 1);
  });
}

test("a bounded result does not re-enter the agent or finalize twice", async () => {
  runtime.outcome = "failed";
  await assert.rejects(adminChatFlow([user], context), /could not be saved/);
  assert.deepEqual(runtime.writes.map(write => write.failed), [false]);
  assert.equal(runtime.models, 2);
  assert.equal(runtime.storeReads, 1);
});

test("legacy inventory inputs remain in follow-up history with their false filters", async () => {
  const input = { productIds: Array.from({ length: 201 }, (_, index) => `sku-${index}`), lowStock: false, inStock: false };
  const part = {
    type: "tool-getInventoryStock", toolCallId: "old-stock", state: "output-available", input,
    output: { data: [], meta: { pagination: { page: 1, limit: 20, total: 0, totalPages: 0, hasNextPage: false, hasPreviousPage: false } } },
  };
  const assistant = { id: "old-assistant", role: "assistant", parts: [part] };
  const history = await prepareAdminHistory(owner, [assistant, user]);
  assert.deepEqual(history, [assistant, user]);
  for (const malformed of [{ ...input, productIds: [...input.productIds.slice(0, 200), "bad,id"] },
    { ...input, productIds: [] }, { ...input, inStock: "false" }, { ...input, fabricated: true }]) {
    await assert.rejects(prepareAdminHistory(owner, [{ ...assistant, parts: [{ ...part, input: malformed }] }, user]), { status: 400 });
  }
  assert.equal(runtime.storeReads, 0);
});

test("follow-ups retain validated tool results but drop interrupted calls and text without re-executing tools", async () => {
  const assistant = { id: "prior", role: "assistant", parts: [
    { type: "step-start" }, completed, { type: "text", text: "partial", state: "streaming" },
    { ...completed, toolCallId: "incomplete", state: "input-streaming" },
    { ...completed, toolCallId: "preview", preliminary: true },
    { type: "dynamic-tool", toolName: "invalid", toolCallId: "error", state: "output-error" },
  ] };
  const history = await prepareAdminHistory(owner, [assistant, user]);
  assert.deepEqual(history[0].parts, [{ type: "step-start" }, completed]);
  assert.equal(runtime.storeReads, 0);
  for (const invalid of [
    { ...completed, type: "tool-returnOrder" }, { ...completed, type: "tool-bash" },
    { ...completed, output: { categories: "forged" } },
  ]) {
    await assert.rejects(prepareAdminHistory(owner, [{ ...assistant, parts: [invalid] }, user]), { status: 400 });
  }
  await assert.rejects(prepareAdminHistory(owner, [user, user]), { status: 400 });
  await assert.rejects(prepareAdminHistory(owner, [user, assistant]), { status: 400 });
});
