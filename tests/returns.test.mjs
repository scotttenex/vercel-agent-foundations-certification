import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { RetryableError } from "workflow";
import { HookConflictError, WorkflowRunNotFoundError } from "workflow/errors";

process.env.API_BASE_URL = "https://store.invalid/api";
process.env.BYPASS_SECRET = "private-fixture";
process.env.KV_REST_API_URL = "https://redis.invalid";
process.env.KV_REST_API_TOKEN = "offline";
const root = new URL("../", import.meta.url);
const path = file => new URL(file, root).href;
const source = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
const fixture = globalThis.returnsFixture = { RetryableError };
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "next/headers") return source("export const cookies = async () => ({get: () => ({ value: globalThis.returnsFixture.cookie })})");
    if (specifier === "workflow/api") return source(`
      const f = globalThis.returnsFixture;
      export const start = (...args) => f.start(...args);
      export const getHookByToken = async token => f.hooks.get(token);
      export const getRun = id => { if(f.noWorkflow) throw Error("Unexpected Workflow read"); return ({runId: id, exists: Promise.resolve(id === f.run?.runId && !f.missingRun),
        get createdAt() { return Promise.resolve(new Date(f.createdAt)); },
        get status() { return (async () => { await f.beforeStatusRead?.(); return f.runStatus; })(); }}); };
      export const resumeHook = async (hook, payload) => { f.wakes.push({ hook, payload }); };
    `);
    if (specifier === "workflow" && context.parentURL.startsWith(path("lib/"))) return source(`
      const f = globalThis.returnsFixture;
      export const RetryableError = f.RetryableError;
      export const getStepMetadata = () => ({ attempt: f.attempt, maxAttempts: 3 });
      export const getWorkflowMetadata = () => ({workflowRunId: f.runId});
      export const sleep = async duration => { f.sleeps.push(duration); await f.onSleep?.(duration); };
    `);
    if (specifier.startsWith("@/lib/")) return { url: path(specifier.slice(2) + ".ts"), shortCircuit: true };
    if (context.parentURL?.startsWith(path("lib/")) && specifier.startsWith(".")) {
      return { url: new URL(specifier + ".ts", context.parentURL).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { returnOrderInputSchema, returnTaskSchema } = await import("../lib/return-contract.ts");
const { shoppingTools, createShoppingTools } = await import("../lib/tools.ts");
const { prepareShoppingHistory } = await import("../lib/shopping-history.ts");
const { sessionScript, sessionKey, hash, publicSession, readSession, finishTurn } = await import("../lib/shopping-session.ts");
const { returnScript, updateReturn, reserveReturnStep, attachReturnStep } = await import("../lib/shopping-returns.ts");
const { lookupOrderStep, notifyReturnStep, authorizeRefundStep, fileReturnStep, readReturnSettlementStep, expireReturnIntentStep } = await import("../lib/return-steps.ts");
const { GET } = await import("../app/api/chat/returns/[id]/route.ts");

const owner = { id: crypto.randomUUID(), ownerHash: hash("a".repeat(64)), messageId: "original" };
const session = () => fixture.sessions.get(sessionKey(owner.id));
const restore = async () => publicSession(await readSession(owner.id, owner.ownerHash));
const input = { orderId: "68301", reason: "Wrong size" };
const items = [{ productId: "mug", quantity: 2 }, { productId: "bag", quantity: 1 }];
const order = { id: input.orderId, status: "fulfilled", email: "private@example.invalid",
  items: items.map(item => ({ ...item, unitPrice: 800 })) };
const refund = { amount: 2400, currency: "USD" };
const authorization = { ...refund, id: "auth-private", orderId: input.orderId, status: "authorized", createdAt: new Date().toISOString() };
const filed = { id: "ret-123", orderId: input.orderId, items, reason: input.reason, status: "pending", decision: null };
const submit = (args = input) => createShoppingTools(owner).returnOrder.execute(args);
const child = () => fixture.run.flow(...fixture.run.args);
const runContext = () => ({ ...fixture.run.args[0], runId: fixture.runId });
const get = (id, origin = "https://shop.invalid") => GET(new Request("https://shop.invalid/api/chat/returns/" + id, { headers: { origin } }), { params: Promise.resolve({ id }) });
const ok = data => Response.json({ success: true, data });
const reject = (status, code) => Response.json({ success: false, error: { code, message: "private-fixture" } }, { status });
const store = new Map();
const ledger = () => JSON.parse([...store.values()][0]);

// Model the session script and the one-key byte comparison. The return ledger
// transitions, projections, API parsing and route handling run the real code.
async function redis(body) {
  const [command, script, keys, key, previous, next, expires, data] = JSON.parse(body);
  assert.equal(command, "EVAL");
  assert.equal(keys, "1");
  if (script === sessionScript) {
    const record = fixture.sessions.get(key);
    const reply = value => Response.json({ result: JSON.stringify(value) });
    if (!record || record.ownerHash !== next || record.expiresAt <= Number(expires)) return reply({ status: 404 });
    const request = JSON.parse(data);
    const turn = record.turns?.[request.messageId];
    if (previous === "reference-return") {
      if (fixture.referenceOutage) throw new Error("reference unavailable");
      if (!turn || record.activeMessageId !== request.messageId || !["starting", "running"].includes(turn.state)) return reply({ status: 409 });
      const existing = Object.values(record.turns).flatMap(t => t.returnReferences ?? []).find(ref => ref.actionId === request.actionId);
      if (existing) return reply(existing.orderId === request.orderId ? { session: record } : { status: 409 });
      const refs = turn.returnReferences ??= [];
      if (refs.length >= 100) return reply({ status: 413 });
      refs.push({ actionId: request.actionId, orderId: request.orderId });
    } else if (previous === "finish") {
      turn.state = record.lastTurnState = request.state;
      if (request.message) record.messages.push(JSON.parse(request.message));
      delete record.activeMessageId;
      record.revision++;
    } else assert.equal(previous, "read");
    return reply({ session: record });
  }
  assert.equal(script, returnScript);
  let current = store.get(key) ?? "";
  if (next && current === previous) {
    const result = JSON.parse(next);
    assert.equal(Number(expires), result.expiresAt);
    if (previous) assert.equal(result.expiresAt, JSON.parse(previous).expiresAt);
    if (fixture.beforeWrite) await fixture.beforeWrite(result);
    current = store.get(key) ?? "";
    if (current !== previous) return Response.json({ result: current });
    current = next;
    store.set(key, next);
    fixture.afterWrite?.(result);
  }
  return Response.json({ result: current });
}

beforeEach(t => {
  store.clear();
  Object.assign(fixture, {
    attempt: 1, run: undefined, runId: "child-run", runStatus: "running", beforeStatusRead: undefined, missingRun: false, lostStart: false, hooks: new Map(), starts: [],
    noWorkflow: false, wakes: [], createdAt: Date.now(), referenceOutage: false, referencesAtStart: undefined,
    sessions: new Map([[sessionKey(owner.id), {
      id: owner.id, ownerHash: owner.ownerHash, revision: 1, expiresAt: Date.now() + 86400000,
      activeMessageId: owner.messageId, messages: [{ id: owner.messageId, role: "user", parts: [{ type: "text", text: "Return my order" }] }],
      turns: { [owner.messageId]: { state: "running", messageId: owner.messageId, assistantId: "assistant", runId: "parent" } },
    }]]), cookie: owner.id + "." + "a".repeat(64),
    beforeWrite: undefined, afterWrite: undefined, sleeps: [], onSleep: undefined,
    calls: [], lookup: () => ok(order), authorize: () => ok(authorization), file: () => ok(filed),
    async start(flow, args, { hook }) {
      this.referencesAtStart = structuredClone(session().turns[owner.messageId].returnReferences);
      this.starts.push(hook);
      if (this.hooks.has(hook.token)) throw new HookConflictError(hook.token, this.runId, { kind: "start" });
      this.run = { flow, args, runId: this.runId, get returnValue() { assert.fail("chat waited for child"); } };
      this.hooks.set(hook.token, { runId: this.runId, token: hook.token });
      if (this.lostStart) throw new Error("private-fixture");
      return this.run;
    },
  });
  t.mock.method(console, "log", message => {
    if (message.includes("[returnOrder]")) fixture.calls.push("notify");
  });
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === process.env.KV_REST_API_URL) return redis(init.body);
    const { pathname, hostname } = new URL(url);
    assert.equal(hostname, "store.invalid");
    if (pathname === "/api/orders/" + input.orderId) {
      fixture.calls.push("lookup");
      return fixture.lookup();
    }
    if (pathname === "/api/refunds/preauthorize") {
      fixture.calls.push("authorize");
      assert.deepEqual(JSON.parse(init.body), { orderId: input.orderId });
      return fixture.authorize();
    }
    assert.equal(pathname, "/api/returns");
    fixture.calls.push("file");
    assert.deepEqual(JSON.parse(init.body), { ...input, items });
    return fixture.file();
  });
});

