import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const lib = new URL("../lib/", import.meta.url);
const stub = source => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
const hook = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(lib.href)) {
    if (specifier === "./admin-auth") return stub("export async function readAdminIdentity() {}");
    if (specifier === "@vercel/oidc") return stub("export function getContext() { return {}; } export async function getVercelOidcToken() { throw new Error('offline fixture'); }");
    if (specifier.startsWith("./") && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context);
  }
  return next(specifier, context);
} });

const {
  AdminAnalysisLimitError, computeAdminAnalysisReport, getAdminAnalysisHelperSource,
  parseAdminAnalysisReport, prepareAdminAnalysisArtifact, previewAdminAnalysisReport,
} = await import("../lib/admin-analysis.ts");
const { ADMIN_ANALYSIS_LIMITS, adminAnalysisArtifactSchema } = await import("../lib/admin-analysis-contract.ts");
const { analysisRuntimeLimits, runAdminAnalysisManifest } = await import("../lib/admin-analysis-helper.mjs");
const { getAnalysisResultInputSchema, getAnalysisResultOutputSchema } = await import("../lib/admin-sandbox-contract.ts");
const { getAnalysisResult } = await import("../lib/admin-sandbox.ts");
const { digest, workspaceNamespace } = await import("../lib/admin-workspace-store.ts");
hook.deregister();

const range = { from: "2026-12-01", to: "2026-12-15" };
const identity = {
  conversationId: "conversation-fixture", runId: "run-fixture",
  fetchedAt: "2026-12-16T00:00:00Z",
};
const rate = { kind: "return-rate" };
const stockReport = { kind: "low-stock-top-sellers" };
const failed = { data: [], meta: null, error: "fixture unavailable" };

function asProduct(id, name) {
  return { id, name, slug: `slug-${id}`, category: "test" };
}

function sale(id, name, unitsSold, currency = "USD") {
  return {
    productId: id, product: { ...asProduct(id, name), price: 1200 },
    unitsSold, ordersCount: unitsSold > 0 ? 1 : 0, revenue: unitsSold * 1200, currency,
  };
}

function sold(data, actual = range, metadata = {}) {
  return {
    data,
    meta: {
      ...actual, count: data.length, days: 15, currency: "USD",
      totals: {
        unitsSold: data.reduce((sum, row) => sum + row.unitsSold, 0),
        ordersCount: data.reduce((sum, row) => sum + row.ordersCount, 0),
        revenue: data.every(row => row.currency === "USD") ? data.reduce((sum, row) => sum + row.revenue, 0) : 0,
      },
      ...metadata,
    },
  };
}

function returned(id, products, status = "completed", decision = "approved") {
  return {
    id, items: products.map(([productId, quantity]) => ({ productId, quantity })), status, decision,
    orderId: "irrelevant-order", callback: "https://secret.example/callback", reason: "private customer reason",
    scheduledFireAt: "2026-12-04T10:00:00Z", refundAmount: null, notes: "private notes",
    createdAt: "2026-12-03T00:00:00Z", updatedAt: "2026-12-04T10:00:00Z",
    processedAt: status === "completed" ? "2026-12-04T10:00:00Z" : null,
    order: { id: "irrelevant-order", total: 5000, status: "delivered", customerEmail: "secret@example.test" },
  };
}

function returns(data, actual = range, count = data.length) {
  return { data, meta: { ...actual, count, sourceSecret: "not a calculation field" } };
}

function stock(id, quantity, name = id) {
  return {
    productId: id, product: asProduct(id, name), stock: quantity,
    inStock: quantity > 0, lowStock: quantity > 0 && quantity <= 5, updatedAt: "2026-12-15T17:00:00Z",
  };
}

function stocked(data, page = 1, limit = 50, total = data.length, metadata = {}) {
  const totalPages = Math.ceil(total / limit);
  return { data, meta: { pagination: {
    page, limit, total, totalPages, hasNextPage: page < totalPages, hasPreviousPage: page > 1, ...metadata,
  } } };
}

function artifact(sourceKind, requestedFilters, result, overrides = {}) {
  return prepareAdminAnalysisArtifact({ ...identity, toolCallId: `tool-${sourceKind}`, ...overrides }, {
    sourceKind, requestedFilters, result,
  });
}

function report(request, ...prepared) {
  return computeAdminAnalysisReport(request, prepared.map(value => value.artifact));
}

function reportFromManifest(request, ...artifacts) {
  const files = new Map();
  const references = artifacts.map(artifact => {
    const { artifactId, sourceKind } = artifact;
    const path = `/inputs/${artifactId}.json`;
    const bytes = Buffer.from(JSON.stringify(artifact));
    files.set(path, bytes);
    return { artifactId, sourceKind, digest: digest(bytes), path };
  });
  const manifest = { schemaVersion: 1, request, artifacts: references };
  const result = runAdminAnalysisManifest(manifest, path => files.get(path));
  assert.deepEqual(result.sources.map(source => source.digest), references.map(reference => reference.digest));
  return parseAdminAnalysisReport(JSON.stringify(result), manifest);
}

function rowById(report, productId) {
  return report.rows.find(row => row.productId === productId);
}

