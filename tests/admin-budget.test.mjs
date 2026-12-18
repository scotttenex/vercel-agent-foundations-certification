import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { setImmediate } from "node:timers/promises";
import { WorkflowAgent } from "@ai-sdk/workflow";
import { stepCountIs, tool } from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { z } from "zod";

const lib = new URL("../lib/", import.meta.url);
registerHooks({ resolve(specifier, context, next) {
  if (!context.parentURL?.startsWith(lib.href)) return next(specifier, context);
  const stub = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
  if (specifier === "server-only") return stub("");
  if (specifier === "@vercel/oidc") return stub(`export const getContext = () => ({ headers: {
    "x-vercel-oidc-token": globalThis.adminBudgetFixture.oidcHeader,
  } });`);
  if (specifier === "./admin-auth") return stub(`
    export class AdminAuthError extends Error {}
    export const readAdminIdentity = async () => {};
  `);
  if (specifier === "./admin-sandbox") return stub(`
    export async function saveAdminMemory(context, toolCallId, input) {
      const fixture = globalThis.adminBudgetFixture;
      fixture.saves++;
      await fixture.afterSave?.();
      return { operationId: fixture.operationIdFor(context, toolCallId), assistantId: context.assistantId,
        toolCallId, status: "saved", revision: 1, key: input.key };
    }
    export async function loadAdminMemory() { return { status: "unavailable", context: "" }; }
    export async function stageAdminArtifact() { throw Error("unexpected artifact staging"); }
  `);
  if (specifier.startsWith(".") && !specifier.endsWith(".mjs")) {
    return { url: new URL(specifier + ".ts", context.parentURL).href, shortCircuit: true };
  }
  return next(specifier, context);
} });

const {
  createAdminConversation, reserveAdminTurn, readAdminSession, finishAdminTurn, ADMIN_ANALYSIS_MESSAGE_BYTES,
} = await import("../lib/admin-session.ts");
const {
  acceptAdminToolInput, reserveAdminToolOutput, recordAdminToolOutput, projectAdminToolTurn, AdminToolBudgetError, digestAdminToolValue,
} = await import("../lib/admin-tool-budget.ts");
const { createAdminTools } = await import("../lib/admin-tools.ts");
const { operationIdFor } = await import("../lib/admin-workspace-store.ts");
const fixture = globalThis.adminBudgetFixture = { operationIdFor };

const records = new Map();
const memoryInput = { key: "period", kind: "preference", text: "Use calendar weeks." };
const user = (id = "ask", text = "Use calendar weeks") => ({ id, role: "user", parts: [{ type: "text", text }] });
const assistant = (context, parts) => ({ id: context.assistantId, role: "assistant", parts });
const bytes = value => Buffer.byteLength(JSON.stringify(value));

process.env.KV_REST_API_URL = "https://redis.invalid";
process.env.KV_REST_API_TOKEN = "offline";
beforeEach(() => {
  records.clear();
  Object.assign(fixture, { saves: 0, oidcHeader: undefined, afterSave: undefined });
});
globalThis.fetch = async (url, init) => {
  assert.equal(url, process.env.KV_REST_API_URL);
  const [command, , keyCount, key, previous, next] = JSON.parse(init.body);
  assert.deepEqual([command, keyCount], ["EVAL", "1"]);
  if (next && (records.get(key) ?? "") === previous) records.set(key, next);
  return Response.json({ result: records.get(key) ?? "" });
};

async function turn(text) {
  const session = await createAdminConversation({ id: crypto.randomUUID(), ownerHash: "a".repeat(64), expiresAt: Date.now() + 60000 });
  const saved = await reserveAdminTurn(session, 0, user("ask", text));
  const { id, authId, ownerHash } = session;
  return { id, authId, ownerHash, messageId: "ask", assistantId: saved.turns.ask.assistantId, runId: "fixture-run" };
}

const reserve = (context, id, limit = 1024) => reserveAdminToolOutput(context, id, limit);
const save = (context, id = "save") => acceptAdminToolInput(context, "saveMemory", id, memoryInput);
const savedOutput = { status: "saved", revision: 1, key: "period" };