test("a failed parent receipt restores the admitted child without changing canonical history", async () => {
  fixture.beforeWrite = action => { if (action.runId) throw new Error("parent attachment unavailable"); };
  await assert.rejects(submit(), /confirm/i);
  const { actionId, orderId } = ledger().task;
  assert.ok(fixture.run);
  assert.equal(ledger().runId, undefined);
  assert.deepEqual(fixture.referencesAtStart, [{ actionId, orderId }]);
  assert.equal(session().revision, 1);
  const failure = { id: "assistant", role: "assistant", parts: [
    { type: "tool-returnOrder", toolCallId: "lost", state: "output-error", input, errorText: "Could not confirm admission." },
  ] };
  await finishTurn(owner.id, owner.ownerHash, owner.messageId, failure, "failed", "parent");
  fixture.beforeWrite = undefined;
  assert.equal((await child()).status, "filed");
  const restored = await restore();
  assert.deepEqual(restored.returnReferences, [{ actionId, orderId }]);
  assert.deepEqual(restored.messages.at(-1), failure);
  assert.deepEqual(restored.interruptedAssistantIds, ["assistant"]);
  assert.equal(JSON.stringify(restored.messages).includes(actionId), false);
  assert.equal((await (await get(restored.returnReferences[0].actionId)).json()).status, "filed");
  assert.equal(fixture.starts.length, 1);
  assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", "file"]);
});

test("a restored reference remains retryable before a child binds, then returns its confirmed status", async () => {
  const { reserveReturnStep, attachReturnStep } = await import("../lib/shopping-returns.ts");
  const reservation = await reserveReturnStep(owner, input.orderId, input.reason);
  assert.equal((await get(reservation.task.actionId)).status, 503);
  assert.equal((await get(crypto.randomUUID())).status, 404);
  const run = await fixture.start((...args) => import("../lib/workflows/return-flow.ts").then(m => m.returnFlow(...args)), [{ ...owner, actionId: reservation.task.actionId, reason: input.reason }], { hook: { token: reservation.token } });
  await attachReturnStep(run.args[0], reservation.token, run.runId);
  await child();
  assert.equal((await (await get(reservation.task.actionId)).json()).status, "filed");
  assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", "file"]);
});