function historicalReportReader(t, report) {
  const owner = {
    id: "conversation-fixture", authId: "login-fixture", ownerHash: "a".repeat(64),
    messageId: "message-fixture", assistantId: "assistant-fixture", runId: "run-fixture",
  };
  const toolCallId = "historical-call";
  const operationId = "b".repeat(64);
  const env = {
    VERCEL_PROJECT_ID: "prj_offline", VERCEL_ENV: "development", VERCEL_TOKEN: "provider-offline",
    VERCEL_TEAM_ID: "team_offline", VERCEL_OIDC_TOKEN: "",
    KV_REST_API_URL: "https://redis.invalid", KV_REST_API_TOKEN: "redis-offline",
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const namespace = workspaceNamespace(env.VERCEL_PROJECT_ID);
  const key = `${namespace.key}:turn:${digest(JSON.stringify([owner.id, owner.authId, owner.ownerHash, owner.assistantId]))}`;
  const detail = {
    operationId, assistantId: owner.assistantId, toolCallId, status: "completed",
    exitCode: 0, stdout: "", stderr: "", truncated: false, report,
  };
  const receipt = { owner, operationId, toolCallId, kind: "bash", state: "terminal", outcome: { kind: "bash", detail } };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, env.KV_REST_API_URL);
    assert.deepEqual(JSON.parse(init.body), ["EVAL", "return redis.call('GET', KEYS[1]) or ''", "1", key]);
    return Response.json({ result: JSON.stringify({ schemaVersion: 1, receipts: [receipt] }) });
  });
  return input => getAnalysisResult(owner, { assistantId: owner.assistantId, toolCallId, ...input });
}

test("stored @1 reports page through each retained row once without recalculating it", async t => {
  const completed = {
    schemaVersion: 1,
    request: rate,
    helperVersion: "return-rate@1",
    sources: [["returns", "a", 1], ["sales", "b", 6]].map(([sourceKind, hex, fetchedCount]) => ({
      sourceKind, artifactId: `analysis_${hex.repeat(64)}`, digest: hex.repeat(64),
      responseWindow: range, coverage: { fetchedCount, state: "complete", reasons: [] },
    })),
    coverage: { state: "complete", reasons: [] },
    sourceCurrency: "USD",
    outcome: "calculated",
    selection: { status: "completed", decision: "approved", timestamp: "createdAt" },
    measure: "Return units per unit sold in the reporting window",
    counts: { ranked: 6 },
    totalRowCount: 6,
    rows: Array.from({ length: 6 }, (_, index) => ({ productId: `p${index}`, productName: "🌱".repeat(160),
      salesCurrency: "USD", status: "ranked", soldUnits: 10, returnedUnits: index === 0 ? 31 : 0, percent: index === 0 ? 310 : 0 })),
  };
  assert.equal(previewAdminAnalysisReport(completed).rows[0].percent, 310);
  const read = historicalReportReader(t, completed);
  const pages = [];
  for (let page = 1; page !== undefined;) {
    const result = await read({ page });
    assert.equal(result.status, "historical");
    assert.equal(result.report.helperVersion, "return-rate@1");
    assert.equal(result.page, page);
    assert.equal(result.report.rows.length, 2);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= ADMIN_ANALYSIS_LIMITS.reportPreviewBytes);
    pages.push(result);
    page = result.nextPage;
  }
  assert.deepEqual(pages.flatMap(page => page.report.rows), completed.rows);
  for (const prior of pages.toReversed()) assert.deepEqual(await read({ page: prior.page }), prior);
  assert.deepEqual((await read({ productId: "p4" })).report.rows, [completed.rows[4]]);
});

test("a final report row fitting exactly 3072 bytes remains readable", async t => {
  const completed = report(rate, artifact("returns", range, returns([])), artifact("sales", range, sold([sale("a", "", 10)])));
  const expected = {
    status: "historical", assistantId: "assistant-fixture", toolCallId: "historical-call", operationId: "b".repeat(64), page: 1, nextPage: undefined,
    report: { ...completed, shownRowCount: 1, availableRowCount: 1 },
  };
  completed.rows[0].productName = "x";
  completed.rows[0].productName += "x".repeat(3072 - Buffer.byteLength(JSON.stringify(expected)));
  assert.equal(Buffer.byteLength(JSON.stringify(expected)), 3072);
  assert.equal(getAnalysisResultOutputSchema.safeParse(expected).success, true);
  assert.deepEqual(await historicalReportReader(t, completed)({ page: 1 }), expected);
});

test("a retained row that cannot fit has an unavailable page and later rows remain reachable", async t => {
  const rows = [sale("a", "First", 10), sale("b", "🌱".repeat(800), 10), sale("c", "Last", 10)];
  const completed = report(rate, artifact("returns", range, returns([])), artifact("sales", range, sold(rows)));
  assert.equal(completed.rows.length, 3);
  const read = historicalReportReader(t, completed);
  const first = await read({ page: 1 });
  assert.deepEqual(first.report.rows.map(row => row.productId), ["a"]);
  const unavailable = await read({ page: first.nextPage });
  assert.equal(unavailable.status, "unavailable");
  assert.match(unavailable.message, /size limit/);
  assert.equal(unavailable.page, 2);
  assert.equal(unavailable.nextPage, 3);
  const last = await read({ page: unavailable.nextPage });
  assert.deepEqual(last.report.rows.map(row => row.productId), ["c"]);
  assert.equal(last.nextPage, undefined);
  assert.deepEqual(await read({ page: 2 }), unavailable);
  assert.equal((await read({ productId: "b" })).status, "unavailable");
});

