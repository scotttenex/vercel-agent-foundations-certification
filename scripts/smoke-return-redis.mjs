import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Node's native TypeScript loader needs explicit extensions for server helpers.
const lib = new URL("../lib/", import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(lib) && specifier.startsWith(".") && !/\.[a-z]+$/.test(specifier)) {
    return next(specifier + ".ts", context);
  }
  return next(specifier, context);
} });
const { createSession, reserveTurn, readSession, publicSession } = await import("../lib/shopping-session.ts");
const { reserveReturnStep, updateReturn, readReturnTask } = await import("../lib/shopping-returns.ts");
process.env.SHOPPING_REDIS_NAMESPACE = `return-smoke-${crypto.randomUUID()}`;
const { session } = await createSession();
const message = { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text: "Please return this order." }] };
await reserveTurn(session, 0, message);
const owner = { id: session.id, ownerHash: session.ownerHash, messageId: message.id };
const reason = "The item does not fit.";
const reservations = await Promise.all(Array.from({ length: 8 }, () => reserveReturnStep(owner, "fixture-order", reason)));
const actionId = reservations[0].task.actionId;
assert.ok(reservations.every(value => value.task.actionId === actionId && !value.conflict));
const references = publicSession(await readSession(owner.id, owner.ownerHash)).returnReferences;
assert.deepEqual(references, [{ actionId, orderId: "fixture-order" }]);
assert.equal((await reserveReturnStep(owner, "fixture-order", "Changed reason")).conflict, true);
const run = { ...owner, actionId, reason, runId: "fixture-only-no-workflow" };
const attached = await updateReturn(run, () => {});
const mutations = await Promise.all(Array.from({ length: 4 }, () => updateReturn(run, action => { action.filingAttempts = (action.filingAttempts ?? 0) + 1; })));
const final = await updateReturn(run, () => {});
assert.equal(final.filingAttempts, 4);
assert.ok(mutations.every(action => action.expiresAt === attached.expiresAt));
assert.equal(final.expiresAt, attached.expiresAt);
assert.equal((await readReturnTask(owner, actionId)).actionId, actionId);
const denied = error => error.status === 404;
await assert.rejects(updateReturn({ ...run, runId: "replacement-run" }, () => {}), denied);
await assert.rejects(readReturnTask({ ...owner, ownerHash: "foreign" }, actionId), denied);
await assert.rejects(readReturnTask({ ...owner, id: crypto.randomUUID() }, actionId), denied);
assert.equal((await updateReturn(run, () => {})).runId, run.runId);
console.log(JSON.stringify({ passed: true, concurrentReservations: 8, oneAction: true, concurrentUpdates: 4, fixedRetention: true, changedReasonConflict: true, immutableRun: true, ownerOnly: true, configuredStore: "managed Redis" }));
