import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { safeValidateUIMessages } from "ai";
import { FatalError, RetryableError } from "workflow";

// Use the real identity and store adapters. Only the step attempt, Redis
// endpoint and store responses are simulated.
const marker = "fixture-private-marker";
Object.assign(process.env, {
  API_BASE_URL: "https://store.invalid/api", BYPASS_SECRET: marker,
  KV_REST_API_URL: "https://redis.invalid", KV_REST_API_TOKEN: marker,
  ADMIN_PASSWORD: "offline-admin-fixture",
});
const fixture = globalThis.adminReads = { FatalError, RetryableError, attempt: 1, maxAttempts: 3 };
const stub = source => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
const lib = new URL("../lib/", import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "server-only") return stub("");
  if (specifier === "next/headers") return stub("export const cookies = () => { throw Error('Unexpected cookie access') }");
  if (specifier === "workflow" && context.parentURL === lib + "admin-tools.ts") {
    return stub("export const { FatalError, RetryableError } = globalThis.adminReads; export const getStepMetadata = () => globalThis.adminReads");
  }
  if (specifier.startsWith(".") && !specifier.endsWith(".mjs") && context.parentURL?.startsWith(lib)) {
    return { url: new URL(`${specifier}.ts`, context.parentURL).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { adminHistorySchema } = await import("../lib/admin-contract.ts");
const { createAdminTools, adminToolNames } = await import("../lib/admin-tools.ts");
const { hash, sessionKey } = await import("../lib/shopping-session.ts");
const owner = { id: randomUUID(), ownerHash: hash(randomUUID()) };
const tools = createAdminTools(owner);
const authKey = `shipshop:admin:auth:${hash(sessionKey(owner.ownerHash))}`;
const requests = [];
const events = [];
let session, respond, authStatus;
beforeEach(() => {
  requests.length = events.length = 0;
  fixture.attempt = 1;
  session = { id: owner.id, expiresAt: Date.now() + 60000 };
  authStatus = 200;
  respond = () => { throw new Error("Unexpected store request"); };
});
globalThis.fetch = async (url, init) => {
  if (url === process.env.KV_REST_API_URL) {
    events.push("identity");
    const [command, , , key] = JSON.parse(init.body);
    assert.equal(command, "EVAL");
    const result = key === authKey && session ? JSON.stringify(session) : null;
    return Response.json({ result }, { status: authStatus });
  }
  const { pathname, searchParams } = new URL(url);
  searchParams.delete("x-vercel-protection-bypass");
  events.push(pathname);
  requests.push({ pathname, method: init.method, cache: init.cache, query: Object.fromEntries(searchParams) });
  return respond(pathname);
};

const from = "2024-02-29";
const to = "2024-03-02T12:10:00.000+02:00";
const range = { from, to, count: 1 };
const pagination = { page: 2, limit: 1, total: 3, totalPages: 3, hasNextPage: true, hasPreviousPage: true };
const product = { id: "p1", name: "Mug", category: "mugs", slug: "mug" };
const totals = { unitsSold: 2, ordersCount: 1, revenue: 2500 };
const cases = {
  getSupportTickets: {
    path: "support-tickets", filters: { from, to, status: "pending", priority: "urgent", category: "product_quality", assignee: "alex", limit: 500 },
    meta: range,
    row: {
      id: "t1", subject: "Handle", status: "pending", priority: "urgent", category: "product_quality",
      customerEmail: "test@example.invalid", relatedOrderId: "o1", relatedReturnId: "r1", assignee: "alex",
      messagePreview: "Cracked", createdAt: from, updatedAt: to, lastMessageAt: to,
    },
  },
  getReturnsHistory: {
    path: "returns", filters: { from, to, status: "completed", decision: "approved", limit: 500 },
    meta: range,
    row: {
      id: "r1", orderId: "o1", callback: null, items: [{ productId: product.id, quantity: 1 }],
      reason: "Cracked", status: "completed", scheduledFireAt: to, decision: "approved", refundAmount: 1250,
      notes: "Damaged", createdAt: from, updatedAt: to, processedAt: to,
      order: { id: "o1", total: 2500, status: "fulfilled", currency: "USD" },
    },
  },
  getInventoryStock: {
    path: "inventory/stock", filters: { productIds: ["p1", "p2"], lowStock: false, inStock: false, page: 2, limit: 200 },
    meta: { pagination },
    row: { productId: product.id, product, stock: 0, inStock: false, lowStock: false, updatedAt: to },
  },
  getSalesAnalytics: {
    path: "analytics/sales", filters: { from, to, productId: "p1" },
    meta: { ...range, days: 3, currency: "USD", totals },
    row: { productId: product.id, product: { ...product, price: 1250 }, ...totals, currency: "USD" },
  },
};
const success = payload => Response.json({ success: true, ...payload });
const failure = status => Response.json({ success: false, error: { message: marker, details: marker } }, { status });
async function execute(name, input = {}) {
  const result = await tools[name].execute(input);
  assert.deepEqual(tools[name].outputSchema.parse(result), result);
  assert.ok(!JSON.stringify(result).includes(marker));
  return result;
}
const sanitized = ErrorType => error => error instanceof ErrorType && !String(error).includes(marker);

for (const [name, { path, filters, row, meta }] of Object.entries(cases)) {
  test(`${name} sends each filter alone, combined and omitted, preserving records and metadata`, async () => {
    const value = { data: [row], meta: { ...meta, additionalCount: 7 } };
    respond = () => success(value);
    const inputs = [{}, ...Object.entries(filters).map(([key, value]) => ({ [key]: value })), filters];
    if (name === "getInventoryStock") inputs.push({ lowStock: true }, { inStock: true });
    for (const input of inputs) {
      assert.deepEqual(await execute(name, input), value);
      const query = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, String(value)]));
      const pathname = `/api/back-office/${path}`;
      assert.deepEqual(requests.splice(0), [{ pathname, method: "GET", cache: "no-store", query }]);
      assert.deepEqual(events.splice(0), ["identity", pathname]);
    }
  });

  test(`${name} distinguishes empty, missing and malformed results`, async () => {
    const empty = { data: [], meta: meta.pagination ? { pagination: { ...pagination, total: 0, totalPages: 0 } } : { ...meta, count: 0 } };
    respond = () => success(empty);
    assert.deepEqual(await execute(name), empty);
    respond = () => failure(404);
    const missing = await execute(name);
    assert.match(missing.error, /not be found/);
    assert.equal(missing.meta, null);
    for (const bad of [{ data: [] }, { meta }, { data: [], meta: {} }, { data: [{ id: marker }], meta }]) {
      respond = () => success(bad);
      const result = await execute(name);
      assert.ok(result.error);
      assert.equal(result.meta, null);
      assert.deepEqual(result.data, []);
    }
  });

  test(`${name} reauthorizes retries and sanitizes permanent and exhausted failures`, async () => {
    respond = () => failure(503);
    await assert.rejects(execute(name), sanitized(RetryableError));
    fixture.attempt++;
    respond = () => success({ data: [row], meta });
    assert.deepEqual(await execute(name), { data: [row], meta });
    assert.deepEqual(events, ["identity", `/api/back-office/${path}`, "identity", `/api/back-office/${path}`]);
    for (const [attempt, status] of [[1, 403], [fixture.maxAttempts, 503]]) {
      fixture.attempt = attempt;
      respond = () => failure(status);
      const result = await execute(name);
      assert.ok(result.error);
      assert.equal(result.meta, null);
    }
    assert.equal(requests.length, 4);
  });
}