test("a report with no retained rows cannot show an empty page for calculated rows", async t => {
  const completed = report(rate, artifact("returns", range, returns([])),
    artifact("sales", range, sold([sale("p", "🌱".repeat(2_000), 10)])));
  assert.equal(completed.rows.length, 0);
  assert.equal(completed.totalRowCount, 1);
  const read = historicalReportReader(t, completed);
  const result = await read({ page: 1 });
  assert.equal(result.status, "unavailable");
  assert.equal(result.page, 1);
  assert.equal(result.nextPage, undefined);
});

test("historical contracts bound page numbers and the full serialized result in UTF-8 bytes", () => {
  const ref = { assistantId: "assistant", toolCallId: "call" };
  const page = { status: "unavailable", message: "A report row exceeds the size limit.", page: 19, nextPage: 20 };
  assert.equal(getAnalysisResultInputSchema.safeParse({ ...ref, page: 20 }).success, true);
  assert.equal(getAnalysisResultInputSchema.safeParse({ ...ref, page: 21 }).success, false);
  assert.equal(getAnalysisResultOutputSchema.safeParse(page).success, true);
  assert.equal(getAnalysisResultOutputSchema.safeParse({ ...page, nextPage: 21 }).success, false);
  assert.equal(getAnalysisResultOutputSchema.safeParse({ ...page, page: 21 }).success, false);
  const completed = report(rate, artifact("returns", range, returns([])), artifact("sales", range, sold([sale("p", "", 10)])));
  const result = {
    ...ref, operationId: "operation", status: "historical", page: 20,
    report: { ...completed, availableRowCount: 1, shownRowCount: 1 },
  };
  const row = result.report.rows[0];
  row.productName = "";
  const remaining = ADMIN_ANALYSIS_LIMITS.reportPreviewBytes - Buffer.byteLength(JSON.stringify(result));
  row.productName = "🌱".repeat(Math.floor(remaining / 4)) + "x".repeat(remaining % 4);
  assert.equal(getAnalysisResultOutputSchema.safeParse(result).success, true);
  row.productName += "x";
  assert.equal(getAnalysisResultOutputSchema.safeParse(result).success, false);
  row.productName = "";
  assert.equal(getAnalysisResultOutputSchema.safeParse({ ...result, page: 21 }).success, false);
});

const bestsellerSales = [
  sale("mug", "Mug A", 20), sale("shirt", "Shirt B", 10),
  sale("hat", "Hat C", 5), sale("pin", "Pin D", 0),
];

test("prepares deterministic, server-bound staged bytes with only allowlisted fields", () => {
  const historical = returns([returned("r1", [["mug", 2]])]);
  const filters = { ...range, status: "completed", decision: "approved", analysis: true };
  const prepared = artifact("returns", filters, historical);
  assert.deepEqual(prepared, artifact("returns", filters, structuredClone(historical)));
  assert.deepEqual(JSON.parse(prepared.json), adminAnalysisArtifactSchema.parse(prepared.artifact));
  assert.equal(prepared.digest.length, 64);
  assert.match(prepared.artifact.artifactId, /^analysis_[a-f0-9]{64}$/);
  assert.notEqual(prepared.artifact.artifactId, artifact("returns", filters, historical, { runId: "other-run" }).artifact.artifactId);
  assert.notEqual(prepared.digest, artifact("returns", filters, returns([returned("r1", [["mug", 3]])])).digest);
  assert.equal(prepared.artifact.moneyUnit, "cents");
  assert.equal(prepared.artifact.sourceCurrency, undefined);
  assert.equal(prepared.artifact.rows[0].refundAmount, null);
  assert.deepEqual(prepared.artifact.requestedFilters, { ...range, status: "completed", decision: "approved" });
  assert.deepEqual(prepared.artifact.sourceMetadata, { count: 1, effectiveLimit: 25, timestamp: "createdAt" });
  for (const unneeded of ["reason", "notes", "callback", "orderId", "scheduledFireAt", "customerEmail", "sourceSecret"]) {
    assert.equal(prepared.json.includes(`"${unneeded}"`), false);
  }
  assert.equal(artifact("returns", range, failed), null);
  assert.equal(artifact("sales", range, failed), null);
  assert.equal(artifact("inventory", {}, failed), null);
  assert.equal(artifact("returns", range, returns([])).artifact.rows.length, 0);
  const invalid = returned("bad", [["mug", "2"]]);
  assert.throws(() => artifact("returns", range, returns([invalid])), /Invalid input/);
});

