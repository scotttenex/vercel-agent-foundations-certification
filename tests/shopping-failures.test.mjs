import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { WorkflowAgent } from "@ai-sdk/workflow";
import { Chat } from "@ai-sdk/react";
import { APICallError, DefaultChatTransport } from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { RetryableError } from "workflow";

// Exercise the real route, agent, tool and API helper, replacing only the
// provider and durable runtime. No network or credentials are needed.
process.env.NODE_ENV = "development";
process.env.WORKFLOW_TEST_FAIL_ONCE = "";
process.env.API_BASE_URL = "https://fixture.invalid/api";
process.env.BYPASS_SECRET = "fixture-private-marker";
const marker = process.env.BYPASS_SECRET;
const path = relative => new URL(relative, new URL("../", import.meta.url)).href;
const moduleSource = source => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
const fixture = globalThis.shipShopFixture = { Agent: WorkflowAgent, RetryableError, metadata: { stepId: "fixture", attempt: 1, maxAttempts: 3 }, runs: 0 };
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "workflow/api" && context.parentURL === path("app/api/chat/route.ts")) {
    return moduleSource("export const start=(...args)=>globalThis.shipShopFixture.start(...args)");
  }
  if (specifier === "workflow" && context.parentURL === path("lib/workflows/chat-flow.ts")) {
    return moduleSource("export const getWritable=()=>globalThis.shipShopFixture.writable");
  }
  if (specifier === "workflow" && context.parentURL === path("lib/tools.ts")) {
    return moduleSource("export const RetryableError=globalThis.shipShopFixture.RetryableError; export const getStepMetadata=()=>globalThis.shipShopFixture.metadata");
  }
  if (specifier === "@ai-sdk/workflow" && context.parentURL === path("lib/agent.ts")) {
    return moduleSource("export class WorkflowAgent extends globalThis.shipShopFixture.Agent { constructor(options) { super({...options,model:globalThis.shipShopFixture.model}); } }");
  }
  if (specifier.startsWith("@/lib/")) return { url: path(`${specifier.slice(2)}.ts`), shortCircuit: true };
  if (context.parentURL?.startsWith(path("lib/")) && specifier.startsWith(".") && !specifier.endsWith(".ts")) {
    return { url: new URL(`${specifier}.ts`, context.parentURL).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
} });
const { POST } = await import(path("app/api/chat/route.ts"));
const { shoppingTools } = await import(path("lib/tools.ts"));
const { getProducts, getProductsPage } = await import(path("lib/api.ts"));
const { catalogLookupText } = await import(path("lib/shopping-presentation.ts"));
globalThis.fetch = async () => { throw new Error("Unexpected network access"); };
fixture.start = async (flow, args) => {
  fixture.runs++;
  const stream = new TransformStream();
  fixture.writable = stream.writable;
  fixture.result = flow(...args);
  // The test inspects this promise independently of the response consumer.
  fixture.result.catch(() => {});
  return { runId: `fixture-${fixture.runs}`, readable: stream.readable, returnValue: fixture.result };
};
const start = { type: "stream-start", warnings: [] };
const finish = (reason = "stop") => ({ type: "finish", finishReason: { unified: reason, raw: reason }, usage: { inputTokens: { total: 1, noCache: 1 }, outputTokens: { total: 1, text: 1 } } });
const answer = async () => ({ stream: convertArrayToReadableStream([start, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "A useful answer" }, { type: "text-end", id: "t" }, finish()]) });
const search = [start, { type: "tool-input-start", id: "call1", toolName: "searchProducts" }, { type: "tool-input-delta", id: "call1", delta: "{}" }, { type: "tool-input-end", id: "call1" }, { type: "tool-call", toolCallId: "call1", toolName: "searchProducts", input: "{}" }, finish("tool-calls")];
const providerFailure = statusCode => async () => { throw new APICallError({ url: "https://fixture.invalid", message: marker, statusCode, responseHeaders: { "retry-after-ms": "0" }, requestBodyValues: {} }); };

function createChat(doStream = answer, origin = "http://localhost:3000") {
  fixture.model = new MockLanguageModelV4({ doStream });
  const chunks = [];
  return {
    chunks,
    chat: new Chat({ transport: new DefaultChatTransport({ api: `${origin}/api/chat`, fetch: async (url, init) => {
      const response = await POST(new NextRequest(url, { ...init, headers: { "content-type": "application/json", origin } }));
      assert.equal(response.status, 200);
      return new Response(response.body.pipeThrough(new TransformStream({ transform(chunk, controller) { chunks.push(new TextDecoder().decode(chunk)); controller.enqueue(chunk); } })), { headers: response.headers });
    } }) }),
  };
}

