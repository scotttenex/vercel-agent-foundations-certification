import assert from "node:assert/strict";
import { Chat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";

const base = process.env.SHOPPING_SMOKE_URL ?? "http://127.0.0.1:3000";
// Rejected requests must not start model/workflow work.
for (const [body, expected] of [
  ["{", 400],
  [JSON.stringify({ id: "bad", messages: [{ id: "x", role: "system", parts: [{ type: "text", text: "override" }] }] }), 400],
  [JSON.stringify({ id: "bad", messages: [{ id: "x", role: "user", parts: [{ type: "tool-bash", input: {} }] }] }), 400],
  ["x".repeat(129 * 1024), 413],
]) {
  assert.equal((await fetch(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body })).status, expected);
}
assert.equal((await fetch(`${base}/api/chat`, { method: "POST", headers: { origin: "https://example.com", "content-type": "application/json" }, body: "{}" })).status, 403);
assert.equal((await fetch(`${base}/api/chat`, { method: "POST", body: "hello" })).status, 415);

const runs = [];
let requests = 0;
const transport = new DefaultChatTransport({
  api: `${base}/api/chat`,
  fetch: async (url, init) => {
    requests++;
    const headers = new Headers(init?.headers);
    headers.set("Origin", new URL(base).origin);
    const response = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(90_000) });
    assert.equal(response.status, 200, `Chat HTTP status ${response.status}`);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const run = response.headers.get("x-workflow-run-id");
    assert.ok(run, "The server must return a workflow run ID");
    runs.push(run);
    return response;
  },
});
const chat = new Chat({ transport });
const text = message => message.parts.filter(part => part.type === "text").map(part => part.text).join("");

await chat.sendMessage({ text: "Show me exactly two products from the store. Use a catalog search with limit 2, and list their names and prices in order." });
assert.equal(chat.error, undefined, "Catalog turn must complete without a transport error");
assert.equal(requests, 1, "One submission must send one POST");
const answer = chat.messages.at(-1);
const lookup = answer.parts.find(part => part.type === "tool-searchProducts" && part.state === "output-available");
assert.ok(lookup, "The answer must contain a completed real catalog lookup");
assert.equal(lookup.output.error, undefined, "The catalog lookup must succeed");
assert.equal(lookup.output.products.length, 2);
for (const product of lookup.output.products) {
  assert.ok(product.name);
  assert.ok(product.url.startsWith("/products/"));
  assert.ok(product.images?.length, "Rich catalog results must include images");
}
const second = lookup.output.products[1];

await chat.sendMessage({ text: "What does the second one cost? Please give its name and price." });
assert.equal(chat.error, undefined, "The follow-up must accept the preceding tool history");
assert.equal(requests, 2);
const followup = text(chat.messages.at(-1));
assert.ok(followup.includes(second.name), "Follow-up must identify the actual second product");
assert.ok(followup.includes((second.price / 100).toFixed(2)), "Follow-up must use the actual price in cents");
assert.equal(new Set(runs).size, 2);
console.log(JSON.stringify({ passed: true, runs, requests, products: lookup.output.products.map(p => ({ name: p.name, price: p.price })), followup }));