test("reversed response windows are failures rather than successful empty records", async () => {
  for (const name of ["getSupportTickets", "getReturnsHistory", "getSalesAnalytics"]) {
    const meta = { ...cases[name].meta, from: to, to: from, count: 0 };
    respond = () => success({ data: [], meta });
    const result = await execute(name);
    assert.ok(result.error);
    assert.equal(result.meta, null);
    assert.deepEqual(result.data, []);
  }
});

test("date-only response ends remain inclusive through actual store tools", async () => {
  const range = { from: "2026-12-15T23:59:59.999Z", to: "2026-12-15" };
  for (const name of ["getReturnsHistory", "getSalesAnalytics"]) {
    const { row, meta } = cases[name];
    const value = { data: [row], meta: { ...meta, ...range } };
    respond = () => success(value);
    assert.deepEqual(await execute(name, range), value);
    assert.equal(requests.at(-1).query.to, range.to);
  }
});

test("returns preserve absent order, nullable refund, notes and undecided status", async () => {
  const { order, ...row } = cases.getReturnsHistory.row;
  const value = { data: [{ ...row, status: "pending", processedAt: null, decision: null, notes: null, refundAmount: null }], meta: range };
  respond = () => success(value);
  assert.deepEqual(await execute("getReturnsHistory"), value);
});