test("computes the documented period proxy from eligible units and preserves denominator outcomes", () => {
  const returnsData = [
    returned("mug-1", [["mug", 1], ["mug", 1], ["pin", 1]]),
    returned("mug-1", [["pin", 1], ["mug", 1], ["mug", 1]]),
    returned("shirt-1", [["shirt", 3]]),
    returned("missing-1", [["missing", 2]]),
    returned("sticker-1", [["sticker", 3]]),
    returned("rejected-1", [["mug", 100]], "completed", "rejected"),
    returned("pending-1", [["shirt", 100]], "pending", null),
  ];
  const r = artifact("returns", range, returns(returnsData));
  const s = artifact("sales", range, sold([...bestsellerSales, sale("sticker", "Sticker", 2)]));
  const result = report(rate, s, r);
  assert.equal(result.helperVersion, "return-rate@2");
  assert.equal(result.measure, "Return units per unit sold in the reporting window");
  assert.deepEqual(result.selection, { status: "completed", decision: "approved", timestamp: "createdAt" });
  assert.deepEqual(result.rows.map(row => [row.productId, row.returnedUnits, row.soldUnits, row.percent, row.status]), [
    ["sticker", 3, 2, 150, "ranked"],
    ["shirt", 3, 10, 30, "ranked"],
    ["mug", 2, 20, 10, "ranked"],
    ["hat", 0, 5, 0, "ranked"],
    ["missing", 2, null, null, "sales_unavailable"],
    ["pin", 1, 0, null, "zero_sales"],
  ]);
  assert.equal(rowById(result, "missing").productName, null);
  assert.equal(rowById(result, "mug").productName, "Mug A");
  assert.equal(result.coverage.state, "partial");
  assert.ok(result.coverage.reasons.includes("sales_missing_products"));
});

test("compares actual windows at equivalent offsets and rejects unequal sub-millisecond bounds", () => {
  const r = artifact("returns", range, returns([returned("r1", [["mug", 2]])]));
  const same = { from: "2026-11-30T19:00:00-05:00", to: "2026-12-16T00:59:59.999+01:00" };
  const s = artifact("sales", range, sold(bestsellerSales, same));
  assert.equal(report(rate, r, s).rows[0].percent, 10);
  assert.equal(s.artifact.coverage.state, "complete");

  const slightDifference = { ...same, to: "2026-12-16T00:59:59.9991+01:00" };
  const mismatched = artifact("sales", range, sold(bestsellerSales, slightDifference));
  const result = report(rate, r, mismatched);
  assert.equal(result.outcome, "window_mismatch");
  assert.deepEqual(result.sources.map(source => source.responseWindow), [range, slightDifference]);
  assert.equal(rowById(result, "mug").returnedUnits, 2);
  assert.equal(rowById(result, "mug").soldUnits, 20);
  assert.ok(result.rows.every(row => row.percent === null));
  assert.ok(result.coverage.reasons.includes("actual_windows_differ"));
  assert.ok(result.coverage.reasons.includes("requested_window_differs"));
});

test("strictly checks eligible timestamps with inclusive offset and full fractional bounds", () => {
  const actual = { from: "2026-12-01T00:00:00.1234567891Z", to: "2026-12-15T23:59:59.9991234567Z" };
  const timestamps = [
    ["valid", "2026-11-30T19:00:00.12345678910-05:00"],
    ["valid", "2026-12-16T00:59:59.999123456700+01:00"],
    ["before", "2026-12-01T00:00:00.12345678909Z"],
    ["after", "2026-12-15T23:59:59.99912345671Z"],
    ["invalid-calendar", "2026-11-31T19:00:00.12345678910-05:00"],
    ["invalid-offset", "2026-12-08T12:30:00+0500"],
    ["invalid-time", "2026-12-08T24:00:00Z"],
    ["invalid-text", "yesterday"],
    ["invalid-date-only", "2026-12-08"],
    ["before", "2026-12-03T12:00:00Z"],
  ];
  const data = timestamps.map(([productId, createdAt], index) => ({ ...returned(`r${index}`, [[productId, 1]]), createdAt }));
  data.push({ ...returned("pending", [["valid", 100]], "pending", null), createdAt: "bad" });
  const r = artifact("returns", actual, returns(data, actual));
  const products = [...new Set(timestamps.map(([id]) => id)), "unaffected"];
  const s = artifact("sales", actual, sold(products.map(id => sale(id, id, 10)), actual));
  const expectedReasons = ["return_timestamp_invalid", "return_timestamp_outside_window"];
  assert.equal(r.artifact.coverage.state, "partial");
  for (const reason of expectedReasons) assert.ok(r.artifact.coverage.reasons.includes(reason));

  const legacy = { ...r.artifact, coverage: { ...r.artifact.coverage, state: "complete", reasons: ["refund_currency_not_supplied"] } };
  for (const result of [report(rate, r, s), reportFromManifest(rate, legacy, s.artifact)]) {
    assert.equal(result.coverage.state, "partial");
    for (const reason of expectedReasons) assert.ok(result.coverage.reasons.includes(reason));
    assert.equal(rowById(result, "valid").returnedUnits, 2);
    assert.equal(rowById(result, "valid").percent, 20);
    assert.equal(rowById(result, "unaffected").percent, 0);
    for (const productId of products.filter(id => id !== "valid" && id !== "unaffected")) {
      assert.equal(rowById(result, productId).returnedUnits, null);
      assert.equal(rowById(result, productId).percent, null);
      assert.equal(rowById(result, productId).status, "returns_unavailable");
    }
  }
});

