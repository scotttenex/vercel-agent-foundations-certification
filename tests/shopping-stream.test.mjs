import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  createShoppingUIStream, createShoppingReplayStream, isAllowedShoppingOrigin,
  RESPONSE_ERROR, shoppingSnapshot, ShoppingStreamOverflowError,
} from "../lib/shopping-http.ts";

const parts = [
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", text: "Hello" },
  { type: "text-end", id: "t" },
  { type: "finish" },
];
const readable = chunks => new ReadableStream({ start(controller) { chunks.forEach(chunk => controller.enqueue(chunk)); controller.close(); } });

const rawLimit = 100_000;
const hidden = { type: "commit-step", commitAttemptId: "padding" };
const wirePrefix = [
  { type: "start", messageId: "stable" }, { type: "start-step" }, parts[0],
  { type: "text-delta", id: "t", delta: "Hello" },
  { type: "text-delta", id: "t", delta: " at the limit" }, parts[2],
];
const overflowEnd = [{ type: "finish-step" }, { type: "error", errorText: RESPONSE_ERROR }, { type: "finish" }];

// Generate hidden raw parts on demand so the boundary is far beyond the UI
// cursor without queuing 100,000 objects or accumulating a large text string.
function longRun({ count = rawLimit + 1, advertised = count, close = false, returnValue = Promise.resolve() } = {}) {
  const run = { returnValue, pulls: 0, readerCancels: 0, workflowCancels: 0, cancel() { this.workflowCancels++; } };
  run.readable = new ReadableStream({
    async pull(controller) {
      const n = ++run.pulls;
      // Let an already-terminal run advertise its tail before the first read.
      if (n === 1) await setImmediate();
      if (run.readerCancels) return;
      if (n > count) {
        if (close) controller.close();
        return;
      }
      if (n === 1) controller.enqueue(parts[0]);
      else if (n === 3) controller.enqueue(parts[1]);
      else if (n === rawLimit - 1) controller.enqueue({ ...parts[1], text: " at the limit" });
      else if (n === rawLimit) controller.enqueue(parts[2]);
      else if (n > rawLimit) controller.enqueue({ ...parts[1], text: "discard me" });
      else controller.enqueue(hidden);
    },
    cancel() { run.readerCancels++; },
  }, { highWaterMark: 0 });
  run.readable.getTailIndex = async () => advertised - 1;
  return run;
}

test("durable snapshots reject oversized tails before acquiring a reader", () => {
  const { readable } = longRun();
  assert.throws(() => shoppingSnapshot(readable, rawLimit + 1), ShoppingStreamOverflowError);
  assert.equal(readable.locked, false);
});

test("live overflow ends before workflow completion and matches already-terminal replay", { timeout: 20_000 }, async () => {
  const completion = Promise.withResolvers();
  const live = longRun({ returnValue: completion.promise });
  const chunks = [];
  try {
    for await (const chunk of createShoppingReplayStream(live, "stable")) {
      assert.notEqual(chunk.delta, "discard me");
      chunks.push(chunk);
    }
    assert.deepEqual(chunks, [...wirePrefix, ...overflowEnd]);
    assert.equal(live.pulls, rawLimit + 1);
    assert.equal(live.readerCancels, 1);
    assert.equal(live.workflowCancels, 0);
  } finally {
    completion.reject(new Error("late private marker"));
  }

  const terminal = longRun();
  assert.deepEqual(await Array.fromAsync(createShoppingReplayStream(terminal, "stable")), chunks);
  assert.equal(terminal.pulls, rawLimit);
  assert.equal(terminal.readerCancels, 1);
});

test("reconnect uses the consumed UI cursor and an oversized tail proves overflow without another part", { timeout: 15_000 }, async () => {
  const completion = Promise.withResolvers();
  const live = longRun({ returnValue: completion.promise });
  const reader = createShoppingReplayStream(live, "stable").getReader();
  const consumed = [];
  while (consumed.length < 4) consumed.push((await reader.read()).value);
  await reader.cancel();
  await setImmediate();
  assert.deepEqual(consumed, wirePrefix.slice(0, consumed.length));
  assert.equal(live.readerCancels, 1);
  assert.equal(live.workflowCancels, 0);
  completion.resolve();

  const terminal = longRun({ count: rawLimit, advertised: rawLimit + 1 });
  const suffix = await Array.fromAsync(createShoppingReplayStream(terminal, "stable", consumed.length));
  assert.deepEqual(suffix, [...wirePrefix.slice(consumed.length), ...overflowEnd]);
  assert.equal(terminal.pulls, rawLimit);
});

test("exactly 100000 raw parts succeed with EOF or an exact terminal tail", { timeout: 20_000 }, async () => {
  for (const close of [true, false]) {
    const run = longRun({ count: rawLimit, close });
    if (close) delete run.readable.getTailIndex;
    assert.deepEqual(await Array.fromAsync(createShoppingReplayStream(run, "stable")), [
      ...wirePrefix, { type: "finish-step" }, { type: "finish" },
    ]);
  }
});

test("an oversized tail reported after EOF at the limit still proves overflow", { timeout: 15_000 }, async () => {
  const completion = Promise.withResolvers();
  const run = longRun({ count: rawLimit, advertised: rawLimit + 1, close: true, returnValue: completion.promise });
  const reader = createShoppingReplayStream(run, "stable", 0, true).getReader();
  for (const expected of wirePrefix) assert.deepEqual((await reader.read()).value, expected);
  const result = (async () => {
    assert.equal((await reader.read()).value.type, "finish-step");
    await assert.rejects(reader.read(), ShoppingStreamOverflowError);
  })();
  await setImmediate();
  assert.equal(run.pulls, rawLimit + 1);
  completion.resolve();
  await result;
});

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

test("overflow drains a committed retry's entire UI batch before applying reconnect cursors", { timeout: 45000 }, async () => {
  const edge = [
    { type: "reset-step", attemptId: "a" }, { type: "text-start", attemptId: "a", id: "x" },
    { type: "text-delta", attemptId: "a", id: "x", text: "original" }, { type: "text-end", attemptId: "a", id: "x" },
    { type: "reset-step", attemptId: "b" }, { type: "text-start", attemptId: "b", id: "x" },
    { type: "text-delta", attemptId: "b", id: "x", text: "superseded" }, { type: "commit-step", commitAttemptId: "a" },
  ];
  async function collect(terminal, cursor = 0) {
    const completion = Promise.withResolvers();
    let count = 0;
    const stream = new ReadableStream({ pull(controller) {
      count++;
      controller.enqueue(count <= rawLimit - edge.length ? { type: "model-call-start" }
        : count <= rawLimit ? edge[count - (rawLimit - edge.length) - 1]
        : { type: "text-delta", id: "x", text: "discard me" });
    } }, { highWaterMark: 0 });
    stream.getTailIndex = async () => rawLimit;
    if (terminal) completion.resolve();
    const chunks = [];
    for await (const chunk of createShoppingReplayStream({ readable: stream, returnValue: completion.promise }, "stable", cursor)) {
      chunks.push(chunk);
      if (chunks.length > 3) await setImmediate();
    }
    completion.resolve();
    return chunks;
  }
  const live = await collect(false);
  for (let cursor = 0; cursor <= live.length + 1; cursor++) {
    assert.deepEqual(await collect(true, cursor), live.slice(cursor), `committed retry cursor ${cursor}`);
  }
  assert.ok(live.filter(part => part.delta === "original").length === 2);
});