async function finish(context, raw) {
  return finishAdminTurn(context, raw, "completed", budget =>
    projectAdminToolTurn(context.assistantId, budget, raw, "completed"));
}

const memoryTools = context => createAdminTools({ id: context.authId, ownerHash: context.ownerHash }, context).saveMemory;

test("a rejected OIDC input stays redacted across request rotation and budget redelivery", async () => {
  const context = await turn();
  const intakeToken = "synthetic-oidc-intake-value";
  const input = { ...memoryInput, text: `Remember ${intakeToken}` };
  const options = { toolCallId: "save", messages: [] };
  fixture.oidcHeader = intakeToken;
  await memoryTools(context).onInputAvailable({ ...options, input });
  const [admission] = (await readAdminSession(context)).toolBudget.calls;
  assert.equal(admission.inputDigest, digestAdminToolValue(input));
  assert.equal(admission.input.key, "rejected-memory");
  assert.ok([...records.values()].every(record => !record.includes(intakeToken)));

  fixture.oidcHeader = "synthetic-oidc-execute-value";
  const output = await memoryTools(context).execute(input, options);
  assert.equal(fixture.saves, 0);
  assert.equal(output.status, "failed");
  const [beforeRedelivery] = records.values();

  fixture.oidcHeader = "synthetic-oidc-redelivery-value";
  const redelivery = memoryTools(context);
  await redelivery.onInputAvailable({ ...options, input });
  assert.deepEqual(await redelivery.execute(input, options), output);
  assert.equal(fixture.saves, 0);
  assert.deepEqual([...records.values()], [beforeRedelivery]);

  const raw = assistant(context, [{ type: "tool-saveMemory", toolCallId: "save", state: "output-available", input, output }]);
  const apparentReceipt = { ...raw.parts[0], output: { ...output, ...savedOutput, key: intakeToken } };
  const { toolBudget } = await readAdminSession(context);
  const projected = projectAdminToolTurn(context.assistantId, toolBudget, raw, "completed", [apparentReceipt]);
  assert.deepEqual(projected.message.parts[0], { ...raw.parts[0], input: admission.input });

  const final = await finish(context, raw);
  assert.deepEqual(final.messages.at(-1).parts[0], { ...raw.parts[0], input: admission.input });
  assert.ok(!JSON.stringify([output, final]).includes(intakeToken));
  assert.ok([...records.values()].every(record => !record.includes(intakeToken)));
});

test("memory execution requires a matching admitted tool call and input digest", async () => {
  const context = await turn();
  const memory = memoryTools(context);
  const options = { toolCallId: "save", messages: [] };
  await memory.onInputAvailable({ ...options, input: memoryInput });
  assert.equal((await memory.execute(memoryInput, { ...options, toolCallId: "missing" })).status, "failed");
  assert.equal((await memory.execute({ ...memoryInput, text: "Use ISO weeks." }, options)).status, "failed");
  await acceptAdminToolInput(context, "bash", "other-tool", memoryInput);
  assert.equal((await memory.execute(memoryInput, { ...options, toolCallId: "other-tool" })).status, "failed");
  assert.equal(fixture.saves, 0);
  assert.ok((await readAdminSession(context)).toolBudget.calls.every(call => !call.reserved && !call.result));
  assert.equal((await memory.execute(memoryInput, options)).status, "saved");
  assert.equal(fixture.saves, 1);
});

test("credentials detected by the execution recheck are redacted durably before any save", async () => {
  const context = await turn();
  const token = "synthetic-oidc-execution-only-value";
  const input = { ...memoryInput, text: `Remember ${token}` };
  const options = { toolCallId: "save", messages: [] };
  await memoryTools(context).onInputAvailable({ ...options, input });
  fixture.oidcHeader = token;
  const output = await memoryTools(context).execute(input, options);
  assert.equal(output.status, "failed");
  assert.ok([...records.values()].every(record => !record.includes(token)));

  fixture.oidcHeader = "synthetic-oidc-replacement-value";
  assert.deepEqual(await memoryTools(context).execute(input, options), output);
  assert.equal(fixture.saves, 0);
});

