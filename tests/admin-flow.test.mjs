import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";

const runtime = globalThis.adminFlowFixture = {};
const lib = new URL("../lib/", import.meta.url);
const source = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
const flowURL = new URL("workflows/admin-chat-flow.ts", lib).href;
registerHooks({ resolve(specifier, context, next) {
  if (!context.parentURL?.startsWith(lib.href)) return next(specifier, context);
  if (specifier === "server-only") return source("");
  if (specifier === "next/headers") return source("export function cookies(){ throw Error('unexpected cookie read') }");
  if (context.parentURL === flowURL) {
    if (specifier === "workflow") return source(`
      export const getWritable = () => globalThis.adminFlowFixture.writable;
      export const getWorkflowMetadata = () => ({workflowRunId: "actual-run"});
    `);
    if (specifier === "../admin-completion") return source(`
      export async function finalizeAdminTurn(context, failed) {
        const r = globalThis.adminFlowFixture;
        r.writes.push({context, failed});
        if (r.writeError) throw Error("save unavailable");
        return failed ? "failed" : r.outcome;
      }
    `);
  }
  if (specifier === "@ai-sdk/workflow") return source(`
    export class WorkflowAgent {
      constructor(options) { globalThis.adminFlowFixture.settings = options; }
      async stream(input) { return globalThis.adminFlowFixture.stream(input); }
    }
  `);
  if (specifier.startsWith(".")) return { url: new URL(specifier + ".ts", context.parentURL).href, shortCircuit: true };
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
    result: { messages: [], finishReason: "stop" },
    models: 0, storeReads: 0, revoked: false, revokeAfter: Infinity, outage: false,
    async stream(input) {
      this.input = input;
      for (let step = 0; step < 2; step++) {
        await this.settings.prepareStep({ stepNumber: step });
        this.models++;
        if (step === 0) await this.settings.tools.getAllCategories.execute({});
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

test("only the read-only registry reaches the eight-step model, authorization runs before each model and tool", async () => {
  await adminChatFlow([user], context);
  const { settings, input } = runtime;
  assert.equal(settings.model.modelId, "openai/gpt-5.4-mini");
  assert.deepEqual(Object.keys(settings.tools).sort(), [...adminToolNames].sort());
  assert.equal(settings.stopWhen({ steps: Array(7) }), false);
  assert.equal(settings.stopWhen({ steps: Array(8) }), true);
  assert.equal(input.writable, runtime.writable);
  assert.ok(!JSON.stringify([settings.instructions, input.messages]).includes(context.ownerHash));
  assert.ok(!JSON.stringify([settings.instructions, input.messages]).includes(context.authId));
  assert.deepEqual([runtime.authReads, runtime.models, runtime.storeReads], [3, 2, 1]);
  assert.deepEqual(runtime.writes, [{ context: { ...context, runId: "actual-run" }, failed: false }]);
});

for (const [point, authReads, models, storeReads] of [
  ["before the first model", 0, 0, 0], ["before a tool", 1, 1, 0], ["between model calls", 2, 1, 1],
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

for (const finishReason of ["stop", "tool-calls"]) {
  test(`${finishReason} completes the turn once`, async () => {
    runtime.result.finishReason = finishReason;
    assert.deepEqual(await adminChatFlow([user], context), { state: "completed" });
    assert.deepEqual(runtime.writes, [{ context: { ...context, runId: "actual-run" }, failed: false }]);
  });
}

for (const finishReason of ["length", "content-filter", "error", "other", "unknown", "unexpected", undefined]) {
  test(`${finishReason ?? "missing"} finishReason fails the turn once`, async () => {
    if (finishReason === undefined) delete runtime.result.finishReason;
    else runtime.result.finishReason = finishReason;
    await assert.rejects(adminChatFlow([user], context), { message: "Admin response failed." });
    assert.deepEqual(runtime.writes, [{ context: { ...context, runId: "actual-run" }, failed: true }]);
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