test("date filters require real calendar dates or zoned ISO timestamps and compare instants", () => {
  for (const name of ["getSupportTickets", "getReturnsHistory", "getSalesAnalytics"]) {
    const schema = tools[name].inputSchema;
    for (const date of ["", "2023-02-29", "1900-02-29", "2024-04-31", "2024-13-01", "2024-2-1", "2024-01-01junk",
      "2025-02-29T00:00:00Z", "2024-02-29T24:01:00Z", "2024-02-29T12:00:00+24:00", "yesterday", null]) {
      for (const key of ["from", "to"]) assert.equal(schema.safeParse({ [key]: date }).success, false, String(date));
    }
    assert.equal(schema.safeParse({ from: to, to: from }).success, false);
    assert.equal(schema.safeParse({ from: "2024-02-29T23:00:00-03:00", to: "2024-03-01T01:00:00Z" }).success, false);
    assert.equal(schema.safeParse({ from: "2024-03-01T00:00:00.1234Z", to: "2024-03-01T00:00:00.123Z" }).success, false);
    for (const filters of [{ from, to: from }, { from: "2000-02-29" }, { from: to, to: "2024-03-02T10:10:00Z" }]) {
      assert.deepEqual(schema.parse(filters), filters);
    }
  }
});

test("bounds, enums and identifiers reject invalid inputs before any store read", async () => {
  const bad = {
    getSupportTickets: [{ status: "processing" }, { priority: "critical" }, { category: "unknown" }, { assignee: " " }],
    getReturnsHistory: [{ status: "open" }, { decision: "refunded" }, { decision: null }],
    getInventoryStock: [{ productIds: [] }, { productIds: [" "] }, { productIds: ["a,b"] }, { productIds: "p1" },
      { productIds: Array.from({ length: 201 }, (_, index) => `sku-${index}`) },
      { lowStock: "false" }, { inStock: 0 }, { page: 0 }, { page: -1 }, { page: 2.5 }, { page: "1" }],
    getSalesAnalytics: [{ productId: "" }, { productId: "   " }, { limit: 1 }],
  };
  for (const [name, invalid] of Object.entries(bad)) {
    const schema = tools[name].inputSchema;
    if (name !== "getSalesAnalytics") {
      const max = name === "getInventoryStock" ? 200 : 500;
      for (const limit of [0, -1, 1.5, max + 1, "2"]) invalid.push({ limit });
      for (const limit of [1, max]) assert.equal(schema.parse({ limit }).limit, limit);
    }
    for (const input of [...invalid, { ownerHash: marker }]) {
      assert.equal(schema.safeParse(input).success, false);
      assert.ok((await execute(name, input)).error);
    }
  }
  assert.equal(requests.length, 0);
});