test("a reference saved before ledger failure does not acknowledge admission or become permanently unavailable", async () => {
  fixture.beforeWrite = () => { throw new Error("ledger unavailable"); };
  await assert.rejects(submit(), /check existing/i);
  const restored = await restore();
  assert.equal(restored.returnReferences.length, 1);
  assert.equal(store.size, 0);
  assert.equal(fixture.starts.length, 0);
  assert.equal((await get(restored.returnReferences[0].actionId)).status, 503);
  fixture.beforeWrite = undefined;
  await submit();
  assert.equal((await child()).status, "filed");
  assert.equal((await (await get(restored.returnReferences[0].actionId)).json()).status, "filed");
  const record = ledger();
  store.set([...store.keys()][0], JSON.stringify({ ...record, expiresAt: Date.now() - 1 }));
  assert.equal((await get(record.task.actionId)).status, 404);
});

test("reservation requires the owned active turn and a durable reference before start", async () => {
  for (const patch of [{ messageId: undefined }, { messageId: "unreserved" }, { ownerHash: "foreign" }]) {
    await assert.rejects(createShoppingTools({ ...owner, ...patch }).returnOrder.execute(input));
  }
  await assert.rejects(reserveReturnStep({ ...owner, messageId: undefined }, input.orderId, input.reason));
  fixture.referenceOutage = true;
  await assert.rejects(submit());
  assert.equal(fixture.starts.length, 0);
  assert.deepEqual((await restore()).returnReferences, []);
});

test("same-turn retries and later turns deduplicate references while retaining distinct orders", async () => {
  const [a] = await Promise.all([submit(), submit()]);
  const b = await submit({ ...input, orderId: "68302" });
  const attempts = fixture.starts.length;
  assert.equal(fixture.hooks.size, 2);
  assert.equal(session().turns[owner.messageId].returnReferences.length, 2);
  await finishTurn(owner.id, owner.ownerHash, owner.messageId, undefined, "completed", "parent");
  session().activeMessageId = "later";
  session().turns.later = { messageId: "later", state: "running", assistantId: "answer" };
  await assert.rejects(submit({ ...input, orderId: "68303" }));
  await createShoppingTools({ ...owner, messageId: "later" }).returnOrder.execute(input);
  const refs = (await restore()).returnReferences;
  assert.deepEqual(refs, [a, b].map(({ actionId, orderId }) => ({ actionId, orderId })));
  assert.equal(fixture.starts.length, attempts);
});

test("the conversation part limit bounds distinct recoverable actions on a turn", async () => {
  session().turns[owner.messageId].returnReferences = Array.from({ length: 100 }, (_, index) => ({
    actionId: crypto.randomUUID(), orderId: String(index),
  }));
  await assert.rejects(submit());
  assert.equal(fixture.starts.length, 0);
  assert.equal((await restore()).returnReferences.length, 100);
});

test("a run disappearing between exists and status gives the same unknown projection on GET and duplicate admission", async () => {
  const receipt = await submit();
  fixture.beforeStatusRead = () => { throw new WorkflowRunNotFoundError(fixture.runId); };
  const response = await get(receipt.actionId);
  assert.equal(response.status, 200);
  const current = await response.json();
  assert.equal(current.status, "outcome_unknown");
  assert.deepEqual(await submit(), current);
  assert.equal(fixture.starts.length, 1);
  assert.deepEqual(fixture.wakes, []);
});

for (const [status, missing, intent, expected] of [
  ["failed", false, false, "outcome_unknown"],
  ["cancelled", false, false, "outcome_unknown"],
  ["running", true, false, "outcome_unknown"],
  ["failed", false, true, "outcome_unknown"],
]) {
  test(`attached duplicate uses GET lifecycle for ${status}, missing=${missing}, intent=${intent}`, async () => {
    const receipt = await submit();
    if (intent) await updateReturn(runContext(), action => {
      action.task.status = "authorizing";
      action.intent = { effect: "authorizing", token: "private" };
    });
    fixture.runStatus = status;
    fixture.missingRun = missing;
    const before = ledger();
    const current = await (await get(receipt.actionId)).json();
    assert.equal(current.status, expected);
    assert.deepEqual(await submit(), current);
    const conflict = await submit({ ...input, reason: "A different reason" });
    assert.equal(conflict.status, expected);
    assert.match(conflict.message, /reason/);
    assert.deepEqual(ledger(), before);
    assert.equal(fixture.starts.length, 1);
    assert.deepEqual(fixture.wakes, []);
  });
}

test("only admissions wake the old pending hook holder, at most once per minute across races", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  fixture.createdAt = Date.now();
  fixture.runStatus = "pending";
  const receipt = await submit();
  t.mock.timers.tick(59999);
  await submit();
  assert.equal(fixture.wakes.length, 0);
  t.mock.timers.tick(1);
  const before = ledger();
  assert.equal((await (await get(receipt.actionId)).json()).status, "queued");
  assert.deepEqual(ledger(), before);
  assert.equal(fixture.wakes.length, 0);
  await submit({ ...input, reason: "Another reason" });
  assert.equal(fixture.wakes.length, 0);
  await Promise.all([submit(), submit(), submit()]);
  const original = fixture.hooks.get(fixture.starts[0].token);
  assert.equal(fixture.wakes.length, 1);
  assert.equal(fixture.wakes[0].hook, original);
  t.mock.timers.tick(59999);
  await submit();
  assert.equal(fixture.wakes.length, 1);
  t.mock.timers.tick(1);
  await submit();
  assert.equal(fixture.wakes.length, 2);
  t.mock.timers.tick(60000);
  fixture.runStatus = "running";
  await submit();
  assert.equal(fixture.wakes.length, 2);
  assert.equal(fixture.starts.length, 1);
  assert.equal(ledger().runId, original.runId);
  assert.equal(ledger().expiresAt, before.expiresAt);
});