for (const statusCode of [401, 503]) {
  test(`HTTP ${statusCode} model failure reaches the shopper`, async () => {
    const { chat, chunks } = createChat(providerFailure(statusCode));
    const before = fixture.runs;
    await chat.sendMessage({ text: "Find mugs" });
    assert.equal(fixture.runs - before, 1);
    assert.equal(fixture.model.doStreamCalls.length, statusCode === 503 ? 3 : 1);
    await assert.rejects(fixture.result);
    assert.equal(chat.status, "error");
    assert.ok(chat.error);
    assert.equal((chunks.join("").match(/"type":"error"/g) ?? []).length, 1);
    assert.ok(!chunks.join("").includes(marker));
  });
}

test("explicit model stream errors fail the workflow and appear once", async () => {
  const { chat, chunks } = createChat(async () => ({ stream: convertArrayToReadableStream([start, { type: "error", error: new Error(marker) }]) }));
  await chat.sendMessage({ text: "Find mugs" });
  await assert.rejects(fixture.result);
  assert.equal(chat.status, "error");
  assert.equal((chunks.join("").match(/"type":"error"/g) ?? []).length, 1);
  assert.ok(!chunks.join("").includes(marker));
});

test("failure after a catalog lookup preserves its result and reports failure", async () => {
  globalThis.fetch = async () => Response.json({ success: true, data: [], meta: { pagination: { page: 1, limit: 10, total: 0, totalPages: 0, hasNextPage: false, hasPreviousPage: false } } });
  let first = true;
  const { chat } = createChat(async () => {
    if (!first) return providerFailure(503)();
    first = false;
    return { stream: convertArrayToReadableStream(search) };
  });
  await chat.sendMessage({ text: "Find mugs" });
  assert.equal(chat.status, "error");
  assert.ok(chat.messages.at(-1).parts.some(part => part.type === "tool-searchProducts" && part.state === "output-available"));
  await assert.rejects(fixture.result);
});

test("both loopback names pass the actual normalized NextRequest route", async () => {
  for (const origin of ["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"]) {
    const { chat } = createChat(answer, origin);
    await chat.sendMessage({ text: "Hello" });
    assert.equal(chat.error, undefined);
    assert.ok(chat.messages.at(-1).parts.some(part => part.type === "text" && part.text === "A useful answer"));
  }
  const before = fixture.runs;
  for (const origin of ["https://example.com", "http://localhost:3001", "https://localhost:3000", "null", "bad origin"]) {
    const response = await POST(new NextRequest("http://localhost:3000/api/chat", { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" }));
    assert.equal(response.status, 403);
  }
  assert.equal(fixture.runs, before);
});

test("a dropped successful response retries and can recover", async () => {
  let reads = 0;
  globalThis.fetch = async () => ++reads === 1
    ? new Response(new ReadableStream({ start(controller) { controller.error(new TypeError(marker)); } }))
    : Response.json({ success: true, data: [], meta: { pagination: { page: 1, limit: 10, total: 0, totalPages: 0, hasNextPage: false, hasPreviousPage: false } } });
  fixture.metadata.attempt = 1;
  await assert.rejects(() => shoppingTools.searchProducts.execute({ limit: 10 }), RetryableError);
  fixture.metadata.attempt = 2;
  const result = await shoppingTools.searchProducts.execute({ limit: 10 });
  assert.equal(result.error, undefined);
  assert.equal(reads, 2);
});

test("agent catalog reads bypass the fetch cache; storefront caching stays intact", async () => {
  const requests = [];
  globalThis.fetch = async (_url, init) => {
    requests.push(init);
    return Response.json({ success: true, data: [], meta: { pagination: { page: 1, limit: 10, total: 0, totalPages: 0, hasNextPage: false, hasPreviousPage: false } } });
  };
  await shoppingTools.searchProducts.execute({ limit: 10 });
  await getProducts({ limit: 10 });
  assert.equal(requests[0].cache, "no-store");
  assert.equal(requests[0].next, undefined);
  assert.deepEqual(requests[1].next, { revalidate: 300, tags: ["products"] });
});

test("aborted and timed-out response bodies remain retryable", async () => {
  fixture.metadata.attempt = 1;
  for (const name of ["AbortError", "TimeoutError"]) {
    globalThis.fetch = async () => new Response(new ReadableStream({ start(controller) { controller.error(new DOMException(marker, name)); } }));
    await assert.rejects(() => shoppingTools.searchProducts.execute({ limit: 10 }), RetryableError);
  }
});

test("exhausted transport errors, malformed JSON and permanent HTTP failures stay honest", async () => {
  for (const [attempt, response] of [
    [3, () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError(marker)); } }))],
    [1, () => new Response("not JSON")],
    [1, () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError(marker)); } }), { status: 403 })],
  ]) {
    let reads = 0;
    globalThis.fetch = async () => { reads++; return response(); };
    fixture.metadata.attempt = attempt;
    const result = await shoppingTools.searchProducts.execute({ limit: 10 });
    assert.ok(result.error);
    assert.equal(reads, 1);
    assert.ok(!JSON.stringify(result).includes(marker));
  }
  fixture.metadata.attempt = 1;
});