for (const redeliveryIntake of [false, true]) {
test(`credential rotation redacts a previously saved key and history (intake=${redeliveryIntake})`, async () => {
  const context = await turn();
  const token = "synthetic-later-oidc-key";
  const input = { ...memoryInput, key: token };
  const options = { toolCallId: "save", messages: [] };
  const tools = memoryTools(context);
  await tools.onInputAvailable({ ...options, input });
  const output = await tools.execute(input, options);
  assert.equal(output.status, "saved");
  assert.equal(fixture.saves, 1);

  fixture.oidcHeader = token;
  if (redeliveryIntake) await tools.onInputAvailable({ ...options, input });
  await tools.execute(input, options);
  assert.equal(fixture.saves, 1);
  const { toolBudget } = await readAdminSession(context);
  const retained = toolBudget.calls[0].result.output;
  assert.equal(retained.status, "saved");
  assert.equal(retained.revision, 1);
  assert.ok(!JSON.stringify(toolBudget).includes(token));
  const raw = assistant(context, [{ type: "tool-saveMemory", toolCallId: "save", state: "output-available", input, output }]);
  const projected = projectAdminToolTurn(context.assistantId, toolBudget, raw, "completed", raw.parts);
  assert.equal(projected.message.parts[0].output.status, "saved");
  assert.equal(projected.message.parts[0].output.revision, 1);
  assert.ok(!JSON.stringify(projected).includes(token));
  const final = await finish(context, raw);
  assert.ok(!JSON.stringify(final).includes(token));
  assert.ok([...records.values()].every(record => !record.includes(token)));
});
}

for (const rejectionFirst of [false, true]) {
test(`overlapping redelivery preserves the redacted save (rejectionFirst=${rejectionFirst})`, async () => {
  const context = await turn();
  const token = "synthetic-overlapping-oidc-key";
  const input = { ...memoryInput, key: token };
  const options = { toolCallId: "save", messages: [] };
  const tools = memoryTools(context);
  let release;
  fixture.afterSave = () => new Promise(resolve => { release = resolve; });
  await tools.onInputAvailable({ ...options, input });
  const pending = tools.execute(input, options);
  while (!release) await setImmediate();
  fixture.oidcHeader = token;
  try {
    await tools.onInputAvailable({ ...options, input });
    if (rejectionFirst) await tools.execute(input, options);
  }
  finally { release(); }
  const output = await pending;
  assert.equal(output.status, "saved");
  assert.equal(output.revision, 1);
  assert.ok(!JSON.stringify(output).includes(token));
  assert.equal(fixture.saves, 1);
  const { toolBudget } = await readAdminSession(context);
  assert.ok(!JSON.stringify(toolBudget).includes(token));
  const final = await finish(context, assistant(context, [{
    type: "tool-saveMemory", toolCallId: "save", state: "output-available", input, output,
  }]));
  assert.equal(final.messages.at(-1).parts[0].output.status, "saved");
  assert.ok(!JSON.stringify(final).includes(token));
});
}

test("legacy redacted saves stay sanitized during tool redelivery after credential rotation", async () => {
  const context = await turn();
  const token = "synthetic-legacy-oidc-key";
  const input = { ...memoryInput, key: token };
  const options = { toolCallId: "save", messages: [] };
  const tools = memoryTools(context);
  await tools.onInputAvailable({ ...options, input });
  assert.equal((await tools.execute(input, options)).status, "saved");
  const [key, raw] = [...records].find(([, raw]) => JSON.parse(raw).id === context.id);
  const legacy = JSON.parse(raw);
  legacy.toolBudget.calls[0].input = { key: "rejected-memory", kind: "context", text: "Sensitive content was not saved." };
  records.set(key, JSON.stringify(legacy));
  fixture.oidcHeader = "synthetic-rotated-oidc-value";
  const output = await tools.execute(input, options);
  assert.equal(output.status, "saved");
  assert.equal(output.revision, 1);
  assert.equal(output.key, "[redacted]");
  assert.equal(fixture.saves, 1);
  assert.ok(!JSON.stringify(await readAdminSession(context)).includes(token));
  const final = await finish(context, assistant(context, [{
    type: "tool-saveMemory", toolCallId: "save", state: "output-available", input, output,
  }]));
  assert.ok(!JSON.stringify(final).includes(token));
});

