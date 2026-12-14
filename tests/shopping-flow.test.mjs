import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
const runtime = globalThis.shoppingFlowFixture = {};
const source = text => ({ url: `data:text/javascript,${encodeURIComponent(text)}`, shortCircuit: true });
const flowURL = new URL("../lib/workflows/chat-flow.ts", import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL === flowURL) {
    if (specifier === "workflow") return source(`export const getWritable=()=>undefined; export const getWorkflowMetadata=()=>({workflowRunId:"original-run"})`);
    if (specifier === "../agent") return source(`export const createShoppingAgent=()=>({stream:async()=>{if(globalThis.shoppingFlowFixture.modelError)throw Error("model failed");return {messages:[]}}})`);
    if (specifier === "../shopping-completion") return source(`export async function finalizeShoppingTurn(context,failed){const r=globalThis.shoppingFlowFixture;r.calls.push({context,failed});if(r.storageError)throw Error("storage unavailable");return failed?"failed":r.state}`);
  }
  return next(specifier, context);
} });
const { chatFlow } = await import(flowURL);
const messages = [{ id: "user", role: "user", parts: [{ type: "text", text: "Find mugs" }] }];
const context = { id: "session", ownerHash: "owner", messageId: "user", assistantId: "assistant" };
beforeEach(() => Object.assign(runtime, { calls: [], state: "completed", modelError: false, storageError: false }));
test("a bounded failed response fails its run after saving exactly once", async () => {
  runtime.state = "failed";
  await assert.rejects(chatFlow(messages, context));
  assert.equal(runtime.calls.length, 1);
  assert.equal(runtime.calls[0].context.runId, "original-run");
});
test("a finalization storage failure is not reclassified as a model failure", async () => {
  runtime.storageError = true;
  await assert.rejects(chatFlow(messages, context), /storage unavailable/);
  assert.deepEqual(runtime.calls.map(c => c.failed), [false]);
});
test("a model failure saves available failed history once", async () => {
  runtime.modelError = true;
  await assert.rejects(chatFlow(messages, context), /model failed/);
  assert.deepEqual(runtime.calls.map(c => c.failed), [true]);
});
test("a completed response saves its original identity once", async () => {
  await chatFlow(messages, context);
  assert.deepEqual(runtime.calls.map(c => c.failed), [false]);
});