test("date-only bounds end at .999 UTC and invalid persisted windows make reports unavailable", () => {
  const r = artifact("returns", range, returns([
    { ...returned("start", [["mug", 1]]), createdAt: "2026-12-01T00:00:00Z" },
    { ...returned("end", [["mug", 1]]), createdAt: "2026-12-15T23:59:59.9990Z" },
    { ...returned("late", [["shirt", 1]]), createdAt: "2026-12-15T23:59:59.9991Z" },
  ]));
  const s = artifact("sales", range, sold(bestsellerSales));
  const i = artifact("inventory", {}, stocked([]));
  const result = report(rate, r, s);
  assert.equal(rowById(result, "mug").returnedUnits, 2);
  assert.equal(rowById(result, "shirt").returnedUnits, null);
  const mixed = { from: "2026-12-15T23:59:59.999Z", to: range.to };
  const lastInstant = { ...returned("mixed", [["mug", 1]]), createdAt: mixed.from };
  const mixedRate = report(rate, artifact("returns", {}, returns([lastInstant], mixed)), artifact("sales", {}, sold(bestsellerSales, mixed)));
  assert.equal(rowById(mixedRate, "mug").percent, 5);
  for (const responseWindow of [
    { from: "2026-02-29", to: range.to },
    { from: "2026-12-12T00:00:00", to: range.to },
    { from: "2026-12-15T23:59:59.9991Z", to: range.to },
  ]) {
    assert.equal(artifact("returns", {}, returns([], responseWindow)), null);
    assert.equal(artifact("sales", {}, sold([], responseWindow)), null);
    assert.throws(() => reportFromManifest(rate, { ...r.artifact, responseWindow }, s.artifact), /reporting window/);
    assert.throws(() => reportFromManifest(stockReport, { ...s.artifact, responseWindow }, i.artifact), /reporting window/);
  }
});

test("a date-only return cannot establish units in a midnight-only response window", () => {
  const window = { from: "2026-12-15T00:00:00Z", to: "2026-12-15T00:00:01Z" };
  const r = artifact("returns", {}, returns([
    { ...returned("day-precision", [["mug", 3]]), createdAt: "2026-12-15" },
  ], window));
  const s = artifact("sales", {}, sold([sale("mug", "Mug", 10)], window));
  for (const result of [report(rate, r, s), reportFromManifest(rate, r.artifact, s.artifact)]) {
    assert.equal(result.coverage.state, "partial");
    assert.ok(result.coverage.reasons.includes("return_timestamp_invalid"));
    assert.equal(rowById(result, "mug").returnedUnits, null);
    assert.equal(rowById(result, "mug").percent, null);
  }
});

test("uses unrounded ratios and exact product IDs for deterministic ranking", () => {
  const r = artifact("returns", range, returns([
    returned("r1", [["a", 1], ["q", 1], ["z", 1], ["0", 2]]),
  ]));
  const s = artifact("sales", range, sold([
    sale("a", "Same name", 10_000), sale("z", "Same name", 9_999),
    sale("q", "Same name", 9_999), sale("0", "Same name", 19_998),
  ]));
  assert.deepEqual(report(rate, r, s).rows.map(({ productId, percent }) => [productId, percent]), [
    ["0", 0.01], ["q", 0.01], ["z", 0.01], ["a", 0.01],
  ]);
});

test("qualifies capped and count-mismatched returns regardless of an explicit limit", () => {
  const s = artifact("sales", range, sold(bestsellerSales));
  const defaultLimitRows = Array.from({ length: 25 }, (_, n) => returned(`r-${n}`, [["mug", 1]]));
  const cases = [
    [{}, returns(defaultLimitRows), "returns_limit_reached", 125],
    [{ limit: 2 }, returns(defaultLimitRows.slice(0, 2)), "returns_limit_reached", 10],
    [{ limit: 50 }, returns(defaultLimitRows.slice(0, 1), range, 30), "returns_count_mismatch", 5],
  ];
  for (const [filter, data, reason, percent] of cases) {
    const r = artifact("returns", { ...range, ...filter }, data);
    const out = report(rate, r, s);
    assert.equal(out.coverage.state, "partial");
    assert.ok(out.coverage.reasons.includes(reason));
    assert.equal(rowById(out, "mug").percent, percent);
    assert.equal(rowById(out, "hat").status, "none_observed");
    assert.equal(rowById(out, "hat").returnedUnits, null);
  }
  const excluded = artifact("returns", { ...range, decision: "rejected" }, returns([]));
  const out = report(rate, excluded, s);
  assert.equal(out.outcome, "returns_unavailable");
  assert.ok(out.rows.every(row => row.percent === null));
});

test("does not rank affected products when return IDs or sales rows conflict", () => {
  const r = artifact("returns", range, returns([
    returned("conflict", [["shirt", 20], ["hat", 5]]),
    returned("conflict", [["shirt", 4]]),
    returned("clear", [["mug", 2], ["pin", 1]]),
  ]));
  const s = artifact("sales", range, sold([...bestsellerSales, sale("mug", "Mug A", 21)]));
  const out = report(rate, r, s);
  assert.equal(rowById(out, "shirt").status, "conflicting_returns");
  assert.equal(rowById(out, "hat").returnedUnits, null);
  assert.equal(rowById(out, "mug").status, "conflicting_sales");
  assert.equal(rowById(out, "mug").soldUnits, null);
  assert.equal(rowById(out, "pin").status, "zero_sales");
  assert.equal(out.counts.ranked, undefined);
  assert.ok(out.coverage.reasons.includes("conflicting_sales"));
  assert.ok(out.coverage.reasons.includes("conflicting_returns"));
});