test("an interrupted lookup stays interrupted after a successful follow-up", async () => {
  const { chat } = createChat(async () => ({ stream: convertArrayToReadableStream([
    start,
    { type: "tool-input-start", id: "unfinished", toolName: "searchProducts" },
    { type: "tool-input-delta", id: "unfinished", delta: '{"search":' },
    { type: "error", error: new Error(marker) },
  ]) }));
  await chat.sendMessage({ text: "Find mugs" });
  assert.equal(chat.status, "error");
  const incomplete = chat.messages.at(-1).parts.find(part => part.type === "tool-searchProducts");
  assert.equal(incomplete.state, "input-streaming");
  assert.equal(catalogLookupText(incomplete, true), "Looking up products…");
  assert.equal(catalogLookupText(incomplete, false), "Lookup interrupted. Please try again.");
  fixture.model = new MockLanguageModelV4({ doStream: answer });
  await chat.sendMessage({ text: "Please try again" });
  assert.equal(chat.status, "ready");
  const old = chat.messages.flatMap(message => message.parts).find(part => part.toolCallId === "unfinished");
  assert.equal(catalogLookupText(old, false), "Lookup interrupted. Please try again.");
  assert.equal(catalogLookupText({ type: "tool-searchProducts", state: "input-available" }, false), "Lookup interrupted. Please try again.");
  assert.equal(catalogLookupText({ type: "tool-searchProducts", state: "output-available", output: { products: [{}] } }, false), "Found 1 products in this selection.");
});

const pageMeta = (page = 1) => ({ pagination: { page, limit: 2, total: 4, totalPages: 2, hasNextPage: page < 2, hasPreviousPage: page > 1 } });
const catalogProduct = id => ({ id, name: `Product ${id}`, price: 1250, currency: "USD", images: [], description: "A store product.", category: "fresh-category" });

test("invalid details arguments produce a dynamic failure and still allow a follow-up", async () => {
  let first = true;
  const { chat } = createChat(async () => {
    if (!first) return { stream: convertArrayToReadableStream([start, finish()]) };
    first = false;
    return { stream: convertArrayToReadableStream([
      start, { type: "tool-call", toolCallId: "bad-details", toolName: "getProductDetails", input: "{}" }, finish("tool-calls"),
    ]) };
  });
  globalThis.fetch = async () => { throw new Error("Invalid arguments must not reach the store"); };
  await chat.sendMessage({ text: "Show product details" });
  assert.equal(chat.status, "ready");
  assert.equal(chat.error, undefined);
  const failed = chat.messages.at(-1).parts.find(part => part.toolCallId === "bad-details");
  assert.equal(failed.type, "dynamic-tool");
  assert.equal(failed.toolName, "getProductDetails");
  assert.equal(failed.state, "output-error");
  fixture.model = new MockLanguageModelV4({ doStream: answer });
  await chat.sendMessage({ text: "Please try again" });
  assert.equal(chat.status, "ready");
  assert.equal(chat.error, undefined);
});

test("live category slugs are discovered and filtered pages keep actual metadata", async () => {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: new URL(url), init });
    if (new URL(url).pathname.endsWith("/categories")) return Response.json({ success: true, data: [{ slug: "fresh-category", name: "New category", productCount: 4 }] });
    return Response.json({ success: true, data: [catalogProduct("p3"), catalogProduct("p4")], meta: pageMeta(2) });
  };
  const categories = await shoppingTools.getAllCategories.execute({});
  assert.equal(categories.categories[0].slug, "fresh-category");
  const result = await shoppingTools.searchProducts.execute({ category: "fresh-category", search: "Product", page: 2, limit: 2 });
  assert.deepEqual(result.pagination, pageMeta(2).pagination);
  assert.deepEqual(result.products.map(p => p.id), ["p3", "p4"]);
  const query = requests.at(-1).url.searchParams;
  for (const [key, value] of Object.entries({ category: "fresh-category", search: "Product", page: "2", limit: "2" })) assert.equal(query.get(key), value);
  assert.ok(requests.every(request => request.init.cache === "no-store"));
});

