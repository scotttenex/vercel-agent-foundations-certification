import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createShoppingUIStream, createShoppingReplayStream, isAllowedShoppingOrigin } from "../lib/shopping-http.ts";

const parts = [
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", text: "Hello" },
  { type: "text-end", id: "t" },
  { type: "finish" },
];
const readable = chunks => new ReadableStream({ start(controller) { chunks.forEach(chunk => controller.enqueue(chunk)); controller.close(); } });

test("wire cursors count orphan deltas and duplicate ends before framing repair", async () => {
  const raw = [parts[1], parts[2], parts[2], parts[3]];
  const expected = [
    { type: "start", messageId: "stable" }, { type: "start-step" },
    { type: "text-delta", id: "t", delta: "Hello" }, parts[2], parts[2],
    { type: "finish-step" }, { type: "finish" },
  ];
  for (let cursor = 0; cursor <= expected.length; cursor++) {
    const run = { readable: readable(raw), returnValue: Promise.resolve() };
    assert.deepEqual(await Array.fromAsync(createShoppingReplayStream(run, "stable", cursor)), expected.slice(cursor));
  }
});

test("EOF before the advertised tail fails even when the tail lookup finishes after EOF", async () => {
  for (const strict of [true, false]) {
    const stream = readable(parts.slice(0, 3));
    const tail = Promise.withResolvers();
    stream.getTailIndex = () => tail.promise;
    const run = { readable: stream, returnValue: Promise.resolve() };
    const replay = Array.fromAsync(createShoppingReplayStream(run, "stable", 0, strict));
    await setImmediate();
    tail.resolve(3);
    if (strict) await assert.rejects(replay);
    else {
      const chunks = await replay;
      assert.deepEqual(chunks.slice(-2).map(chunk => chunk.type), ["error", "finish"]);
      assert.equal(chunks.filter(chunk => chunk.type === "error").length, 1);
    }
  }
});

test("strict replay propagates the original source and tail errors", async () => {
  const failure = new Error("private marker");
  for (const stream of [
    new ReadableStream({ start(controller) { controller.error(failure); } }),
    Object.assign(readable([]), { getTailIndex: async () => { throw failure; } }),
  ]) {
    const run = { readable: stream, returnValue: Promise.resolve() };
    await assert.rejects(Array.fromAsync(createShoppingReplayStream(run, "stable", 0, true)), error => error === failure);
  }
});

test("failed terminal replay drains the persisted tail and preserves every UI cursor", async () => {
  const raw = parts.slice(0, 3);
  function persisted() {
    const stream = new ReadableStream({ start(controller) { raw.forEach(part => controller.enqueue(part)); } });
    stream.getTailIndex = async () => raw.length - 1;
    return { readable: stream, returnValue: Promise.reject(new Error("private marker")) };
  }
  const full = await Array.fromAsync(createShoppingReplayStream(persisted(), "stable"));
  assert.equal(full.filter(chunk => chunk.type === "error").length, 1);
  assert.ok(full.some(chunk => chunk.type === "text-delta"));
  for (let cursor = 0; cursor <= full.length; cursor++) {
    assert.deepEqual(await Array.fromAsync(createShoppingReplayStream(persisted(), "stable", cursor)), full.slice(cursor));
  }
});

test("text streams before run completion, but the finish waits for its outcome", async () => {
  const completion = Promise.withResolvers();
  const reader = createShoppingUIStream({ readable: readable(parts), returnValue: completion.promise }).getReader();
  const chunks = [];
  while (!chunks.some(chunk => chunk.type === "text-delta")) chunks.push((await reader.read()).value);
  let ended = false;
  const remaining = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) { ended = true; return; }
      chunks.push(value);
    }
  })();
  await setImmediate();
  assert.equal(ended, false);
  assert.equal(chunks.some(chunk => chunk.type === "finish"), false);
  completion.resolve({});
  await remaining;
  assert.equal(chunks.filter(chunk => chunk.type === "finish").length, 1);
  assert.equal(chunks.some(chunk => chunk.type === "error"), false);
});

test("a rejected completion produces one sanitized error and one finish", async () => {
  for (const explicitError of [false, true]) {
    const source = explicitError ? [...parts.slice(0, 3), { type: "error", error: new Error("private marker") }] : parts;
    const chunks = await Array.fromAsync(createShoppingUIStream({ readable: readable(source), returnValue: Promise.reject(new Error("private marker")) }));
    assert.equal(chunks.filter(chunk => chunk.type === "error").length, 1);
    assert.equal(chunks.filter(chunk => chunk.type === "finish").length, 1);
    assert.ok(!JSON.stringify(chunks).includes("private marker"));
  }
});

test("a source read failure is sanitized and a later run rejection is observed", async () => {
  const completion = Promise.withResolvers();
  const chunks = await Array.fromAsync(createShoppingUIStream({
    readable: new ReadableStream({ start(controller) { controller.error(new Error("private marker")); } }),
    returnValue: completion.promise,
  }));
  completion.reject(new Error("late private marker"));
  await setImmediate();
  assert.equal(chunks.filter(chunk => chunk.type === "error").length, 1);
  assert.equal(chunks.filter(chunk => chunk.type === "finish").length, 1);
  assert.ok(!JSON.stringify(chunks).includes("private marker"));
});

test("a failed run ends a reader even if its source never closes", { timeout: 1000 }, async () => {
  let cancelled = 0;
  const chunks = await Array.fromAsync(createShoppingUIStream({
    readable: new ReadableStream({ cancel() { cancelled++; } }),
    returnValue: Promise.reject(new Error("private marker")),
  }));
  assert.equal(chunks.filter(chunk => chunk.type === "error").length, 1);
  assert.equal(chunks.filter(chunk => chunk.type === "finish").length, 1);
  assert.equal(cancelled, 1);
});

test("disconnect cancels only the reader and observes a later workflow failure", async () => {
  const completion = Promise.withResolvers();
  let cancelled = 0;
  const reader = createShoppingUIStream({
    readable: new ReadableStream({ cancel() { cancelled++; } }),
    returnValue: completion.promise,
  }).getReader();
  await reader.read();
  await reader.cancel();
  completion.reject(new Error("late failure"));
  await setImmediate();
  assert.equal(cancelled, 1);
});

test("disconnect while waiting for completion does not write to a cancelled stream", async () => {
  const completion = Promise.withResolvers();
  const reader = createShoppingUIStream({ readable: readable(parts), returnValue: completion.promise }).getReader();
  let finished = false;
  const draining = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      finished ||= value.type === "finish";
    }
  })();
  await setImmediate();
  await reader.cancel();
  completion.reject(new Error("late failure"));
  await draining;
  await setImmediate();
  assert.equal(finished, false);
});

test("production origins remain exact and missing Origin stays supported", () => {
  assert.equal(isAllowedShoppingOrigin(null, "https://shop.example/api/chat", false), true);
  assert.equal(isAllowedShoppingOrigin("https://shop.example", "https://shop.example/api/chat", false), true);
  for (const origin of ["https://other.example", "https://shop.example:444", "http://shop.example", "https://shop.example/path", "null"]) {
    assert.equal(isAllowedShoppingOrigin(origin, "https://shop.example/api/chat", false), false);
  }
  assert.equal(isAllowedShoppingOrigin("http://127.0.0.1:3000", "http://localhost:3000/api/chat", false), false);
});