test("attach recovers an old pending run, never a different hook or owner", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  fixture.runStatus = "pending";
  fixture.createdAt = Date.now() - 600000;
  const receipt = await submit();
  const { token } = fixture.starts[0];
  const original = fixture.hooks.get(token);
  assert.equal(fixture.wakes.length, 1);
  assert.equal(fixture.wakes[0].hook, original);
  await attachReturnStep(fixture.run.args[0], token, original.runId);
  assert.equal(fixture.wakes.length, 1);
  t.mock.timers.tick(60000);
  fixture.hooks.set("different-hook", { token: "different-hook", runId: original.runId });
  await assert.rejects(attachReturnStep(fixture.run.args[0], "different-hook", original.runId));
  fixture.hooks.set(token, { token, runId: "replacement" });
  await assert.rejects(submit());
  assert.equal(fixture.wakes.length, 1);
  assert.equal(fixture.starts.length, 1);
  assert.equal(ledger().runId, original.runId);
  assert.equal(ledger().task.actionId, receipt.actionId);
});

test("trimmed boundaries, server-owned identity, and contextless tools", async () => {
  assert.deepEqual(returnOrderInputSchema.parse({ orderId: " 68301 ", reason: " Wrong size  " }), input);
  for (const bad of [{ orderId: " " }, { orderId: "x".repeat(129) }, ...[".", "..", "person@example.invalid", "68\n301"].map(orderId => ({ orderId })), { reason: " ab " }, { reason: "a".repeat(501) }, { ownerHash: "fake" }, { runId: "fake" }]) {
    assert.equal(returnOrderInputSchema.safeParse({ ...input, ...bad }).success, false);
    await assert.rejects(submit({ ...input, ...bad }), /valid order ID/);
  }
  assert.ok(returnOrderInputSchema.safeParse({ orderId: "x".repeat(128), reason: "a".repeat(500) }).success);
  await assert.rejects(shoppingTools.returnOrder.execute(input), /conversation/i);
  assert.equal(fixture.starts.length, 0);
  assert.equal(store.size, 0);
});

test("one confirmed admission under a race, lost admission response, repeat, and changed reason", async () => {
  fixture.lostStart = true;
  const [a, b] = await Promise.all([submit(), submit()]);
  assert.deepEqual(a, b);
  assert.equal(a.status, "queued");
  assert.deepEqual(returnTaskSchema.parse(a), a);
  assert.equal(fixture.hooks.size, 1);
  assert.equal(fixture.starts[0].minRetention, "2 days");
  assert.ok(fixture.starts.every(h => h.token === fixture.starts[0].token));
  assert.deepEqual(fixture.calls, []);
  const before = fixture.starts.length;
  const record = ledger();
  assert.equal(record.runId, "child-run");
  assert.ok(Math.abs(record.expiresAt - Date.now() - 172800000) < 5000);
  assert.ok(!JSON.stringify(record).includes(input.reason));
  assert.deepEqual(await submit({ ...input, reason: " Wrong size " }), a);
  const conflict = await submit({ ...input, reason: "Changed my mind" });
  assert.equal(conflict.notice, "original_reason_retained");
  assert.equal(ledger().task.notice, undefined);
  assert.equal(conflict.actionId, a.actionId);
  assert.match(conflict.message, /reason/i);
  assert.deepEqual(ledger(), record);
  assert.equal(fixture.starts.length, before);
  for (const change of [{ reasonHash: "different" }, { runId: "different" }, { expiresAt: record.expiresAt + 1 }]) {
    await assert.rejects(updateReturn(runContext(), action => Object.assign(action, change)));
  }
  fixture.runId = "other";
  await assert.rejects(lookupOrderStep(runContext()));
  assert.deepEqual(ledger(), record);
  assert.deepEqual(fixture.calls, []);
});

test("racing dispatchers cannot both acquire the same effect", async () => {
  await submit();
  const run = runContext();
  await lookupOrderStep(run);
  await Promise.all([notifyReturnStep(run), notifyReturnStep(run)]);
  assert.deepEqual(fixture.calls, ["lookup", "notify"]);
  assert.equal(ledger().task.notification, "simulated");
  assert.equal((await child()).status, "filed");
  assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", "file"]);
});

test("a changed reason before child attachment returns a warning without acknowledging admission", async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const start = fixture.start.bind(fixture);
  fixture.start = async (...args) => {
    const run = await start(...args);
    started.resolve();
    await release.promise;
    return run;
  };
  const original = submit();
  await started.promise;
  try {
    const conflict = await submit({ ...input, reason: "A revised reason" });
    assert.equal(conflict.notice, "original_reason_retained");
    assert.equal(conflict.admission, "unconfirmed");
    assert.equal(ledger().task.admission, undefined);
    assert.equal(ledger().reasonHash, hash(input.reason));
    assert.equal(fixture.starts.length, 1);
  } finally { release.resolve(); }
  await original;
  assert.equal((await child()).status, "filed");
});

test("concurrent identical edits each commit once without losing increments", async () => {
  await submit();
  await Promise.all(Array.from({ length: 4 }, () => updateReturn(runContext(), action => {
    action.filingAttempts = (action.filingAttempts ?? 0) + 1;
  })));
  assert.equal(ledger().filingAttempts, 4);
});

test("stopped or missing child runs cannot remain apparently queued forever", async () => {
  const task = await submit();
  fixture.runStatus = "failed";
  assert.equal((await (await get(task.actionId)).json()).status, "outcome_unknown");
  fixture.missingRun = true;
  assert.equal((await (await get(task.actionId)).json()).status, "outcome_unknown");
  assert.equal(fixture.hooks.size, 1);
  assert.deepEqual(fixture.calls, []);
});

test("terminal status reconciliation re-reads a concurrently completed ledger", async () => {
  const task = await submit();
  fixture.runStatus = "completed";
  fixture.beforeStatusRead = async () => { fixture.beforeStatusRead = undefined; await child(); };
  const current = await (await get(task.actionId)).json();
  assert.equal(current.status, "filed");
  assert.equal(current.returnId, filed.id);
});