test("preserves currencies and backend totals without combining revenue across currencies", () => {
  const s = artifact("sales", range, sold([sale("mug", "Mug A", 20), sale("shirt", "Shirt B", 10, "EUR")],
    range, { totals: { unitsSold: 32, ordersCount: 2, revenue: 23999 } }));
  assert.equal(s.artifact.sourceCurrency, "USD");
  assert.deepEqual(s.artifact.sourceMetadata.totals, { unitsSold: 32, ordersCount: 2, revenue: 23999 });
  assert.deepEqual(s.artifact.sourceMetadata.rowTotals, {
    unitsSold: 30, ordersCount: 2, revenueByCurrency: [{ currency: "EUR", revenue: 12000 }, { currency: "USD", revenue: 24000 }],
  });
  assert.ok(s.artifact.coverage.reasons.includes("sales_currency_mismatch"));
  assert.ok(s.artifact.coverage.reasons.includes("sales_totals_mismatch"));
  const r = artifact("returns", range, returns([returned("usd-unknown", [["shirt", 3]])]));
  const out = report(rate, r, s);
  assert.equal(rowById(out, "shirt").percent, 30);
  assert.equal(rowById(out, "shirt").salesCurrency, "EUR");
  assert.ok(out.coverage.reasons.includes("refund_currency_not_supplied"));
  const invalid = sold([sale("mug", "Mug A", 20)]);
  delete invalid.data[0].currency;
  assert.throws(() => artifact("sales", range, invalid), /Invalid input/);
});

test("ranks top N by sold units before checking current inventory and keeps stock-outs separate", () => {
  const s = artifact("sales", range, sold(bestsellerSales));
  const i = artifact("inventory", {}, stocked([
    stock("mug", 3), stock("shirt", 8), stock("hat", 1), stock("pin", 0),
  ]));
  const defaultReport = report(stockReport, s, i);
  assert.equal(defaultReport.request.topN, 5);
  assert.equal(defaultReport.helperVersion, "low-stock-top-sellers@2");
  assert.deepEqual(defaultReport.rows.map(({ productId, rank, soldUnits, stock, status, lowStock }) =>
    [productId, rank, soldUnits, stock, status, lowStock]), [
    ["mug", 1, 20, 3, "low_stock", true],
    ["hat", 3, 5, 1, "low_stock", true],
    ["pin", 4, 0, 0, "out_of_stock", false],
    ["shirt", 2, 10, 8, "in_stock", false],
  ]);
  assert.equal(rowById(defaultReport, "mug").updatedAt, "2026-12-15T17:00:00Z");
  assert.equal(defaultReport.sources[1].responseWindow, null);
  assert.deepEqual(report({ ...stockReport, topN: 2 }, i, s).rows.map(row => row.productId), ["mug", "shirt"]);
});

test("suppresses every top-seller rank on a sales conflict, even below the cutoff", () => {
  const i = artifact("inventory", {}, stocked([stock("a", 3), stock("b", 2)]));
  const a = sale("a", "A", 100);
  const b = sale("b", "B", 10);
  const request = { ...stockReport, topN: 1 };
  for (const conflict of [sale("a", "A", 90), sale("b", "B", 9)]) {
    const s = artifact("sales", range, sold([a, b, conflict]));
    const result = report(request, s, i);
    assert.deepEqual(result.rows, []);
    assert.deepEqual(result.counts, {});
    assert.equal(result.totalRowCount, 0);
    assert.equal(result.coverage.state, "partial");
    assert.ok(result.coverage.reasons.includes("sales_ranking_unavailable"));
  }
  const duplicate = artifact("sales", range, sold([a, b, structuredClone(a)]));
  assert.deepEqual(report({ ...request, topN: 2 }, duplicate, i).rows.map(row => [row.productId, row.rank]), [["a", 1], ["b", 2]]);
});

test("assembles multiple inventory pages with shared filters and distinct fetched and staged counts", () => {
  const requestedFilters = { limit: 2, inStock: true, lowStock: false, analysis: true };
  const page = (rows, page) => ({ requestedFilters: { ...requestedFilters, page }, result: stocked(rows, page, 2, 4) });
  const pages = [
    page([stock("mug", 13), stock("shirt", 8)], 1),
    page([stock("mug", 13), stock("hat", 7)], 2),
  ];
  const prepared = prepareAdminAnalysisArtifact({ ...identity, toolCallId: "inv" }, { sourceKind: "inventory", requestedFilters, pages });
  assert.equal(prepared.artifact.coverage.fetchedCount, 4);
  assert.equal(prepared.artifact.rows.length, 3);
  assert.equal(prepared.preview.omittedCount, 1);
  assert.equal(prepared.artifact.requestedFilters.lowStock, false);
  assert.equal(prepared.artifact.requestedFilters.analysis, undefined);
  assert.equal(prepared.artifact.sourceMetadata.validatedPrefix, true);
  assert.deepEqual(prepared.artifact.sourceMetadata.pages.map(meta => meta.page), [1, 2]);
  assert.ok(prepared.artifact.coverage.reasons.includes("inventory_not_atomic"));
  assert.ok(prepared.artifact.coverage.reasons.includes("inventory_duplicate_products"));

  const s = artifact("sales", range, sold(bestsellerSales));
  const checked = report(stockReport, s, prepared);
  const pin = rowById(checked, "pin");
  assert.equal(pin.status, "outside_inventory_filter");
  assert.equal(pin.stock, null);
  assert.equal(pin.inStock, null);
  assert.ok(checked.coverage.reasons.includes("inventory_filtered"));

  const wrongFilters = prepareAdminAnalysisArtifact({ ...identity, toolCallId: "inv" }, {
    sourceKind: "inventory", requestedFilters, pages: [pages[0], { ...pages[1], requestedFilters: { ...requestedFilters, page: 2, lowStock: true } }],
  });
  assert.ok(wrongFilters.artifact.coverage.reasons.includes("inventory_pagination_inconsistent"));
  assert.deepEqual(wrongFilters.artifact.rows.map(row => row.productId), ["mug", "shirt"]);
});