function modelFromCalls(calls) {
  return new MockLanguageModelV4({
    doStream: {
      stream: convertArrayToReadableStream([
        { type: "stream-start", warnings: [] },
        ...calls.flatMap(({ name, id, input }) => [
          { type: "tool-input-start", id, toolName: name },
          { type: "tool-input-delta", id, delta: JSON.stringify(input) },
          { type: "tool-input-end", id },
          { type: "tool-call", toolCallId: id, toolName: name, input: JSON.stringify(input) },
        ]),
        {
          type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" },
          usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
        },
      ]),
    },
  });
}

for (const saveFirst of [true, false]) {
  test(`the installed WorkflowAgent charges all accepted inputs before execution (saveFirst=${saveFirst})`, async () => {
    const context = await turn();
    const accepted = [];
    const executions = [];
    const dispatches = [];
    const calls = [
      { name: "saveMemory", id: "save", input: memoryInput },
      { name: "getSupportTickets", id: "lookup", input: { assignee: "ü".repeat(12000) } },
    ];
    if (!saveFirst) calls.reverse();
    calls.splice(1, 0, { name: "saveMemory", id: "invalid", input: { text: "invalid" } });
    const build = (name, inputSchema, maximumBytes) => tool({
      inputSchema,
      onInputAvailable: async ({ input, toolCallId }) => {
        await acceptAdminToolInput(context, name, toolCallId, input);
        accepted.push(toolCallId);
        // Replaying a completed input checkpoint must not charge it twice.
        await acceptAdminToolInput(context, name, toolCallId, input);
      },
      execute: async (_input, { toolCallId }) => {
        assert.deepEqual(accepted, calls.filter(call => call.id !== "invalid").map(call => call.id));
        executions.push(toolCallId);
        try {
          await reserve(context, toolCallId, maximumBytes);
          dispatches.push(toolCallId);
          return {};
        } catch (error) {
          assert.ok(error instanceof AdminToolBudgetError);
          return { error: error.message };
        }
      },
    });
    const agent = new WorkflowAgent({
      model: modelFromCalls(calls), stopWhen: stepCountIs(1),
      tools: {
        getSupportTickets: build("getSupportTickets", z.strictObject({ assignee: z.string() }), 262144),
        saveMemory: build("saveMemory", z.strictObject({ key: z.string(), kind: z.literal("preference"), text: z.string() }), 1024),
      },
    });
    const result = await agent.stream({ messages: [{ role: "user", content: "Budget fixture" }] });
    assert.ok(!("error" in result));
    assert.deepEqual(executions.sort(), ["lookup", "save"]);
    assert.deepEqual(dispatches, []);
    assert.equal((await readAdminSession(context)).toolBudget.denied, true);
  });
}

test("a large ordinary result is charged before an effect in a later batch", async () => {
  const context = await turn();
  const output = { text: "a".repeat(32 * 1024) };
  const detail = { type: "tool-getSupportTickets", toolCallId: "lookup", input: {}, state: "output-available", output };
  await acceptAdminToolInput(context, "getSupportTickets", "lookup", {});
  await reserve(context, "lookup", 262144);
  await recordAdminToolOutput(context, "lookup", output);
  await save(context);
  await assert.rejects(reserve(context, "save"), AdminToolBudgetError);
  const final = await finish(context, assistant(context, [detail]));
  assert.equal(final.lastTurnState, "failed");
  assert.equal(final.messages.at(-1).parts.length, 1);
  assert.ok(bytes(final.messages.at(-1)) <= ADMIN_ANALYSIS_MESSAGE_BYTES);
});

