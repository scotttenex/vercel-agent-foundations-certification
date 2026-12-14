import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { setImmediate } from "node:timers/promises";

// Keep the real Workflow transform, framing repair and AI SDK reader. Only
// substitute the two durable boundaries, run storage and session persistence.
const context = { id: "session", ownerHash: "owner", messageId: "user", assistantId: "stable", runId: "run" };
const fixture = globalThis.shoppingCompletionFixture = {};
const source = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
const moduleURL = new URL("../lib/shopping-completion.ts", import.meta.url);
const hooks = registerHooks({
  resolve(specifier, options, nextResolve) {
    if (options.parentURL === moduleURL.href) {
      if (specifier === "workflow/api") return source("export const getRun = id => globalThis.shoppingCompletionFixture.getRun(id)");
      if (specifier === "./shopping-session") return source("export const finishTurn = (...args) => globalThis.shoppingCompletionFixture.finishTurn(...args)");
      if (specifier === "./shopping-http") return { url: new URL("./shopping-http.ts", moduleURL).href, shortCircuit: true };
    }
    return nextResolve(specifier, options);
  },
});
const { finalizeShoppingTurn } = await import(moduleURL);
hooks.deregister();

const parts = [
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", text: "A useful answer" },
  { type: "text-end", id: "t" },
];
function persisted(chunks = parts, tail = chunks.length - 1) {
  return Object.assign(ReadableStream.from(chunks), { getTailIndex: async () => tail });
}
beforeEach(() => {
  fixture.stream = persisted();
  fixture.writes = [];
  fixture.savedState = undefined;
  fixture.getRun = runId => {
    assert.equal(runId, context.runId);
    return { getReadable(options) {
      assert.deepEqual(options, { startIndex: 0 });
      return fixture.stream;
    } };
  };
  fixture.finishTurn = async (id, owner, messageId, message, state, runId) => {
    assert.deepEqual([id, owner, messageId, runId], [context.id, context.ownerHash, context.messageId, context.runId]);
    fixture.writes.push({ message, state });
    return { turns: { [messageId]: { state: fixture.savedState ?? state } } };
  };
});

for (const [damage, chunks] of [
  ["a duplicate text-end", [...parts, parts[2]]],
  ["an orphan text-delta", parts.slice(1)],
]) {
  test(`durable reconstruction repairs ${damage} and saves the answer once`, async () => {
    fixture.stream = persisted(chunks);
    const state = await finalizeShoppingTurn(context, false);
    assert.equal(fixture.writes.length, 1);
    const [write] = fixture.writes;
    assert.equal(write.message.id, context.assistantId);
    assert.deepEqual(write.message.parts.filter(p => p.type === "text").map(p => [p.text, p.state]), [["A useful answer", "done"]]);
    assert.equal(write.state, "completed");
    assert.equal(state, "completed");
  });
}

for (const [reason, makeStream] of [
  ["a tail advertising 100001 raw chunks", () => persisted([], 100000)],
  ["irreparable tool framing", () => persisted([...parts, { type: "tool-input-delta", id: "private marker", delta: "{}" }])],
]) {
  test(`${reason} saves a single bounded failed assistant under the reserved ID`, async () => {
    for (const failed of [false, true]) {
      fixture.stream = makeStream();
      fixture.writes = [];
      assert.equal(await finalizeShoppingTurn(context, failed), "failed");
      assert.equal(fixture.writes.length, 1);
      const [{ message, state }] = fixture.writes;
      assert.equal(state, "failed");
      assert.equal(message.id, context.assistantId);
      assert.equal(message.role, "assistant");
      assert.equal(message.parts.length, 1);
      assert.equal(message.parts[0].type, "text");
      assert.ok(message.parts[0].text.length > 0 && message.parts[0].text.length < 200);
      assert.doesNotMatch(JSON.stringify(message), /private marker|A useful answer/);
    }
  });
}

test("finalization returns the saved state when storage substitutes a failed response", async () => {
  fixture.savedState = "failed";
  assert.equal(await finalizeShoppingTurn(context, false), "failed");
  assert.equal(fixture.writes.length, 1);
});

async function* interruptedRead() {
  yield* parts;
  throw new Error("private marker");
}
for (const [reason, makeStream, failed = false] of [
  ["tail lookup failure", () => Object.assign(persisted(), { getTailIndex: async () => { throw new Error("Response stream exceeded its limit."); } })],
  ["read failure on a failed run", () => persisted(interruptedRead(), parts.length), true],
  ["premature EOF", () => persisted(parts, parts.length)],
  ["truncation at the 100000 chunk limit", () => persisted([], 99999)],
  ["incomplete text", () => persisted(parts.slice(0, 2))],
]) {
  test(`${reason} leaves the turn retryable and preserves the later answer`, async () => {
    fixture.stream = makeStream();
    await assert.rejects(finalizeShoppingTurn(context, failed), /could not be saved/);
    assert.equal(fixture.writes.length, 0);
    fixture.stream = persisted();
    assert.equal(await finalizeShoppingTurn(context, failed), failed ? "failed" : "completed");
    assert.equal(fixture.writes.length, 1);
    assert.ok(fixture.writes[0].message.parts.some(part => part.text === "A useful answer"));
  });
}

test("a stalled persisted snapshot times out without finishing the turn", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fixture.stream = Object.assign(new ReadableStream(), { getTailIndex: async () => 0 });
  const result = assert.rejects(finalizeShoppingTurn(context, false), /could not be saved/);
  await setImmediate();
  t.mock.timers.tick(5000);
  await result;
  assert.equal(fixture.writes.length, 0);
});
