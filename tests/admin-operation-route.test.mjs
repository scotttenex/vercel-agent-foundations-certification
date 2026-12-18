import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";

const root = new URL("../", import.meta.url);
const stub = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "server-only") return stub("");
    if (specifier === "next/headers") return stub("export function cookies() { throw new Error('Use the request cookie'); }");
    if (specifier === "@/lib/admin-sandbox") return stub(`
      export const getAdminOperationRead = (...args) => globalThis.adminOperationTest.readOperation(...args);
      export const getAnalysisResult = (...args) => globalThis.adminOperationTest.analysis(...args);
    `);
    if (specifier.startsWith("@/lib/")) return { url: new URL(specifier.slice(2) + ".ts", root).href, shortCircuit: true };
    if (specifier.startsWith(".") && context.parentURL?.startsWith(new URL("lib/", root).href)) {
      return { url: new URL(specifier + ".ts", context.parentURL).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const route = await import("../app/api/admin/chat/operations/route.ts");
const { issueAdminToken, requireAdminSession } = await import("../lib/admin-auth.ts");
const { adminSessionKey, adminSessionScript } = await import("../lib/admin-session.ts");
const records = new Map();
const calls = [];
let token, owner, conversation, currentTurn, oldTurn, provisionalTurn, operation, terminal, readAnalysis;
const toolCallId = "tool:call_101";
const fixtureUrl = "https://shop.invalid/api/admin/chat/operations";
const lifecycle = response => response.headers.get("X-Admin-Operation-Lifecycle");

function request(fields = {}, cookie = token, headers = {}) {
  const query = new URLSearchParams({ id: conversation.id, assistantId: oldTurn.assistantId, toolCallId, ...fields });
  return new Request(`${fixtureUrl}?${query}`, { headers: { ...(cookie ? { cookie: `admin_auth=${cookie}` } : {}), ...headers } });
}
const noStore = response => assert.equal(response.headers.get("cache-control"), "no-store");
const hash = input => createHash("sha256").update(input).digest("hex");

beforeEach(async () => {
  Object.assign(process.env, { ADMIN_PASSWORD: "offline", KV_REST_API_URL: "https://redis.invalid", KV_REST_API_TOKEN: "offline" });
  records.clear();
  calls.length = 0;
  globalThis.adminOperationTest = {
    readOperation(context, assistantId, call, canonicalTerminal) {
      calls.push(["operation", context, assistantId, call, canonicalTerminal]);
      const detail = operation(context, assistantId, call);
      return detail && { operation: detail, terminal: terminal(assistantId) };
    },
    analysis(context, input) {
      calls.push(["analysis", context, input]);
      return readAnalysis(context, input);
    },
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://redis.invalid");
    assert.equal(init.cache, "no-store");
    const [method, script, count, key, previous, next] = JSON.parse(init.body);
    if (method === "SET") { records.set(script, count); return Response.json({ result: "OK" }); }
    assert.equal(method, "EVAL");
    assert.equal(count, "1");
    if (script === adminSessionScript) {
      assert.equal(previous, "");
      assert.equal(next, "", "status lookups cannot write session state");
      calls.push(["session"]);
      return Response.json({ result: records.get(key) ?? "" });
    }
    assert.equal(script, "return redis.call('GET', KEYS[1])");
    calls.push(["auth", key]);
    return Response.json({ result: records.get(key) ?? null });
  };
  token = await issueAdminToken();
  owner = await requireAdminSession(new Request(fixtureUrl, { headers: { cookie: `admin_auth=${token}` } }));
  assert.equal(owner.ownerHash, hash(token));
  oldTurn = { messageId: "first", assistantId: randomUUID(), runId: "private-run-first", state: "completed" };
  currentTurn = { messageId: "current", assistantId: randomUUID(), runId: "private-run-second", state: "running" };
  provisionalTurn = { messageId: "provisional", assistantId: randomUUID(), state: "starting" };
  conversation = {
    id: randomUUID(), authId: owner.id, ownerHash: owner.ownerHash, expiresAt: Date.now() + 60000,
    activeMessageId: "current", turns: { first: oldTurn, current: currentTurn, provisional: provisionalTurn },
  };
  records.set(adminSessionKey(conversation), JSON.stringify(conversation));
  operation = (_context, assistantId, call) => ({
    operationId: `local_${assistantId}`, assistantId, toolCallId: call,
    status: assistantId === oldTurn.assistantId ? "completed" : "running", stdout: "safe log", stderr: "", exitCode: 0, truncated: false,
    providerCommandId: "private-provider", runId: "private-run",
  });
  terminal = assistantId => assistantId === oldTurn.assistantId;
  readAnalysis = () => assert.fail("unexpected report lookup");
  calls.length = 0;
});

test("status authorizes the request and uses the matching canonical historical turn for a read-only lookup", async () => {
  assert.deepEqual(Object.keys(route), ["GET"]);
  const response = await route.GET(request());
  assert.equal(response.status, 200);
  noStore(response);
  assert.equal(lifecycle(response), "terminal");
  const payload = await response.json();
  assert.deepEqual(Object.keys(payload), ["operation"]);
  assert.equal(payload.operation.status, "completed");
  assert.equal(payload.operation.stdout, "safe log");
  assert.doesNotMatch(JSON.stringify(payload), /private-/);
  assert.deepEqual(calls.map(([kind]) => kind), ["auth", "session", "operation", "auth"]);
  assert.deepEqual(calls[2], ["operation", {
    id: conversation.id, authId: owner.id, ownerHash: owner.ownerHash,
    messageId: oldTurn.messageId, assistantId: oldTurn.assistantId, runId: oldTurn.runId,
  }, oldTurn.assistantId, toolCallId, true]);
  const second = await route.GET(request({ assistantId: currentTurn.assistantId }));
  assert.equal(lifecycle(second), "pending");
  const { operation: next } = await second.json();
  assert.equal(next.status, "running");
  assert.notEqual(next.operationId, payload.operation.operationId);
});

test("the lifecycle header distinguishes receipts with the same uncertain status without changing strict JSON", async () => {
  const uncertain = {
    operationId: `local_${oldTurn.assistantId}`, assistantId: oldTurn.assistantId, toolCallId,
    status: "uncertain", stdout: "", stderr: "", exitCode: null, truncated: false,
  };
  operation = () => uncertain;
  for (const [isTerminal, expected] of [[false, "pending"], [true, "terminal"]]) {
    terminal = () => isTerminal;
    const response = await route.GET(request());
    assert.equal(response.status, 200);
    noStore(response);
    assert.equal(lifecycle(response), expected);
    assert.deepEqual(await response.json(), { operation: uncertain });
  }
});

test("malformed, duplicate, oversize and provider-addressed queries fail before any status read", async () => {
  for (const fields of [
    { id: "not-a-uuid" }, { assistantId: "not-a-uuid" }, { toolCallId: "x".repeat(257) },
    { toolCallId: "a\u0000b" }, { toolCallId: "" }, { page: "21" }, { page: "0" }, { page: "01" },
    { page: "1.0" }, { page: "" }, { commandId: "private" }, { runId: "forged" }, { sandboxId: "private" },
  ]) {
    const response = await route.GET(request(fields));
    assert.equal(response.status, 400);
    noStore(response);
  }
  const valid = request();
  const duplicate = await route.GET(new Request(`${valid.url}&id=${conversation.id}`, { headers: valid.headers }));
  assert.equal(duplicate.status, 400);
  const oversize = await route.GET(new Request(`${valid.url}&x=${"a".repeat(2048)}`, { headers: valid.headers }));
  assert.equal(oversize.status, 400);
  assert.ok(calls.every(([kind]) => kind === "auth"));
});

test("missing auth, cross-origin requests and foreign conversations or assistant IDs cannot see status", async () => {
  const otherToken = await issueAdminToken();
  for (const [req, expected] of [
    [request({}, null), 401], [request({}, token, { origin: "https://foreign.invalid", "sec-fetch-site": "cross-site" }), 403],
    [request({}, otherToken), 404], [request({ id: randomUUID() }), 404], [request({ assistantId: randomUUID() }), 404],
  ]) {
    const response = await route.GET(req);
    assert.equal(response.status, expected);
    noStore(response);
    assert.equal(lifecycle(response), null);
  }
  assert.ok(calls.every(([kind]) => kind === "auth" || kind === "session"));
});

test("missing receipts follow their exact canonical turn lifecycle without asking for execution", async () => {
  const provisional = await route.GET(request({ assistantId: provisionalTurn.assistantId }));
  assert.equal(lifecycle(provisional), "pending");
  assert.deepEqual(await provisional.json(), { operation: null });
  assert.deepEqual(calls.map(([kind]) => kind), ["auth", "session", "auth"]);
  operation = () => undefined;
  const completed = await route.GET(request());
  assert.equal(lifecycle(completed), "terminal");
  assert.deepEqual(await completed.json(), { operation: null });
  assert.deepEqual(calls.slice(3).map(([kind]) => kind), ["auth", "session", "operation", "auth"]);
  const pending = await route.GET(request({ assistantId: currentTurn.assistantId }));
  assert.equal(lifecycle(pending), "pending");
  assert.deepEqual(await pending.json(), { operation: null });
  records.set(adminSessionKey(conversation), JSON.stringify({ ...conversation,
    turns: { ...conversation.turns, current: { ...currentTurn, state: "failed" } } }));
  const failed = await route.GET(request({ assistantId: currentTurn.assistantId }));
  assert.equal(lifecycle(failed), "terminal");
  assert.deepEqual(await failed.json(), { operation: null });
});

test("a ledger outage remains retryable and cannot imply terminal absence", async () => {
  operation = () => { throw new Error("offline ledger"); };
  const response = await route.GET(request());
  assert.equal(response.status, 503);
  assert.equal(lifecycle(response), null);
  noStore(response);
  assert.doesNotMatch(await response.text(), /offline ledger/);
});

test("mismatched receipts and over-limit logs fail closed", async () => {
  const details = operation;
  operation = (...args) => ({ ...details(...args), assistantId: currentTurn.assistantId });
  const mismatch = await route.GET(request());
  assert.equal(mismatch.status, 404);
  assert.equal(lifecycle(mismatch), null);
  noStore(mismatch);
  assert.doesNotMatch(await mismatch.text(), /safe log/);
  operation = (...args) => ({ ...details(...args), stdout: "private".repeat(3000) });
  const excess = await route.GET(request());
  assert.equal(excess.status, 503);
  noStore(excess);
  assert.doesNotMatch(await excess.text(), /private|stdout/);
});

const coverage = { state: "partial", reasons: ["returns_limit_reached"] };
const dateRange = { from: "2026-12-01", to: "2026-12-15" };
const report = {
  schemaVersion: 1, request: { kind: "return-rate" }, helperVersion: "return-rate@1",
  measure: "Return units per unit sold in the reporting window",
  selection: { status: "completed", decision: "approved", timestamp: "createdAt" },
  outcome: "calculated", counts: { ranked: 5 }, sourceCurrency: "EUR", coverage,
  sources: ["sales", "returns"].map(sourceKind => ({ sourceKind, artifactId: `analysis_${"a".repeat(64)}`, digest: "b".repeat(64),
    responseWindow: dateRange, coverage: { ...coverage, fetchedCount: 5 } })),
  rows: Array.from({ length: 5 }, (_, index) => ({ productId: `p${index}`, productName: `Product ${index}`,
    status: "ranked", returnedUnits: 1, soldUnits: 4, percent: 25, salesCurrency: "EUR" })),
  totalRowCount: 5,
};

test("only a bounded selected report page is sent, and a logout during loading discards it", async () => {
  const details = operation;
  operation = (...args) => ({ ...details(...args), report, stdout: JSON.stringify(report) });
  const page = (_context, requested) => ({
    ...requested, operationId: `local_${requested.assistantId}`, status: "historical",
    report: { ...report, rows: report.rows.slice(3), availableRowCount: 5, shownRowCount: 2 },
  });
  readAnalysis = page;
  const withoutPage = await route.GET(request());
  assert.ok(!(await withoutPage.text()).includes("Product 0"));
  const response = await route.GET(request({ page: "2" }));
  assert.equal(lifecycle(response), "terminal");
  const { operation: publicOperation, analysis } = await response.json();
  assert.equal(publicOperation.report, undefined);
  assert.equal(publicOperation.stdout, "");
  assert.equal(analysis.page, 2);
  assert.deepEqual(analysis.report.rows.map(row => row.productId), ["p3", "p4"]);
  assert.equal(calls.at(-2)[0], "analysis");
  assert.deepEqual(calls.at(-2)[2], { assistantId: oldTurn.assistantId, toolCallId, page: 2 });
  assert.equal(calls.at(-1)[0], "auth");
  readAnalysis = (...args) => {
    const identityKey = calls.find(([kind]) => kind === "auth")[1];
    records.delete(identityKey);
    return page(...args);
  };
  const revoked = await route.GET(request({ page: "2" }));
  assert.equal(revoked.status, 401);
  assert.equal(lifecycle(revoked), null);
  noStore(revoked);
  assert.doesNotMatch(await revoked.text(), /Product 3|safe log|private/);
});

test("the report query accepts page twenty and preserves valid continuation on unavailable pages", async () => {
  const details = operation;
  operation = (...args) => ({ ...details(...args), report });
  readAnalysis = (_context, { page }) => ({ status: "unavailable", message: "Report row exceeds the size limit.",
    page, ...(page < 20 ? { nextPage: page + 1 } : {}) });
  const previous = await route.GET(request({ page: "19" }));
  assert.equal(previous.status, 200);
  noStore(previous);
  assert.deepEqual((await previous.json()).analysis, {
    status: "unavailable", message: "Report row exceeds the size limit.", page: 19, nextPage: 20,
  });
  const last = await route.GET(request({ page: "20" }));
  assert.equal(last.status, 200);
  noStore(last);
  assert.equal((await last.json()).analysis.page, 20);
  assert.deepEqual(calls.at(-2)[2], { assistantId: oldTurn.assistantId, toolCallId, page: 20 });
  readAnalysis = () => ({ status: "unavailable", message: "Wrong page", page: 19, nextPage: 20 });
  assert.equal((await route.GET(request({ page: "20" }))).status, 404);
});