test("a large ordinary lookup executed first denies the later save in the same model batch", async () => {
  const context = await turn();
  await acceptAdminToolInput(context, "getSupportTickets", "lookup", {});
  await save(context);
  await reserve(context, "lookup", 262144);
  await assert.rejects(recordAdminToolOutput(context, "lookup", { detail: "ü".repeat(12000) }), AdminToolBudgetError);
  await assert.rejects(reserve(context, "save"), AdminToolBudgetError);
  const final = await finish(context);
  assert.equal(final.lastTurnState, "failed");
  assert.ok(final.messages.at(-1).parts.every(part => part.type === "text"));
});

test("large analysis-mode lookups are refused before emission and a committed save survives oversized prose", async () => {
  const context = await turn();
  await save(context);
  await acceptAdminToolInput(context, "getSupportTickets", "lookup", {});
  await reserve(context, "save");
  await reserve(context, "lookup", 262144);
  await recordAdminToolOutput(context, "save", savedOutput);
  await assert.rejects(recordAdminToolOutput(context, "lookup", { detail: "ü".repeat(12000) }), AdminToolBudgetError);
  await assert.rejects(reserve(context, "missing"), AdminToolBudgetError);
  const raw = assistant(context, [
    { type: "text", text: "ü".repeat(13000) },
    { type: "tool-saveMemory", toolCallId: "save", input: memoryInput, state: "output-available", output: { status: "failed" } },
    { type: "tool-saveMemory", toolCallId: "save", input: memoryInput, state: "output-available", output: { status: "failed" } },
  ]);
  const final = await finish(context, raw);
  const reply = final.messages.at(-1);
  assert.equal(final.lastTurnState, "failed");
  assert.deepEqual(reply.parts.filter(part => part.type === "tool-saveMemory").map(part => part.output), [savedOutput]);
  assert.equal(reply.parts.filter(part => part.type === "text").length, 1);
  assert.ok(bytes(reply) <= ADMIN_ANALYSIS_MESSAGE_BYTES);
});

test("two accepted operations compete for the last reservation and preserve the winner", async () => {
  const context = await turn();
  await acceptAdminToolInput(context, "getSupportTickets", "lookup", {});
  await reserve(context, "lookup", 262144);
  await recordAdminToolOutput(context, "lookup", { text: "a".repeat(20300) });
  await save(context, "first");
  await save(context, "second");
  const reservations = await Promise.allSettled(["first", "second"].map(id => reserve(context, id)));
  assert.equal(reservations.filter(result => result.status === "fulfilled").length, 1);
  const winner = reservations[0].status === "fulfilled" ? "first" : "second";
  await recordAdminToolOutput(context, winner, savedOutput);
  const final = await finish(context);
  assert.deepEqual(final.messages.at(-1).parts.filter(part => part.type === "tool-saveMemory").map(part => part.toolCallId), [winner]);
});

test("input replay is idempotent, altered digests are denied, and another run cannot reserve or record", async () => {
  const context = await turn();
  await save(context, "__proto__");
  await acceptAdminToolInput(context, "saveMemory", "__proto__", { text: memoryInput.text, kind: memoryInput.kind, key: memoryInput.key });
  assert.equal((await readAdminSession(context)).toolBudget.calls.length, 1);
  await assert.rejects(reserve({ ...context, runId: "another-run" }, "__proto__"), { status: 409 });
  await reserve(context, "__proto__");
  await recordAdminToolOutput(context, "__proto__", savedOutput);
  await recordAdminToolOutput(context, "__proto__", { key: "period", revision: 1, status: "saved" });
  await assert.rejects(recordAdminToolOutput(context, "__proto__", { ...savedOutput, revision: 2 }), AdminToolBudgetError);
  await acceptAdminToolInput(context, "saveMemory", "__proto__", { ...memoryInput, text: "A changed input" });
  await assert.rejects(reserve(context, "__proto__"), AdminToolBudgetError);
  const final = await finish(context);
  assert.deepEqual(final.messages.at(-1).parts[0].input, memoryInput);
});