test("a missing candidate cannot produce a queued acknowledgment", async () => {
  fixture.missingRun = true;
  await assert.rejects(submit(), /confirm/i);
  assert.equal(ledger().runId, undefined);
  assert.equal((await get(ledger().task.actionId)).status, 503);
  fixture.missingRun = false;
  assert.equal((await submit()).status, "queued");
  assert.equal(fixture.hooks.size, 1);
});

test("canonical queued and filed tool outputs validate on later turns", async () => {
  const queued = await submit();
  const final = await child();
  for (const output of [queued, final]) {
    const part = { type: "tool-returnOrder", state: "output-available", toolCallId: "call", input, output };
    const history = await prepareShoppingHistory(owner.id, [
      { id: "a", role: "assistant", parts: [part] },
      { id: "u", role: "user", parts: [{ type: "text", text: "Find mugs" }] },
    ]);
    assert.deepEqual(history[0].parts[0].output, output);
  }
});

for (const [kind, lookup] of [
  ["missing", () => reject(404, "ORDER_NOT_FOUND")],
  ["paid", () => ok({ ...order, status: "paid" })],
  ["incorrect", () => ok({ ...order, id: "other" })],
  ["empty", () => ok({ ...order, items: [] })],
  ["invalid quantity", () => ok({ ...order, items: [{ productId: "mug", quantity: -1 }] })],
]) {
  test(kind + " order performs no side effects", async () => {
    fixture.lookup = lookup;
    await submit();
    const task = await child();
    assert.equal(task.status, "failed");
    assert.deepEqual(fixture.calls, ["lookup"]);
    assert.doesNotMatch(JSON.stringify(task), /private/);
  });
}

test("rejected filing retries twice, completed effects survive checkpoints and session expiry", async () => {
  const task = await submit();
  fixture.sessions.clear();
  fixture.file = () => fixture.attempt < 3 ? reject(503, "RETURN_TEMPORARILY_UNAVAILABLE") : ok(filed);
  const run = runContext();
  await lookupOrderStep(run);
  await notifyReturnStep(run);
  await authorizeRefundStep(run);
  for (fixture.attempt = 1; fixture.attempt <= 2; fixture.attempt++) {
    assert.deepEqual(await fileReturnStep(run, fixture.attempt), { kind: "retry_filing", nextAttempt: fixture.attempt + 1 });
  }
  const final = await fileReturnStep(run, 3);
  assert.equal(final.actionId, task.actionId);
  assert.equal(final.status, "filed");
  assert.equal(final.notification, "simulated");
  assert.equal(final.returnId, filed.id);
  assert.deepEqual(final.refund, refund);
  assert.deepEqual(await child(), final);
  assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", "file", "file", "file"]);
});

test("transient lookup can retry before any dispatch; repeated explicit rejections stop after three filings", async () => {
  await submit();
  const run = runContext();
  fixture.lookup = () => reject(503, "STORE_UNAVAILABLE");
  await assert.rejects(lookupOrderStep(run), RetryableError);
  assert.deepEqual(fixture.calls, ["lookup"]);
  fixture.lookup = () => ok(order);
  await lookupOrderStep(run);
  await notifyReturnStep(run);
  await authorizeRefundStep(run);
  fixture.file = () => reject(503, "RETURN_TEMPORARILY_UNAVAILABLE");
  assert.deepEqual(await fileReturnStep(run), { kind: "retry_filing", nextAttempt: 2 });
  assert.deepEqual(await fileReturnStep(run, 2), { kind: "retry_filing", nextAttempt: 3 });
  // A stale delivery cannot consume the next attempt's retry permission.
  assert.deepEqual(await fileReturnStep(run), { kind: "retry_filing", nextAttempt: 3 });
  assert.equal(fixture.calls.filter(call => call === "file").length, 2);
  assert.equal((await fileReturnStep(run, 3)).status, "failed");
  assert.equal((await child()).status, "failed");
  assert.deepEqual(fixture.calls, ["lookup", "lookup", "notify", "authorize", "file", "file", "file"]);
});

for (const [stage, response, status = "outcome_unknown"] of [
  ["authorize", () => { throw new Error("private-fixture"); }],
  ["authorize", () => ok({ ...authorization, amount: 24.5 })],
  ["authorize", () => ok({ ...authorization, orderId: "other" })],
  ["authorize", () => reject(503, "RETURN_TEMPORARILY_UNAVAILABLE")],
  ["file", () => { throw new Error("private-fixture"); }],
  ["file", () => reject(503, "OTHER_ERROR")],
  ["file", () => reject(502, "RETURN_TEMPORARILY_UNAVAILABLE")],
  ["file", () => Response.json({ data: filed }, { status: 201 })],
  ["file", () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError("private-fixture")); } }), { status: 201 })],
  ["file", () => new Response("not JSON", { status: 201 })],
  ["file", () => ok({ ...filed, orderId: "other" })],
  ["file", () => reject(422, "INELIGIBLE")],
]) {
  test(stage + " " + response.toString() + " stops safely without redispatch", async () => {
    fixture[stage] = response;
    await submit();
    const task = await child();
    assert.equal(task.status, status);
    assert.deepEqual(await child(), task);
    assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", ...(stage === "file" ? ["file"] : [])]);
    assert.doesNotMatch(JSON.stringify(task), /private/);
  });
}

test("a competing step completion waits for original authorization and then files once", async () => {
  await submit();
  const run = runContext();
  await lookupOrderStep(run);
  await notifyReturnStep(run);
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  fixture.authorize = () => { started.resolve(); return response.promise; };
  // The original dispatcher has no workflow continuation. Only the competing
  // delivery's result advances the canonical child, modeling it winning the journal.
  const first = authorizeRefundStep(run);
  await started.promise;
  fixture.onSleep = async () => {
    response.resolve(ok(authorization));
    await first;
  };
  assert.equal((await child()).status, "filed");
  assert.deepEqual(fixture.sleeps, ["5s"]);
  assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", "file"]);
});

