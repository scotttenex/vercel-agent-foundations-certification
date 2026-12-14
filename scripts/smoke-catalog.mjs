import assert from "node:assert/strict";
import { Chat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";

const base = process.env.SHOPPING_SMOKE_URL ?? "http://127.0.0.1:3000";
const runs = [];
const chat = new Chat({ transport: new DefaultChatTransport({
  api: `${base}/api/chat`,
  fetch: async (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("Origin", new URL(base).origin);
    const response = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(90_000) });
    assert.equal(response.status, 200);
    runs.push(response.headers.get("x-workflow-run-id"));
    return response;
  },
}) });
async function ask(text, tool) {
  await chat.sendMessage({ text });
  assert.equal(chat.error, undefined, `Turn must complete: ${text}`);
  const part = chat.messages.at(-1).parts.find(part => part.type === `tool-${tool}` && part.state === "output-available");
  assert.ok(part, `Expected a completed ${tool} call`);
  assert.equal(part.output.error, undefined);
  return part;
}
const categories = (await ask("What categories are currently available in this store? Look up the current list.", "getAllCategories")).output.categories;
const category = categories.find(category => category.productCount >= 4);
assert.ok(category, "The live demo needs a category with at least four products");
const first = await ask(`Show exactly two products from the ${category.name} category. Start at page 1 and use the category filter.`, "searchProducts");
assert.equal(first.input.category, category.slug);
assert.equal(first.output.pagination.page, 1);
assert.equal(first.output.pagination.hasNextPage, true);
assert.equal(first.output.products.length, 2);
const second = await ask("Show me the next page with the same category and two products per page.", "searchProducts");
assert.equal(second.input.category, category.slug);
assert.equal(second.output.pagination.page, 2);
assert.equal(second.output.products.length, 2);
assert.ok(second.output.products.every(product => !first.output.products.some(previous => previous.id === product.id)));
const selected = second.output.products[1];
const details = await ask("Tell me more about the second product from that latest page. Look up its full description and current availability.", "getProductDetails");
assert.equal(details.input.productId, selected.id);
assert.equal(details.output.product.id, selected.id);
assert.equal(details.output.product.price, selected.price);
assert.ok(details.output.product.description);
assert.ok(details.output.product.images.length);
assert.ok(details.output.stock, "Live demo must check actual stock");
assert.equal(details.output.stock.productId, selected.id);
assert.match(details.output.notice, /does not provide.*option/);
assert.equal(runs.length, 4);
assert.equal(new Set(runs).size, 4);
console.log(JSON.stringify({ passed: true, runs, category: category.slug, firstPage: first.output.products.map(p => p.id), secondPage: second.output.products.map(p => p.id), detailProduct: selected.id, stock: details.output.stock }));