test("a new admission leaves room for historical placeholders to grow into terminal receipts", async () => {
  const context = await turn("a".repeat(105800));
  await save(context);
  await reserve(context, "save");
  const pending = await finish(context);
  const follow = user("follow", "Continue");
  assert.equal(pending.messages.at(-1).parts[0].state, "input-available");
  assert.ok(bytes([...pending.messages, follow]) + 1 + ADMIN_ANALYSIS_MESSAGE_BYTES < 128 * 1024);
  await assert.rejects(reserveAdminTurn(context, pending.revision, follow), { status: 413 });
});

test("script accounting uses aggregate UTF-8 bytes and accepted calls cannot exceed the part cap", async () => {
  const scriptContext = await turn();
  const script = { mode: "script", script: "ü".repeat(2049), description: "Bound text", artifactIds: [] };
  await acceptAdminToolInput(scriptContext, "bash", "one", script);
  await acceptAdminToolInput(scriptContext, "bash", "two", script);
  await assert.rejects(reserve(scriptContext, "one", 3072), AdminToolBudgetError);

  const partsContext = await turn();
  for (let index = 0; index < 99; index++) await acceptAdminToolInput(partsContext, "getAllCategories", String(index), {});
  await save(partsContext);
  assert.equal((await readAdminSession(partsContext)).toolBudget.calls.length, 99);
  await assert.rejects(reserve(partsContext, "save"), AdminToolBudgetError);
});


test("a rejected sensitive operation retains only its safe placeholder in canonical history",async()=>{
  const context=await turn();
  const input={key:"customer",kind:"context",text:"customer@example.invalid"};
  const retainedInput={key:"rejected-memory",kind:"context",text:"Sensitive content was not saved."};
  await acceptAdminToolInput(context,"saveMemory","save",input,{retainedInput});
  await reserve(context,"save");
  const output={operationId:operationIdFor(context,"save"),assistantId:context.assistantId,toolCallId:"save",
    status:"failed",message:"Sensitive content was not saved."};
  await recordAdminToolOutput(context,"save",output);
  const raw=assistant(context,[{type:"tool-saveMemory",toolCallId:"save",state:"output-available",input,output}]);
  const result=await finish(context,raw);
  assert.deepEqual(result.messages.at(-1).parts[0].input,retainedInput);
  assert.ok(!JSON.stringify(result).includes(input.text));
});

test("projection still fails for accepted tools without results and untrusted error frames", async () => {
  const context = await turn();
  await save(context);
  await reserve(context, "save");
  await recordAdminToolOutput(context, "save", savedOutput);
  const budget = (await readAdminSession(context)).toolBudget;
  const savePart = { type: "tool-saveMemory", toolCallId: "save", state: "output-available", input: memoryInput, output: savedOutput };
  const errorPart = { type: "tool-getSupportTickets", toolCallId: "rejected", state: "output-error", input: null, errorText: "private tool error" };
  const project = (parts, value = budget) => projectAdminToolTurn(context.assistantId, value, assistant(context, parts), "completed");
  const corrected = project([savePart, errorPart]);
  assert.equal(corrected.state, "completed");
  assert.deepEqual(corrected.message.parts, [savePart]);
  for (const part of [
    { ...errorPart, type: "dynamic-tool", toolName: "unknown" },
    { ...errorPart, providerExecuted: true },
    { ...errorPart, toolCallId: "" },
    { ...errorPart, errorText: undefined },
    { ...errorPart, input: {} },
    { ...errorPart, state: "input-available" },
  ]) {
    const final = project([savePart, part]);
    assert.equal(final.state, "failed");
    assert.doesNotMatch(JSON.stringify(final.message), /private tool error/);
  }
  await acceptAdminToolInput(context, "getSupportTickets", "lookup", {});
  await reserve(context, "lookup");
  const accepted = (await readAdminSession(context)).toolBudget;
  assert.equal(project([savePart], accepted).state, "failed");
  assert.equal(project([savePart, { ...errorPart, toolCallId: "lookup" }], accepted).state, "failed");
  assert.equal(project([{ ...errorPart, type: "dynamic-tool", toolName: "unknown", toolCallId: "save" }]).state, "failed");
});