test("a competing filing completion preserves a late verified rejection and its retry", async () => {
  await submit();
  const run = runContext();
  await lookupOrderStep(run);
  await notifyReturnStep(run);
  await authorizeRefundStep(run);
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  fixture.file = () => { started.resolve(); return response.promise; };
  const first = fileReturnStep(run);
  await started.promise;
  fixture.onSleep = async duration => {
    if (duration !== "5s") return;
    response.resolve(reject(503, "RETURN_TEMPORARILY_UNAVAILABLE"));
    await first;
    fixture.file = () => ok(filed);
  };
  assert.equal((await child()).status, "filed");
  assert.deepEqual(fixture.sleeps, ["5s", "2s"]);
  assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", "file", "file"]);
});

test("the original workflow may win completion without waiting or duplicate dispatch", async () => {
  await submit();
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  fixture.authorize = () => { started.resolve(); return response.promise; };
  const original = child();
  await started.promise;
  const before = structuredClone(ledger());
  const duplicate = await authorizeRefundStep(runContext());
  assert.equal(duplicate.kind, "pending");
  assert.deepEqual(ledger(), before);
  assert.deepEqual(await readReturnSettlementStep(runContext()), duplicate);
  assert.deepEqual(ledger(), before);
  response.resolve(ok(authorization));
  assert.equal((await original).status, "filed");
  assert.deepEqual(fixture.sleeps, []);
  assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", "file"]);
});

for (const effect of ["authorize", "file"]) {
  test(`unresolved ${effect} waits 90 seconds, retains intent, and allows a late checkpoint only`, async () => {
    const receipt = await submit();
    const run = runContext();
    await lookupOrderStep(run);
    await notifyReturnStep(run);
    if (effect === "file") await authorizeRefundStep(run);
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    fixture[effect] = () => { started.resolve(); return response.promise; };
    const original = effect === "file" ? fileReturnStep(run) : authorizeRefundStep(run);
    await started.promise;
    const intent = ledger().intent;
    assert.equal((await child()).status, "outcome_unknown");
    fixture.runStatus = "completed";
    assert.deepEqual(fixture.sleeps, Array(18).fill("5s"));
    assert.deepEqual(ledger().intent, intent);
    const calls = [...fixture.calls];
    response.resolve(ok(effect === "file" ? filed : authorization));
    await original;
    assert.equal(ledger().intent, undefined);
    const current = await (await get(receipt.actionId)).json();
    assert.equal(current.status, effect === "file" ? "filed" : "outcome_unknown");
    assert.deepEqual(fixture.calls, calls);
  });
}

test("confirmation racing intent expiration wins the compare-and-set and preserves progress", async () => {
  await submit();
  const run = runContext();
  await lookupOrderStep(run);
  await notifyReturnStep(run);
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  fixture.authorize = () => { started.resolve(); return response.promise; };
  const original = authorizeRefundStep(run);
  await started.promise;
  const pending = await authorizeRefundStep(run);
  fixture.beforeWrite = async action => {
    if (action.task.status !== "outcome_unknown") return;
    fixture.beforeWrite = undefined;
    response.resolve(ok(authorization));
    await original;
  };
  const settled = await expireReturnIntentStep(run, pending);
  assert.equal(settled.status, "authorizing");
  assert.deepEqual(settled.refund, refund);
  assert.equal(ledger().intent, undefined);
  assert.equal((await child()).status, "filed");
  assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", "file"]);
});

test("overlapping filing deliveries consume each verified retry permission once", async () => {
  await submit();
  const run = runContext();
  await lookupOrderStep(run);
  await notifyReturnStep(run);
  await authorizeRefundStep(run);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    fixture.file = () => { started.resolve(); return response.promise; };
    const dispatcher = fileReturnStep(run, attempt);
    await started.promise;
    const before = ledger();
    const duplicates = await Promise.all(Array.from({ length: 4 }, () => fileReturnStep(run, attempt)));
    assert.ok(duplicates.every(result => result.kind === "pending"));
    assert.deepEqual(ledger(), before);
    response.resolve(reject(503, "RETURN_TEMPORARILY_UNAVAILABLE"));
    await dispatcher;
    if (attempt < 3) {
      assert.deepEqual(await fileReturnStep(run, attempt), { kind: "retry_filing", nextAttempt: attempt + 1 });
    }
    assert.equal(fixture.calls.filter(call => call === "file").length, attempt);
  }
  assert.equal((await child()).failure, "filing_exhausted");
  assert.equal(fixture.calls.filter(call => call === "file").length, 3);
});

test("settlement reads enforce run, reason, session and owner identity", async () => {
  await submit();
  for (const change of [{ runId: "other" }, { reason: "Other reason" }, { id: crypto.randomUUID() }, { ownerHash: "other" }]) {
    await assert.rejects(readReturnSettlementStep({ ...runContext(), ...change }));
  }
});

test("storage failure before dispatch retries safely, lost confirmation response reuses the stored result", async () => {
  await submit();
  const run = runContext();
  await lookupOrderStep(run);
  fixture.beforeWrite = action => {
    if (action.intent) throw new Error("transient storage error");
  };
  await assert.rejects(notifyReturnStep(run));
  assert.deepEqual(fixture.calls, ["lookup"]);
  fixture.beforeWrite = undefined;
  await notifyReturnStep(run);
  fixture.afterWrite = action => {
    if (action.task.refund) {
      fixture.afterWrite = undefined;
      throw new Error("lost confirmation");
    }
  };
  await authorizeRefundStep(run);
  assert.equal((await child()).status, "filed");
  assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", "file"]);
});

