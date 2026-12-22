import assert from "node:assert/strict";
import test from "node:test";
import { convertToModelMessages, safeValidateUIMessages } from "ai";
import {
  isTransientCatalogStatus,
  productDetailsInputSchema,
  searchProductsInputSchema,
  searchProductsOutputSchema,
  shoppingRequestSchema,
} from "../lib/shopping-contract.ts";

const user = { id: "u1", role: "user", parts: [{ type: "text", text: "Show me products" }] };
const request = messages => ({ id: "chat1", messages });

test("catalog search supports browsing and bounded, trimmed queries", () => {
  assert.deepEqual(searchProductsInputSchema.parse({}), { page: 1, limit: 10 });
  assert.deepEqual(searchProductsInputSchema.parse({ search: "  mug  ", limit: 2 }), { search: "mug", page: 1, limit: 2 });
  for (const limit of [0, 21, 1.5, "10"]) {
    assert.equal(searchProductsInputSchema.safeParse({ limit }).success, false);
  }
  assert.equal(searchProductsInputSchema.safeParse({ search: "x".repeat(201) }).success, false);
});

test("conversation accepts follow-ups but refuses system messages and restricted tools", () => {
  assert.equal(shoppingRequestSchema.safeParse(request([user])).success, true);
  for (const role of ["system", "tool", "developer"]) {
    assert.equal(shoppingRequestSchema.safeParse(request([{ ...user, role }, { ...user, id: "u2" }])).success, false);
  }
  for (const type of ["tool-bash", "tool-getSalesAnalytics", "dynamic-tool", "file"]) {
    assert.equal(shoppingRequestSchema.safeParse(request([
      { id: "a1", role: "assistant", parts: [{ type }] }, user,
    ])).success, false);
  }
  assert.equal(shoppingRequestSchema.safeParse(request([{ ...user, parts: [null] }])).success, false);
});

test("conversation must end with a nonempty user text and unique message IDs", () => {
  for (const messages of [[], [user, user], [{ ...user, role: "assistant" }], [{ ...user, parts: [{ type: "text", text: "  " }] }]]) {
    assert.equal(shoppingRequestSchema.safeParse(request(messages)).success, false);
  }
  assert.equal(shoppingRequestSchema.safeParse(request(Array.from({ length: 41 }, (_, i) => ({ ...user, id: String(i) })))).success, false);
});

test("catalog retry classification excludes permanent failures", () => {
  for (const status of [0, 408, 429, 500, 503]) assert.equal(isTransientCatalogStatus(status), true);
  for (const status of [200, 400, 401, 403, 404, 422]) assert.equal(isTransientCatalogStatus(status), false);
});

test("catalog output keeps integer cents and local product links", () => {
  const result = { products: [{ id: "p1", name: "Mug", price: 1250, currency: "USD", url: "/products/p1" }], limit: 10, notice: "Limited selection" };
  assert.equal(searchProductsOutputSchema.safeParse(result).success, true);
  assert.equal(searchProductsOutputSchema.safeParse({ ...result, products: [{ ...result.products[0], price: 12.5 }] }).success, false);
  assert.equal(searchProductsOutputSchema.safeParse({ ...result, products: [{ ...result.products[0], url: "https://example.com" }] }).success, false);
});

test("failed dynamic catalog calls do not poison later turns; unknown tools stay blocked", () => {
  const failed = { type: "dynamic-tool", toolName: "searchProducts", toolCallId: "call1", state: "output-error", input: { limit: 999 }, errorText: "Invalid arguments" };
  const parsed = shoppingRequestSchema.parse(request([
    { id: "a1", role: "assistant", parts: [failed] }, user,
  ]));
  assert.deepEqual(parsed.messages, [user]);
  assert.equal(shoppingRequestSchema.safeParse(request([
    { id: "a1", role: "assistant", parts: [{ ...failed, toolName: "bash" }] }, user,
  ])).success, false);
});

test("a follow-up after an interrupted tool call has valid model history", async () => {
  const messages = [
    { id: "a1", role: "assistant", parts: [{ type: "tool-searchProducts", toolCallId: "call1", state: "input-available", input: { limit: 10 } }] },
    user,
  ];
  const validated = await safeValidateUIMessages({ messages, tools: { searchProducts: { inputSchema: searchProductsInputSchema, outputSchema: searchProductsOutputSchema } } });
  assert.equal(validated.success, true);
  const modelMessages = await convertToModelMessages(validated.data, { ignoreIncompleteToolCalls: true });
  assert.equal(modelMessages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === "tool-call")), false);
});

test("catalog filters and detail IDs reject invalid bounds", () => {
  for (const page of [0, -1, 1.5, "2"]) assert.equal(searchProductsInputSchema.safeParse({ page }).success, false);
  for (const category of ["", " ", "a".repeat(101)]) assert.equal(searchProductsInputSchema.safeParse({ category }).success, false);
  assert.equal(productDetailsInputSchema.safeParse({ productId: " " }).success, false);
  assert.equal(productDetailsInputSchema.safeParse({ productId: "x".repeat(201) }).success, false);
});

test("all known shopping tools support failed-call cleanup; admin tools stay blocked", () => {
  for (const toolName of ["searchProducts", "getAllCategories", "getProductDetails", "returnOrder", "getReturnStatus"]) {
    const parsed = shoppingRequestSchema.parse(request([
      { id: "failed", role: "assistant", parts: [{ type: "dynamic-tool", toolName, state: "output-error" }] }, user,
    ]));
    assert.deepEqual(parsed.messages, [user]);
    assert.equal(shoppingRequestSchema.safeParse(request([
      { id: "result", role: "assistant", parts: [{ type: `tool-${toolName}` }] }, user,
    ])).success, true);
  }
  assert.equal(shoppingRequestSchema.safeParse(request([
    { id: "result", role: "assistant", parts: [{ type: "tool-getInventoryStock" }] }, user,
  ])).success, false);
});


test("history cleanup cannot hide an invalid final role or duplicate IDs", () => {
  const failed = { type: "dynamic-tool", toolName: "getProductDetails", state: "output-error" };
  assert.equal(shoppingRequestSchema.safeParse(request([user, { id: "a1", role: "assistant", parts: [failed] }])).success, false);
  assert.equal(shoppingRequestSchema.safeParse(request([
    { id: "u1", role: "assistant", parts: [failed] }, user,
  ])).success, false);
});


test("completed Slice 1 search history still validates and converts", async () => {
  const messages = [
    { id: "a1", role: "assistant", parts: [{ type: "tool-searchProducts", toolCallId: "old", state: "output-available", input: { limit: 2 }, output: {
      products: [{ id: "p1", name: "Legacy Mug", price: 1250, currency: "usd", url: "/products/p1" }], limit: 2, notice: "Limited first-page selection",
    } }] }, user,
  ];
  const validated = await safeValidateUIMessages({ messages, tools: { searchProducts: { inputSchema: searchProductsInputSchema, outputSchema: searchProductsOutputSchema } } });
  assert.equal(validated.success, true);
  const modelMessages = await convertToModelMessages(validated.data);
  assert.ok(JSON.stringify(modelMessages).includes("Legacy Mug"));
});
