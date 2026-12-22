import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { APICallError, gateway as realGateway } from "ai";

const runtime = globalThis.adminModelFixture = {};
const lib = new URL("../lib/", import.meta.url);
const modelURL = new URL("admin-model.ts", lib).href;
const aiURL = JSON.stringify(import.meta.resolve("ai"));
const source = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve(specifier, context, next) {
  if (!context.parentURL?.startsWith(lib.href)) return next(specifier, context);
  if (specifier === "server-only") return source("");
  if (specifier === "next/headers") return source("export function cookies(){throw Error('unexpected cookie read')}");
  if (specifier === "ai" && (context.parentURL === modelURL || context.parentURL === new URL("model-stream.ts", lib).href)) return source(`
    export * from ${aiURL};
    export const gateway = id => globalThis.adminModelFixture.gateway(id);
  `);
  if (specifier.startsWith(".")) return { url: new URL(specifier + ".ts", context.parentURL).href, shortCircuit: true };
  return next(specifier, context);
} });

process.env.KV_REST_API_URL = "https://redis.invalid";
process.env.KV_REST_API_TOKEN = "offline";
process.env.ADMIN_PASSWORD = "offline-admin-fixture";
const { AdminModel } = await import("../lib/admin-model.ts");
const { createAdminAgent } = await import("../lib/admin-agent.ts");
const owner = { id: "session", ownerHash: "a".repeat(64) };
const messages = [{ role: "user", content: "Show current store records" }];
const usage = { inputTokens: { total: 1 }, outputTokens: { total: 1 } };

beforeEach(() => {
  Object.assign(runtime, {
    revoked: false, unavailable: false, authReads: 0, calls: 0, fail: true, revokeOnFailure: false,
    gateway(id) {
      assert.equal(id, "openai/gpt-5.4-mini");
      return {
        async doStream() {
          runtime.calls++;
          if (runtime.fail && runtime.calls === 1) {
            runtime.revoked = runtime.revokeOnFailure;
            throw new APICallError({ message: "temporary provider error", url: "https://model.invalid", requestBodyValues: {}, statusCode: 503, isRetryable: true });
          }
          return { stream: new ReadableStream({ start(controller) {
            for (const part of [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "text" }, { type: "text-delta", id: "text", delta: "Available" },
              { type: "text-end", id: "text" }, { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
            ]) controller.enqueue(part);
            controller.close();
          } }) };
        },
        async doGenerate() { runtime.calls++; return { content: [], usage }; },
      };
    },
  });
});
globalThis.fetch = async (url, init) => {
  assert.equal(url, process.env.KV_REST_API_URL, "Provider requests use the offline mock");
  assert.equal(JSON.parse(init.body)[0], "EVAL");
  runtime.authReads++;
  if (runtime.unavailable) throw Error("sensitive Redis details");
  return Response.json({ result: runtime.revoked ? null : JSON.stringify({ id: owner.id, expiresAt: Date.now() + 60000 }) });
};

function revokeDuringLookup(t, targetRead) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (...args) => {
    const reply = await fetch(...args);
    if (runtime.authReads === targetRead) {
      runtime.revoked = true;
      t.mock.timers.tick(6001);
    }
    return reply;
  });
}

for (const method of ["doStream", "doGenerate"]) {
  test(`${method} rejects a pre-logout reply held for 6001ms before provider dispatch`, async t => {
    runtime.fail = false;
    revokeDuringLookup(t, 1);
    await assert.rejects(new AdminModel(owner)[method]({ prompt: [] }), { message: "Admin access expired." });
    assert.equal(runtime.calls, 0);
    assert.equal(runtime.authReads, 2);
  });
}

test("a delayed positive on the real SDK retry cannot authorize another provider dispatch", async t => {
  revokeDuringLookup(t, 3); // prepareStep, first provider attempt, retry
  await assert.rejects(createAdminAgent(owner).stream({ messages }), /Admin access expired/);
  assert.equal(runtime.calls, 1);
  assert.equal(runtime.authReads, 4);
});

test("the real SDK retries transient model failures with a fresh authorization check", async () => {
  const result = await createAdminAgent(owner).stream({ messages });
  assert.ok(!("error" in result));
  assert.equal(runtime.calls, 2);
  assert.equal(runtime.authReads, 3); // prepareStep plus each provider attempt
});

test("logout between the real SDK's retry attempts prevents another provider dispatch", async () => {
  runtime.revokeOnFailure = true;
  await assert.rejects(createAdminAgent(owner).stream({ messages }), /Admin access expired/);
  assert.equal(runtime.calls, 1);
  assert.equal(runtime.authReads, 3);
});

test("serialized model identities reauthorize on redelivery and never include credentials in the prompt", async () => {
  const model = new AdminModel(owner);
  const data = AdminModel[Symbol.for("workflow-serialize")](model);
  assert.deepEqual(data, owner);
  const restored = AdminModel[Symbol.for("workflow-deserialize")](data);
  runtime.revoked = true;
  await assert.rejects(restored.doStream({ prompt: [] }), /access expired/i);
  await assert.rejects(restored.doGenerate({ prompt: [] }), /access expired/i);
  assert.equal(runtime.calls, 0);
  assert.equal(runtime.authReads, 2);
  assert.deepEqual(model.supportedUrls, realGateway(model.modelId).supportedUrls);
});

test("a failed auth lookup never dispatches or leaks the underlying service error", async () => {
  runtime.unavailable = true;
  await assert.rejects(new AdminModel(owner).doStream({ prompt: [] }), { message: "Admin access could not be verified." });
  assert.equal(runtime.calls, 0);
});

const { modelFaultEnabled } = await import("../lib/model-stream.ts");
test("controlled model faults are allowed only in local Development or Vercel Preview", () => {
  for (const VERCEL_ENV of ["production", "development", "unknown"]) {
    assert.equal(modelFaultEnabled({ VERCEL_ENV, NODE_ENV: "development" }), false);
  }
  assert.equal(modelFaultEnabled({ VERCEL_ENV: "preview", NODE_ENV: "production" }), true);
  assert.equal(modelFaultEnabled({ NODE_ENV: "development" }), true);
  assert.equal(modelFaultEnabled({ NODE_ENV: "production" }), false);
  assert.equal(modelFaultEnabled({ NODE_ENV: "test" }), false);
});