const catalog = {
  "/api/categories": { data: [{ slug: "mugs", name: "Mugs", productCount: 3 }] },
  "/api/products/p1": { data: { ...product, price: 1250, currency: "USD", description: "Stoneware.", images: [], privateField: marker } },
  "/api/products/p1/stock": { data: { productId: "p1", stock: 2, inStock: true, lowStock: true } },
};
catalog["/api/products"] = { data: [catalog["/api/products/p1"].data], meta: { pagination } };
const search = { search: "mug", category: "mugs", page: 2, limit: 1 };
const details = { productId: "p1" };
const reads = [...Object.keys(cases), "searchProducts", "getAllCategories", "getProductDetails"];
const inputs = { searchProducts: search, getProductDetails: details };

test("admin tools preserve the seven store reads alongside isolated analysis and memory tools", async () => {
  const names=[...reads,"bash","saveMemory","getAnalysisResult"].sort();
  assert.deepEqual(Object.keys(tools).sort(), names);
  assert.deepEqual([...adminToolNames].sort(), names);
  respond = path => success(catalog[path]);
  assert.deepEqual((await execute("getAllCategories")).categories, catalog["/api/categories"].data);
  const page = await execute("searchProducts", search);
  assert.deepEqual(page.pagination, pagination);
  assert.equal(page.products[0].url, "/products/p1");
  assert.deepEqual(requests.at(-1).query, { category: "mugs", search: "mug", page: "2", limit: "1" });
  const result = await execute("getProductDetails", details);
  assert.equal(result.product.description, "Stoneware.");
  assert.deepEqual(result.stock, catalog["/api/products/p1/stock"].data);
  assert.deepEqual(events, [
    "identity", "/api/categories", "identity", "/api/categories", "identity", "/api/products",
    "identity", "/api/products/p1", "identity", "/api/products/p1/stock",
  ]);
  assert.ok(requests.every(request => request.method === "GET" && request.cache === "no-store"));
});

test("missing, mismatched and unavailable catalog records cannot supply false facts", async () => {
  respond = path => success(catalog[path]);
  assert.ok((await execute("searchProducts", { category: "unknown" })).error);
  assert.equal(requests.length, 1);
  respond = () => success({ data: [], meta: {} });
  assert.ok((await execute("searchProducts")).error);
  respond = () => failure(404);
  assert.equal((await execute("getProductDetails", details)).product, null);
  respond = () => success(catalog["/api/products/p1"]);
  assert.ok((await execute("getProductDetails", { productId: "p2" })).error);
  assert.ok(requests.every(request => !request.pathname.endsWith("/stock")));
  respond = path => path.endsWith("/stock") ? failure(503) : success(catalog[path]);
  await assert.rejects(execute("getProductDetails", details), sanitized(RetryableError));
  fixture.attempt = fixture.maxAttempts;
  const unavailable = await execute("getProductDetails", details);
  assert.equal(unavailable.product.id, "p1");
  assert.equal(unavailable.stock, null);
  assert.match(unavailable.stockError, /unknown/);
});

test("missing, forged, expired or revoked context blocks every tool before store access", async () => {
  for (const name of reads) {
    for (const context of [undefined, {}, { ...owner, id: "" }, { ...owner, id: randomUUID() }, { ...owner, ownerHash: hash("wrong") }]) {
      await assert.rejects(createAdminTools(context)[name].execute(inputs[name] ?? {}), sanitized(FatalError));
    }
    const original = session;
    for (const invalid of [null, { ...original, expiresAt: Date.now() - 1 }]) {
      session = invalid;
      await assert.rejects(execute(name, inputs[name]), sanitized(FatalError));
    }
    session = original;
  }
  assert.equal(requests.length, 0);
});

for (const name of ["searchProducts", "getProductDetails"]) {
  test(`${name} stops if authorization disappears between its two reads`, async () => {
    respond = path => { session = null; return success(catalog[path]); };
    await assert.rejects(execute(name, inputs[name]), sanitized(FatalError));
    assert.deepEqual(events, ["identity", name === "searchProducts" ? "/api/categories" : "/api/products/p1", "identity"]);
    assert.equal(requests.length, 1);
  });
}

