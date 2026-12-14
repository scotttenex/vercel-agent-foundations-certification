import assert from "node:assert/strict";
import { createSession, reserveTurn, attachRun, finishTurn, readSession, ShoppingSessionError } from "../lib/shopping-session.ts";
process.env.SHOPPING_REDIS_NAMESPACE = `smoke-${crypto.randomUUID()}`;
const { session } = await createSession();
const message = { id: "same-message", role: "user", parts: [{ type: "text", text: "Find mugs" }] };
const reservations = await Promise.all(Array.from({ length: 8 }, () => reserveTurn(session, 0, message)));
assert.equal(new Set(reservations.map(s => s.turns[message.id].assistantId)).size, 1);
const rejected = status => error => error instanceof ShoppingSessionError && error.status === status;
await assert.rejects(reserveTurn(session, 0, { ...message, parts: [{ type: "text", text: "Different" }] }), rejected(409));
await assert.rejects(reserveTurn(session, 0, { ...message, id: "other" }), rejected(409));
await assert.rejects(readSession(session.id, "foreign-owner"), rejected(404));
const accepted = reservations[0];
await attachRun(session.id, session.ownerHash, message.id, "fixture-run");
const assistant = { id: accepted.turns[message.id].assistantId, role: "assistant", parts: [{ type: "text", text: "Here are mugs" }] };
await Promise.all(Array.from({ length: 4 }, () => finishTurn(session.id, session.ownerHash, message.id, assistant, "completed")));
const restored = await readSession(session.id, session.ownerHash);
assert.equal(restored.messages.length, 2);
assert.equal(restored.revision, 2);
assert.equal(restored.activeMessageId, undefined);
await assert.rejects(reserveTurn(restored, 0, { ...message, id: "stale" }), rejected(409));
await assert.rejects(reserveTurn(restored, 2, { ...message, id: assistant.id }), rejected(409));
const [a, b] = await Promise.allSettled([reserveTurn(restored, 2, { ...message, id: "tab-a" }), reserveTurn(restored, 2, { ...message, id: "tab-b" })]);
assert.equal([a, b].filter(result => result.status === "fulfilled").length, 1);

const { session: arrays } = await createSession();
const arrayTurn = await reserveTurn(arrays, 0, message);
const emptyResults = { id: arrayTurn.turns[message.id].assistantId, role: "assistant", parts: [
  { type: "tool-searchProducts", toolCallId: "empty", state: "output-available", input: {}, output: { products: [], limit: 10, notice: "No matches" } },
] };
await finishTurn(arrays.id, arrays.ownerHash, message.id, emptyResults, "completed", "finalizer-run");
const restoredArrays = await readSession(arrays.id, arrays.ownerHash);
assert.deepEqual(restoredArrays.messages[1], emptyResults);
assert.equal(restoredArrays.turns[message.id].runId, "finalizer-run");
assert.equal(restoredArrays.expiresAt, arrays.expiresAt);

const next = await reserveTurn(restoredArrays, 2, { ...message, id: "oversized" });
const oversized = { id: next.turns.oversized.assistantId, role: "assistant", parts: [{ type: "text", text: "x".repeat(270000) }] };
const limited = await finishTurn(arrays.id, arrays.ownerHash, "oversized", oversized, "completed");
assert.equal(limited.activeMessageId, undefined);
assert.equal(limited.turns.oversized.state, "failed");
assert.equal(limited.lastTurnState, "failed");
assert.ok(limited.messages.at(-1).parts[0].text.includes("too large"));
const manyParts = await reserveTurn(limited, limited.revision, { ...message, id: "many-parts" });
const partLimit = await finishTurn(arrays.id, arrays.ownerHash, "many-parts", {
  id: manyParts.turns["many-parts"].assistantId, role: "assistant", parts: Array.from({ length: 101 }, () => ({ type: "text", text: "small" })),
}, "completed");
assert.equal(partLimit.activeMessageId, undefined);
assert.equal(partLimit.turns["many-parts"].state, "failed");
assert.equal(partLimit.messages.at(-1).parts.length, 1);
await reserveTurn(partLimit, partLimit.revision, { ...message, id: "after-limit" });
console.log(JSON.stringify({ passed: true, duplicateReservations: 8, oneAssistantId: true, idempotentCompletions: 4, twoTabWinners: 1, nestedArrays: true, boundedOutput: true, boundedParts: true, configuredStore: "managed Redis" }));