for (const [effect, step] of [["notifying", notifyReturnStep], ["authorizing", authorizeRefundStep], ["filing", fileReturnStep]]) {
  test(effect + " success without a persisted checkpoint leaves an unresolved intent on replay", async () => {
    const { actionId } = await submit();
    const run = runContext();
    await lookupOrderStep(run);
    if (effect !== "notifying") await notifyReturnStep(run);
    if (effect === "filing") await authorizeRefundStep(run);
    fixture.beforeWrite = next => {
      if (!next.intent) throw new Error("storage offline after dispatch");
    };
    await assert.rejects(step(run), /temporarily unavailable/);
    assert.equal(ledger().intent.effect, effect);
    const calls = [...fixture.calls];
    fixture.beforeWrite = undefined;
    assert.equal((await step(run)).kind, "pending");
    assert.equal((await child()).status, "outcome_unknown");
    assert.equal((await (await get(actionId)).json()).status, "outcome_unknown");
    assert.deepEqual(fixture.calls, calls);
  });
}

test("GET checks origin, session, ledger owner and action ID and exposes only public fields", async () => {
  const { actionId } = await submit();
  const final = await child();
  const response = await get(actionId);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  assert.deepEqual(await response.json(), final);
  assert.doesNotMatch(JSON.stringify(final), /private|email|items|ownerHash|reason|intent|runId|token/);
  assert.equal((await get(actionId, "https://evil.invalid")).status, 403);
  const unknown = await get(crypto.randomUUID());
  assert.equal(unknown.status, 404);
  const text = await unknown.text();
  assert.equal((await get("invalid")).status, 404);
  const other = { id: crypto.randomUUID(), ownerHash: hash("b".repeat(64)) };
  fixture.sessions.set(sessionKey(other.id), { ...other, messages: [] });
  fixture.cookie = other.id + "." + "b".repeat(64);
  assert.equal((await get(actionId)).status, 404);
  fixture.cookie = owner.id + "." + "a".repeat(64);
  const key = [...store.keys()][0];
  store.set(key, JSON.stringify({ ...ledger(), ownerHash: "foreign" }));
  const foreign = await get(actionId);
  assert.equal(foreign.status, 404);
  assert.equal(await foreign.text(), text);
  assert.match(foreign.headers.get("Cache-Control"), /no-store/);
  fixture.cookie = undefined;
  assert.equal((await get(actionId)).status, 404);
});


test("saved return discovery survives a missing parent and does not access Workflow", async () => {
  const receipt = await submit();
  await child();
  const { GET: discover } = await import("../app/api/chat/returns/route.ts");
  const read = (query = "", origin = "https://shop.invalid") => discover(new Request("https://shop.invalid/api/chat/returns" + query, { headers: { origin } }));
  fixture.missingRun = true;
  const before = structuredClone(session());
  const starts = fixture.starts.length;
  fixture.noWorkflow = true;
  const response = await read("?id=" + owner.id);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { id: owner.id, returnReferences: [{ actionId: receipt.actionId, orderId: input.orderId }] });
  assert.deepEqual(session(), before);
  assert.equal((await (await get(receipt.actionId)).json()).status, "filed");
  assert.equal((await read("?id=" + crypto.randomUUID())).status, 404);
  assert.equal((await read("", "https://evil.invalid")).status, 403);
  fixture.cookie = owner.id + "." + "b".repeat(64);
  assert.equal((await read()).status, 404);
  fixture.cookie = undefined;
  assert.equal((await read()).status, 404);
  fixture.cookie = owner.id + "." + "a".repeat(64);
  session().expiresAt = Date.now() - 1;
  assert.equal((await read()).status, 404);
  assert.equal(fixture.starts.length, starts);
  assert.deepEqual(fixture.wakes, []);
});

test("cancellation before intent persistence stays uncertain until the original filing confirms", async () => {
  const receipt = await submit();
  const run = runContext();
  await lookupOrderStep(run);
  await notifyReturnStep(run);
  await authorizeRefundStep(run);
  const paused = Promise.withResolvers();
  const release = Promise.withResolvers();
  fixture.beforeWrite = async action => {
    if (action.intent?.effect === "filing") {
      fixture.beforeWrite = undefined;
      paused.resolve();
      await release.promise;
    }
  };
  const filing = fileReturnStep(run);
  await paused.promise;
  fixture.runStatus = "cancelled";
  try {
    assert.equal((await (await get(receipt.actionId)).json()).status, "outcome_unknown");
    assert.equal((await submit()).status, "outcome_unknown");
    assert.equal(ledger().intent, undefined);
  } finally { release.resolve(); }
  assert.equal((await filing).status, "filed");
  assert.equal((await (await get(receipt.actionId)).json()).status, "filed");
  assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", "file"]);
  assert.equal(fixture.starts.length, 1);
});

for (const [label, changes] of [
  ["missing items", { items: undefined }],
  ["partial items", { items: items.slice(0, 1) }],
  ["different whitespace product ID", { items: [{ productId: "mug", quantity: 1 }, { productId: " mug", quantity: 1 }, items[1]] }],
  ["wrong quantity", { items: [{ ...items[0], quantity: 1 }, items[1]] }],
  ["additional product", { items: [...items, { productId: "extra", quantity: 1 }] }],
  ["invalid quantity", { items: [{ productId: "mug", quantity: 0 }, items[1]] }],
  ["overflow total", { items: [{ productId: "mug", quantity: Number.MAX_SAFE_INTEGER }, { productId: "mug", quantity: 1 }, items[1]] }],
  ["missing reason", { reason: undefined }],
  ["different reason", { reason: "Not the requested reason" }],
]) test("contradictory filing confirmation: " + label, async () => {
  fixture.file = () => ok({ ...filed, ...changes });
  const receipt = await submit();
  const final = await child();
  assert.equal(final.status, "outcome_unknown");
  assert.equal(final.returnId, undefined);
  assert.equal(ledger().intent.effect, "filing");
  assert.deepEqual(await child(), final);
  assert.deepEqual(await submit(), final);
  assert.equal((await (await get(receipt.actionId)).json()).status, "outcome_unknown");
  assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", "file"]);
});