test("reports conflicting or missing inventory and detects repeated and failed pages", () => {
  const s = artifact("sales", range, sold(bestsellerSales));
  const limit = 2;
  const requestedFilters = { limit };
  const first = { requestedFilters, result: stocked([stock("mug", 3), stock("shirt", 8)], 1, limit, 4) };
  const prepare = result => prepareAdminAnalysisArtifact({ ...identity, toolCallId: "inv" }, {
    sourceKind: "inventory", requestedFilters, pages: [first, { requestedFilters: { limit, page: 2 }, result }],
  });
  const badPage = stocked([stock("hat", 1), stock("pin", 3)], 1, limit, 4);
  const repeated = prepare(badPage);
  assert.ok(repeated.artifact.coverage.reasons.includes("inventory_pagination_inconsistent"));
  assert.deepEqual(repeated.artifact.rows.map(row => row.productId), ["mug", "shirt"]);
  assert.equal(repeated.artifact.coverage.fetchedCount, 2);
  assert.deepEqual(repeated.artifact.sourceMetadata.pages.map(meta => meta.page), [1]);
  assert.equal(repeated.artifact.sourceMetadata.validatedPrefix, true);
  assert.equal(adminAnalysisArtifactSchema.safeParse({ ...repeated.artifact,
    sourceMetadata: { ...repeated.artifact.sourceMetadata, validatedPrefix: false } }).success, false);
  const prefix = reportFromManifest(stockReport, s.artifact, repeated.artifact);
  assert.equal(rowById(prefix, "mug").stock, 3);
  assert.equal(rowById(prefix, "hat").stock, null);

  const legacy = { ...repeated.artifact,
    coverage: { ...repeated.artifact.coverage, fetchedCount: 4 },
    sourceMetadata: { pages: [first.result.meta.pagination, badPage.meta.pagination] },
    rows: [...repeated.artifact.rows, ...badPage.data.map(({ product, ...row }) => ({ ...row, productName: product.name }))],
  };
  const staleCoverage = { fetchedCount: 4, shownCount: 2, state: "complete", reasons: [] };
  for (const input of [legacy, { ...legacy, coverage: staleCoverage },
    { ...legacy, sourceMetadata: { ...legacy.sourceMetadata, validatedPrefix: true } }]) {
    const out = reportFromManifest(stockReport, s.artifact, input);
    assert.equal(out.coverage.state, "partial");
    assert.equal(out.totalRowCount, s.artifact.rows.length);
    assert.ok(out.rows.every(row => row.status === "inventory_unavailable" && row.stock === null && row.lowStock === null));
  }
  const { validatedPrefix: _validatedPrefix, ...metadata } = repeated.artifact.sourceMetadata;
  const unproven = reportFromManifest(stockReport, s.artifact, { ...repeated.artifact, sourceMetadata: metadata });
  assert.ok(unproven.rows.every(row => row.stock === null));

  assert.equal(artifact("inventory", { limit }, stocked([stock("a", 2)], 1, limit, 4)), null);
  const incomplete = prepare(failed);
  assert.ok(incomplete.artifact.coverage.reasons.includes("inventory_page_failed"));
  assert.ok(incomplete.artifact.coverage.reasons.includes("inventory_pages_incomplete"));

  const second = stocked([stock("mug", 0), stock("hat", 1)], 2, limit, 4);
  const changing = prepare(second);
  const out = report(stockReport, changing, s);
  assert.equal(rowById(out, "mug").status, "conflicting_inventory");
  assert.equal(rowById(out, "mug").stock, null);
  assert.equal(rowById(out, "pin").status, "inventory_unavailable");
  assert.equal(rowById(out, "pin").stock, null);
  assert.ok(out.coverage.reasons.includes("inventory_conflicting_products"));
});

test("marks an inventory traversal partial at the page cap and rejects over-limit sets", () => {
  const limit = 1;
  const requestedFilters = { limit };
  const pages = Array.from({ length: 50 }, (_, index) => ({
    requestedFilters: { limit, page: index + 1 },
    result: stocked([stock(`item-${index}`, 3)], index + 1, limit, 51),
  }));
  const prepare = pages => prepareAdminAnalysisArtifact({ ...identity, toolCallId: "inv" }, {
    sourceKind: "inventory", requestedFilters, pages,
  });
  const result = prepare(pages);
  assert.equal(result.artifact.coverage.state, "partial");
  assert.ok(result.artifact.coverage.reasons.includes("inventory_page_limit_reached"));
  assert.equal(result.artifact.sourceMetadata.pages.at(-1).hasNextPage, true);
  assert.throws(() => prepare([...pages, pages[0]]), { limit: "inventory_pages" });
  const overLimit = Array.from({ length: 10_001 }, () => stock("oversized-page", 1));
  assert.throws(() => artifact("inventory", {}, stocked(overLimit)), { limit: "inventory_rows" });
});