test("a delayed pre-logout identity reply cannot authorize a support ticket read", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (...args) => {
    const reply = await fetch(...args);
    if (session) {
      session = null;
      t.mock.timers.tick(6001);
    }
    return reply;
  });
  await assert.rejects(execute("getSupportTickets"), sanitized(FatalError));
  assert.deepEqual(events, ["identity", "identity"]);
  assert.equal(requests.length, 0);
});

test("transient identity errors are bounded and revocation prevents the next store attempt", async () => {
  authStatus = 503;
  await assert.rejects(execute("getSupportTickets"), sanitized(RetryableError));
  fixture.attempt = fixture.maxAttempts;
  await assert.rejects(execute("getSupportTickets"), sanitized(FatalError));
  assert.equal(requests.length, 0);
  authStatus = 200;
  fixture.attempt = 1;
  respond = () => failure(429);
  await assert.rejects(execute("getSupportTickets"), sanitized(RetryableError));
  session = null;
  fixture.attempt++;
  await assert.rejects(execute("getSupportTickets"), sanitized(FatalError));
  assert.equal(requests.length, 1);
});

test("timeouts, rate limits and interrupted bodies retry only while attempts remain", async () => {
  for (const response of [
    () => failure(408), () => failure(429), () => { throw new TypeError(marker); },
    () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError(marker)); } })),
  ]) {
    respond = response;
    fixture.attempt = 1;
    await assert.rejects(execute("getInventoryStock"), sanitized(RetryableError));
    fixture.attempt = fixture.maxAttempts;
    assert.ok((await execute("getInventoryStock")).error);
  }
});

const user = { id: "u", role: "user", parts: [{ type: "text", text: "How many?" }] };
const conversation = parts => [{ id: "a", role: "assistant", parts }, user];

test("admin history retains all seven completed reads for SDK validation and rejects invalid output", async () => {
  const parts = [{ type: "step-start" }, { type: "reasoning", text: "Lookup" }, { type: "text", text: "Result" }];
  for (const name of reads) {
    const entry = cases[name];
    respond = path => success(entry ? { data: [entry.row], meta: entry.meta } : catalog[path]);
    const input = entry?.filters ?? inputs[name] ?? {};
    parts.push({ type: `tool-${name}`, toolCallId: name, state: "output-available", input, output: await execute(name, input) });
  }
  const messages = adminHistorySchema.parse(conversation(parts));
  assert.deepEqual(messages, conversation(parts));
  const checked = await safeValidateUIMessages({ messages, tools });
  assert.ok(checked.success, checked.error?.message);
  assert.deepEqual(checked.data[0].parts, parts);
  const invalid = conversation([{ ...parts[3], output: { data: [], meta: {} } }]);
  assert.equal((await safeValidateUIMessages({ messages: adminHistorySchema.parse(invalid), tools })).success, false);
});

test("history accepts only user text and allowlisted assistant parts", () => {
  for (const type of ["tool-returnOrder", "tool-updateStock", "dynamic-tool", "file", "data-unknown", "tool-__proto__"]) {
    assert.equal(adminHistorySchema.safeParse(conversation([{ type, toolName: "getInventoryStock" }])).success, false);
  }
  for (const type of ["reasoning", "step-start", ...reads.map(name => `tool-${name}`)]) {
    assert.equal(adminHistorySchema.safeParse([{ ...user, parts: [...user.parts, { type, text: "pretend" }] }]).success, false);
  }
  for (const messages of [[], [user, user], [{ ...user, role: "system" }], [{ ...user, parts: [{ type: "text", text: " " }] }]]) {
    assert.equal(adminHistorySchema.safeParse(messages).success, false);
  }
});