test("equivalent reordered and split product quantities confirm the full order", async () => {
  fixture.file = () => ok({ ...filed, items: [items[1], { productId: "mug", quantity: 1 }, { productId: "mug", quantity: 1 }], reason: "  " + input.reason + "  " });
  await submit();
  assert.equal((await child()).status, "filed");
});

for (const stage of ["authorize", "file"]) for (const status of [401, 403, 422]) {
  test(stage + " HTTP " + status + " is a service failure, not a business refusal", async () => {
    fixture[stage] = () => reject(status, "UNVERIFIED_CODE");
    await submit();
    const final = await child();
    assert.equal(final.status, "outcome_unknown");
    assert.equal(final.failure, "service_error");
    assert.doesNotMatch(final.message, /declined|rejected|private/);
    assert.ok(ledger().intent);
    assert.deepEqual(await child(), final);
    assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", ...(stage === "file" ? ["file"] : [])]);
  });
}


for (const code of [null, 7, ["INELIGIBLE"], { toString: 0 }, "__proto__"]) {
  test("malformed or inherited-looking service code stays a sanitized uncertain failure: " + JSON.stringify(code), async () => {
    fixture.file = () => reject(422, code);
    await submit();
    const final = await child();
    assert.equal(final.status, "outcome_unknown");
    assert.equal(final.failure, "service_error");
    assert.deepEqual(await child(), final);
    assert.deepEqual(fixture.calls, ["lookup", "notify", "authorize", "file"]);
    assert.ok(ledger().intent);
  });
}

for (const status of ["filed", "failed", "outcome_unknown"]) {
  test("status follow-up reads " + status + " without repeating admission or effects", async () => {
    const receipt = await submit();
    const args = { actionId: receipt.actionId };
    const lookup = createShoppingTools({ ...owner, messageId: "follow-up" }).getReturnStatus;
    fixture.runStatus = "pending";
    const starts = fixture.starts.length, wakes = fixture.wakes.length;
    assert.deepEqual(await lookup.execute(args), receipt);
    fixture.runStatus = "running";
    if (status === "failed") fixture.lookup = () => reject(404, "ORDER_NOT_FOUND");
    if (status === "outcome_unknown") fixture.file = () => ok({ ...filed, orderId: "wrong" });
    const final = await child();
    assert.equal(final.status, status);
    const calls = [...fixture.calls], saved = ledger();
    const output = await lookup.execute(args);
    assert.deepEqual(output, final);
    assert.equal(receipt.status, "queued");
    assert.equal(fixture.starts.length, starts);
    assert.equal(fixture.wakes.length, wakes);
    assert.deepEqual(fixture.calls, calls);
    assert.deepEqual(ledger(), saved);
    const part = { type: "tool-getReturnStatus", state: "output-available", toolCallId: "status", input: args, output };
    const history = value => prepareShoppingHistory(owner.id, [
      { id: "a", role: "assistant", parts: [value] },
      { id: "u", role: "user", parts: [{ type: "text", text: "Find mugs" }] },
    ]);
    assert.deepEqual((await history(part))[0].parts[0].output, final);
    await assert.rejects(history({ ...part, output: { ...output, status: "refunded" } }));
  });
}

test("status lookup uses only owned, live session and action records", async () => {
  const { actionId } = await submit();
  const lookup = context => createShoppingTools(context).getReturnStatus.execute({ actionId });
  await assert.rejects(lookup(undefined), /conversation/i);
  await assert.rejects(lookup({ ...owner, ownerHash: "other" }), /not found|expired/i);
  const tool = createShoppingTools(owner).getReturnStatus;
  for (const args of [{ actionId: "bad" }, { actionId, ownerHash: owner.ownerHash }]) {
    assert.equal(tool.inputSchema.safeParse(args).success, false);
    await assert.rejects(tool.execute(args), /invalid/i);
  }
  await assert.rejects(tool.execute({ actionId: crypto.randomUUID() }), /not found|expired/i);
  const key = [...store.keys()][0], action = ledger();
  for (const patch of [{ ownerHash: "other" }, { expiresAt: Date.now() - 1 }]) {
    store.set(key, JSON.stringify({ ...action, ...patch }));
    await assert.rejects(lookup(owner), /not found|expired/i);
  }
  store.set(key, JSON.stringify(action));
  session().expiresAt = Date.now() - 1;
  await assert.rejects(lookup(owner), /not found|expired/i);
});

test("unconfirmed admission and transient tracking failures retry within the step budget", async () => {
  const { actionId } = await submit();
  const lookup = () => createShoppingTools(owner).getReturnStatus.execute({ actionId });
  fixture.beforeStatusRead = () => { throw Error("private-fixture"); };
  await assert.rejects(lookup(), RetryableError);
  fixture.attempt = 3;
  await assert.rejects(lookup(), /temporarily unavailable/i);
  fixture.beforeStatusRead = undefined;
  assert.equal((await lookup()).status, "queued");
  store.set([...store.keys()][0], JSON.stringify({ ...ledger(), runId: undefined }));
  await assert.rejects(lookup(), /temporarily unavailable/i);
  store.clear();
  fixture.attempt = 1;
  await assert.rejects(lookup(), RetryableError);
  fixture.attempt = 3;
  await assert.rejects(lookup(), /temporarily unavailable/i);
  assert.equal(fixture.starts.length, 1);
  assert.deepEqual(fixture.calls, []);
});
