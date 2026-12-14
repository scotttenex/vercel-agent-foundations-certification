import assert from "node:assert/strict";
import { createSession, reserveTurn, attachRun, finishTurn, readSession, ShoppingSessionError, failUnadmittedTurn, claimRunWake } from "../lib/shopping-session.ts";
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

const { session: legacy } = await createSession();
await reserveTurn(legacy, 0, { ...message, id: "unadmitted" });
const failed = await failUnadmittedTurn(legacy.id, legacy.ownerHash, "unadmitted");
assert.equal(failed.activeMessageId, undefined);
assert.equal(failed.revision, 2);
await assert.rejects(attachRun(legacy.id, legacy.ownerHash, "unadmitted", "forbidden-restart"), rejected(409));
await assert.rejects(failUnadmittedTurn(legacy.id, legacy.ownerHash, "unadmitted"), rejected(409));
await reserveTurn(failed, failed.revision, { ...message, id: "attached" });
await attachRun(legacy.id, legacy.ownerHash, "attached", "confirmed-run");
await assert.rejects(failUnadmittedTurn(legacy.id, legacy.ownerHash, "attached"), rejected(409));
assert.equal((await readSession(legacy.id, legacy.ownerHash)).activeMessageId, "attached");
console.log(JSON.stringify({ unadmittedCleanup: true, confirmedRunProtected: true }));

const { session: orphan } = await createSession();
await reserveTurn(orphan, 0, message);
await attachRun(orphan.id, orphan.ownerHash, message.id, "released-candidate");
await assert.rejects(attachRun(orphan.id, orphan.ownerHash, message.id, "new-run"), rejected(409));
await attachRun(orphan.id, orphan.ownerHash, message.id, "released-candidate");
assert.equal((await readSession(orphan.id, orphan.ownerHash)).turns[message.id].runId, "released-candidate");
await finishTurn(orphan.id, orphan.ownerHash, message.id, undefined, "completed", "released-candidate");
await assert.rejects(attachRun(orphan.id, orphan.ownerHash, message.id, "terminal-replacement"), rejected(409));
console.log(JSON.stringify({ attachedRunImmutable: true, terminalRunProtected: true }));

const { session: pending } = await createSession();
await reserveTurn(pending, 0, message);
const attachedPending = await attachRun(pending.id, pending.ownerHash, message.id, "pending-run");
const turnPending = attachedPending.turns[message.id];
const wakes = await Promise.all(Array.from({ length: 8 }, () => claimRunWake(attachedPending, turnPending)));
assert.equal(wakes.filter(Boolean).length, 1);
assert.equal(await claimRunWake(attachedPending, turnPending), false);
assert.equal(await claimRunWake(attachedPending, { ...turnPending, runId: "other-run" }), false);
await finishTurn(pending.id, pending.ownerHash, message.id, undefined, "completed", "pending-run");
assert.equal(await claimRunWake(attachedPending, turnPending), false);
assert.equal((await readSession(pending.id, pending.ownerHash)).expiresAt, pending.expiresAt);
console.log(JSON.stringify({ pendingWakeClaims: 8, oneWakeWinner: true, terminalWakeRejected: true }));