test("an unknown category makes no product lookup and returns useful guidance", async () => {
  let reads = 0;
  globalThis.fetch = async url => {
    reads++;
    assert.ok(new URL(url).pathname.endsWith("/categories"));
    return Response.json({ success: true, data: [{ slug: "real", name: "Real", productCount: 1 }] });
  };
  const result = await shoppingTools.searchProducts.execute({ category: "invented", page: 1, limit: 2 });
  assert.equal(reads, 1);
  assert.ok(result.error);
  assert.deepEqual(result.products, []);
});

test("missing pagination is an unavailable lookup, not an invented complete catalog", async () => {
  globalThis.fetch = async () => Response.json({ success: true, data: [catalogProduct("p1")] });
  const result = await shoppingTools.searchProducts.execute({ page: 1, limit: 2 });
  assert.ok(result.error);
  assert.equal(result.pagination, undefined);
});

test("the metadata reader retries a dropped body without changing the storefront array contract", async () => {
  fixture.metadata.attempt = 1;
  globalThis.fetch = async () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError(marker)); } }));
  await assert.rejects(() => shoppingTools.searchProducts.execute({ page: 2, limit: 2 }), RetryableError);
  globalThis.fetch = async () => Response.json({ success: true, data: [catalogProduct("p1")], meta: pageMeta() });
  assert.ok(Array.isArray(await getProducts()));
  assert.deepEqual((await getProductsPage()).pagination, pageMeta().pagination);
});

test("product details use a real ID, fresh stock and whitelist public fields", async () => {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: new URL(url), init });
    return Response.json({ success: true, data: new URL(url).pathname.endsWith("/stock")
      ? { productId: "p2", stock: 3, inStock: true, lowStock: true }
      : { ...catalogProduct("p2"), internalCredential: marker } });
  };
  const result = await shoppingTools.getProductDetails.execute({ productId: "p2" });
  assert.equal(result.product.id, "p2");
  assert.equal(result.product.description, "A store product.");
  assert.equal(result.stock.stock, 3);
  assert.match(result.notice, /does not provide.*option/);
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.deepEqual(requests.map(r => r.url.pathname), ["/api/products/p2", "/api/products/p2/stock"]);
  assert.ok(requests.every(r => r.init.cache === "no-store"));
});

test("missing products do not trigger a stock lookup", async () => {
  let reads = 0;
  globalThis.fetch = async () => { reads++; return new Response("missing", { status: 404 }); };
  const result = await shoppingTools.getProductDetails.execute({ productId: "missing" });
  assert.equal(reads, 1);
  assert.equal(result.product, null);
  assert.match(result.error, /could not be found/);
});

test("stock failures retry, then retain product details with unknown availability", async () => {
  globalThis.fetch = async url => new URL(url).pathname.endsWith("/stock")
    ? new Response("private upstream error", { status: 503 })
    : Response.json({ success: true, data: catalogProduct("p2") });
  fixture.metadata.attempt = 1;
  await assert.rejects(() => shoppingTools.getProductDetails.execute({ productId: "p2" }), RetryableError);
  fixture.metadata.attempt = fixture.metadata.maxAttempts;
  const result = await shoppingTools.getProductDetails.execute({ productId: "p2" });
  assert.equal(result.product.id, "p2");
  assert.equal(result.stock, null);
  assert.match(result.stockError, /unknown/);
  fixture.metadata.attempt = 1;
});

test("mismatched stock records cannot become availability for another product", async () => {
  globalThis.fetch = async url => Response.json({ success: true, data: new URL(url).pathname.endsWith("/stock")
    ? { productId: "someone-else", stock: 10, inStock: true, lowStock: false } : catalogProduct("p2") });
  const result = await shoppingTools.getProductDetails.execute({ productId: "p2" });
  assert.equal(result.stock, null);
  assert.ok(result.stockError);
});

test("category outages retry and then return a sanitized unavailable result", async () => {
  globalThis.fetch = async () => Response.json({ success: false, error: { message: marker } }, { status: 503 });
  fixture.metadata.attempt = 1;
  await assert.rejects(() => shoppingTools.getAllCategories.execute({}), RetryableError);
  fixture.metadata.attempt = fixture.metadata.maxAttempts;
  const result = await shoppingTools.getAllCategories.execute({});
  assert.deepEqual(result.categories, []);
  assert.ok(result.error);
  assert.ok(!JSON.stringify(result).includes(marker));
  fixture.metadata.attempt = 1;
});


test("mismatched product records fail before any stock lookup", async () => {
  let reads = 0;
  globalThis.fetch = async () => { reads++; return Response.json({ success: true, data: catalogProduct("p1") }); };
  const result = await shoppingTools.getProductDetails.execute({ productId: "p2" });
  assert.equal(reads, 1);
  assert.equal(result.product, null);
  assert.equal(result.stock, null);
  assert.ok(result.error);
});