test("enforces UTF-8 byte budgets, whole-row previews, and the twenty displayed row limit", () => {
  for (const key of ["artifactBytes", "reportBytes", "reportRows", "inventoryPages", "inventoryRows"]) {
    assert.equal(analysisRuntimeLimits[key], ADMIN_ANALYSIS_LIMITS[key]);
  }
  const saleData = Array.from({ length: 25 }, (_, n) => sale(`product-${String(n).padStart(2, "0")}`, "🧢".repeat(100), 10));
  const s = artifact("sales", range, sold(saleData));
  assert.equal(s.preview.coverage.shownCount, 2);
  assert.equal(s.preview.omittedCount, 23);
  assert.ok(Buffer.byteLength(JSON.stringify(s.preview)) <= ADMIN_ANALYSIS_LIMITS.artifactPreviewBytes);
  assert.equal(s.artifact.rows.length, 25);

  const r = artifact("returns", range, returns([]));
  const calculated = report(rate, r, s);
  assert.equal(calculated.totalRowCount, 25);
  assert.ok(calculated.rows.length < 20);
  assert.ok(Buffer.byteLength(JSON.stringify(calculated)) <= ADMIN_ANALYSIS_LIMITS.reportBytes);
  const preview = previewAdminAnalysisReport(calculated);
  assert.ok(Buffer.byteLength(JSON.stringify(preview)) <= ADMIN_ANALYSIS_LIMITS.reportPreviewBytes);
  assert.deepEqual(preview.rows, calculated.rows.slice(0, preview.shownRowCount));
  assert.ok(preview.shownRowCount <= 3);
  assert.equal(preview.availableRowCount, calculated.rows.length);
  assert.throws(() => previewAdminAnalysisReport(calculated, 32), AdminAnalysisLimitError);

  const compact = artifact("sales", range, sold(saleData.map(row => sale(row.productId, "🧢", 10))));
  assert.equal(report(rate, r, compact).rows.length, 20);
  const oversized = sold([sale("mug", "🧢".repeat(262144), 20)]);
  assert.throws(() => artifact("sales", range, oversized), { limit: "artifact_bytes" });
  assert.throws(() => report({ ...stockReport, topN: 21 }, s, r), /Too big/);
});

test("binds helper results to the selected request, exact digests, and one server run", () => {
  const r = artifact("returns", range, returns([returned("r1", [["mug", 2]])]));
  const s = artifact("sales", range, sold(bestsellerSales), { fetchedAt: "2026-12-16T01:02:03+01:00" });
  const completed = report(rate, r, s);
  const manifest = {
    schemaVersion: 1, request: rate,
    artifacts: [r, s].map(({ artifact, digest }) => ({
      artifactId: artifact.artifactId, sourceKind: artifact.sourceKind, digest, path: `/inputs/${artifact.artifactId}.json`,
    })),
  };
  assert.deepEqual(parseAdminAnalysisReport(JSON.stringify(completed), manifest), completed);
  const files = new Map(manifest.artifacts.map(({ path }, index) => [path, Buffer.from([r, s][index].json)]));
  const remoteFixture = runAdminAnalysisManifest(manifest, path => files.get(path));
  assert.equal(remoteFixture.rows.find(row => row.productId === "mug").percent, 10);
  assert.deepEqual(remoteFixture.sources.map(source => source.fetchedAt), [r.artifact.fetchedAt, s.artifact.fetchedAt]);
  assert.deepEqual(parseAdminAnalysisReport(JSON.stringify(remoteFixture), manifest), completed);
  const { sources } = completed;
  const legacy = { ...completed, helperVersion: "return-rate@1", sources: sources.map(({ fetchedAt: _fetchedAt, ...source }) => source) };
  assert.deepEqual(parseAdminAnalysisReport(JSON.stringify(legacy), manifest), legacy);
  assert.throws(() => parseAdminAnalysisReport(JSON.stringify({
    ...completed, sources: [{ ...sources[0], fetchedAt: "yesterday" }, sources[1]],
  }), manifest));
  files.set(manifest.artifacts[1].path, Buffer.from(s.json + " "));
  assert.throws(() => runAdminAnalysisManifest(manifest, path => files.get(path)), /digest mismatch/);
  assert.deepEqual(completed.sources.map(source => source.digest), [r.digest, s.digest]);
  const altered = structuredClone(completed);
  altered.sources[1].digest = "f".repeat(64);
  assert.throws(() => parseAdminAnalysisReport(JSON.stringify(altered), manifest), /does not match/);
  assert.throws(() => parseAdminAnalysisReport(JSON.stringify({ ...completed, helperVersion: "return-rate@3" }), manifest));
  assert.throws(() => parseAdminAnalysisReport(" ".repeat(8193), manifest), /byte limit/);
  assert.throws(() => report(rate, r, artifact("sales", range, sold(bestsellerSales), { runId: "another-run" })), /same conversation and run/);
  assert.throws(() => report(rate, r, r), /required source kind/);
  assert.match(getAdminAnalysisHelperSource(), /runAdminAnalysisManifest/);
  assert.ok(!getAdminAnalysisHelperSource().includes('from "zod"'));
});
