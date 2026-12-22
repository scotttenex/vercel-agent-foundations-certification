import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Chat } from "@ai-sdk/react";
import swc from "next/dist/build/swc/index.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Keep the real AI Elements, Chat subscription, schemas and results. Capture
// button props before SSR drops event handlers so we can exercise the clicks.
const root = new URL("../", import.meta.url);
const button = JSON.stringify(new URL("components/ui/button.tsx", root));
const react = JSON.stringify(import.meta.resolve("react"));
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@/components/ui/button") {
      const source = `
        import { createElement } from ${react};
        import { Button as RealButton } from ${button};
        export * from ${button};
        export const buttons = [];
        export function Button(props) { buttons.push(props); return createElement(RealButton, props); }
      `;
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    if (specifier === "next/link" || specifier === "next/image") return next(specifier + ".js", context);
    if (specifier.startsWith("@/")) {
      const extension = specifier.startsWith("@/components/") ? ".tsx" : ".ts";
      return { url: new URL(specifier.slice(2) + extension, root).href, shortCircuit: true };
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith(new URL("lib/", root).href)) {
      return { url: new URL(specifier + ".ts", context.parentURL).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith(root.href) || !url.endsWith(".tsx")) return next(url, context);
    const filename = fileURLToPath(url);
    const { code } = swc.transformSync(readFileSync(filename, "utf8"), {
      filename, jsc: { parser: { syntax: "typescript", tsx: true }, transform: { react: { runtime: "automatic" } } },
      module: { type: "es6" },
    });
    return { format: "module", source: code, shortCircuit: true };
  },
});

const { AdminAgentChat, AdminConversation } = await import("../components/admin-agent-chat.tsx");
const { AdminToolResult } = await import("../components/admin-tool-result.tsx");
const { buttons } = await import("@/components/ui/button");
const render = (component, props) => renderToStaticMarkup(createElement(component, props));
const tool = (type, output, input = {}) => ({ type: `tool-${type}`, state: "output-available", toolCallId: "call", input, output });
const result = (part, active = false) => render(AdminToolResult, { part, active });
function conversation(phase, messages = [], client = {}, options = {}) {
  buttons.length = 0;
  return render(AdminConversation, { chat: new Chat({ messages }), phase, client, ...options });
}

test("admin shell starts read-only and offers a new conversation", () => {
  const html = render(AdminAgentChat);
  assert.match(html, /Store data read-only/);
  assert.match(html, /New conversation/);
  assert.match(html, /Restoring your conversation/);
});

test("starter prompts send the visible questions and the composer is labelled", () => {
  const sent = [];
  const html = conversation("ready", [], { send: text => sent.push(text) });
  assert.match(html, /aria-label="Admin conversation"/);
  assert.match(html, /aria-label="Message the admin assistant"/);
  assert.match(html, /maxLength="4000"/i);
  assert.match(html, /aria-label="Send message"/);
  assert.match(html, /Shift\+Enter/);
  assert.doesNotMatch(html, /<textarea[^>]* disabled=/);
  for (const prompt of buttons.filter(item => item.variant === "outline")) {
    assert.equal(prompt.disabled, false);
    prompt.onClick();
  }
  assert.deepEqual(sent, ["Show me low-stock items", "What were yesterday's top sellers?", "Show me open urgent tickets"]);
  for (const text of sent) assert.ok(html.replaceAll("&#x27;", "'").includes(text));
});

test("busy and blocked conversations disable prompts and input, and reconnect calls retry", () => {
  const sent = [];
  let retries = 0;
  const client = { send: text => sent.push(text), retry: () => retries++ };
  for (const phase of ["sending", "reconnecting", "disconnected", "invalid", "full"]) {
    const html = conversation(phase, [], client);
    assert.match(html, /<textarea[^>]* disabled=/);
    assert.match(html, /aria-label="Send message" disabled=/);
    const prompts = buttons.filter(item => item.variant === "outline" && item.children !== "Reconnect");
    assert.equal(prompts.length, 3);
    for (const prompt of prompts) {
      assert.equal(prompt.disabled, true);
      prompt.onClick();
    }
    if (phase === "disconnected") {
      assert.match(html, /role="alert".*Connection lost/);
      buttons.find(item => item.children === "Reconnect").onClick();
    }
  }
  assert.equal(retries, 1);
  assert.deepEqual(sent, []);
});

const range = { from: "2026-12-01", to: "2026-12-14T22:30:00+02:00", count: 1 };
const product = { id: "p1", name: "Desk lamp", category: "lighting", slug: "desk-lamp" };
const pagination = { page: 2, totalPages: 4, limit: 2, total: 7, hasPreviousPage: true, hasNextPage: true };
const stock = { productId: product.id, product, stock: 3, lowStock: true, inStock: true, updatedAt: range.to };
const ticket = {
  id: "t1", subject: "Package missing", status: "open", priority: "urgent", category: "shipping",
  customerEmail: "private@example.invalid", relatedOrderId: null, relatedReturnId: null, assignee: "alex",
  messagePreview: "private message", createdAt: range.from, updatedAt: range.to, lastMessageAt: range.to,
};
const returned = {
  id: "r7", orderId: "12345", callback: "private callback", items: [{ productId: product.id, quantity: 1 }],
  reason: "Wrong color", status: "completed", scheduledFireAt: range.to, decision: "approved", refundAmount: 1200,
  notes: null, createdAt: range.from, updatedAt: range.to, processedAt: range.to,
  order: { id: "12345", total: 1775, status: "fulfilled" },
};
const sale = { productId: product.id, product: { ...product, price: 1299 }, unitsSold: 4, ordersCount: 3, revenue: 5196, currency: "EUR" };
const salesMeta = { ...range, days: 14, count: 5, currency: "EUR", totals: { unitsSold: 17, ordersCount: 8, revenue: 132456 } };

test("tickets show the returned window, filters, assignee and limited coverage without exposing customer text", () => {
  const html = result(tool("getSupportTickets", { data: [ticket], meta: range }, {
    from: "2026-11-30", status: "open", priority: "urgent", category: "shipping", assignee: "alex", limit: 1,
  }));
  assert.match(html, /Package missing/);
  assert.match(html, /open · urgent priority · Assigned to alex/);
  assert.match(html, /shipping/);
  assert.ok(html.includes(range.from) && html.includes(range.to));
  assert.match(html, /Reported count 1 · 1 shown · Limit 1/);
  assert.match(html, /More records may match/);
  assert.doesNotMatch(html, /private|2026-11-30|next page|previous page|\{"data"/i);
  const unassigned = result(tool("getSupportTickets", { data: [{ ...ticket, assignee: null }], meta: range }));
  assert.match(unassigned, /Unassigned/);
  assert.match(unassigned, /Limit 25/);
});

test("returns show order, decision, refund and coverage without guessing currency or missing fields", () => {
  const html = result(tool("getReturnsHistory", { data: [returned], meta: range }, { status: "completed", decision: "approved", limit: 1 }));
  assert.match(html, /Order 12345 · Return r7/);
  assert.match(html, /completed · Decision approved/);
  assert.match(html, /Items · p1 × 1/);
  assert.match(html, /Refund 1200 cents \(currency not provided\)/);
  assert.match(html, /fulfilled · Total 1775 cents/);
  assert.match(html, /More records may match/);
  assert.doesNotMatch(html, /private|\$|USD|issued|paid|next page/);
  for (const order of [undefined, null]) {
    const missing = { ...returned, status: "pending", decision: null, refundAmount: null, order };
    const partial = result(tool("getReturnsHistory", { data: [missing], meta: range }));
    assert.match(partial, /Decision not reported/);
    assert.match(partial, /Refund not reported/);
    assert.match(partial, /Order details unavailable/);
    assert.doesNotMatch(partial, /0 cents|\$|undefined|null/);
  }
  const priced = { ...returned, refundAmount: 0, order: { ...returned.order, currency: "GBP" } };
  const withCurrency = result(tool("getReturnsHistory", { data: [priced], meta: range }));
  assert.match(withCurrency, /Refund 0 cents/);
  assert.match(withCurrency, /Total £17\.75/);
});

test("inventory retains page boundaries, counts and false-valued filters even for zero units", () => {
  const row = { ...stock, stock: 0, lowStock: false, inStock: false };
  const html = result(tool("getInventoryStock", { data: [row], meta: { pagination } }, {
    productIds: ["p1", "p2"], lowStock: false, inStock: false, page: 2, limit: 2,
  }));
  assert.match(html, /p1, p2 · Low stock excluded · Out of stock only/);
  assert.match(html, /Desk lamp/);
  assert.match(html, /0 units · Out of stock/);
  assert.match(html, /Page 2 of 4 · 7 matching products · 2 per page/);
  assert.match(html, /Previous page available · Next page available/);
  const page = { ...pagination, page: 1, totalPages: 1, total: 1, hasPreviousPage: false, hasNextPage: false };
  const low = result(tool("getInventoryStock", { data: [stock], meta: { pagination: page } }, { lowStock: true }));
  assert.match(low, /3 units · Low stock/);
  assert.match(low, /No previous page · No next page/);
});

test("saved inventory results render legacy arrays with 201 IDs", () => {
  const productIds = Array.from({ length: 201 }, (_, index) => `sku-${index}`);
  const output = { data: [stock], meta: { pagination } };
  const html = result(tool("getInventoryStock", output, { productIds, lowStock: false, inStock: false }));
  assert.match(html, /sku-199, sku-200 · Low stock excluded · Out of stock only/);
  assert.match(html, /Desk lamp/);
  const malformed = result(tool("getInventoryStock", output, { productIds: [...productIds, "bad,id"] }));
  assert.match(malformed, /Inventory lookup failed/);
});

test("sales use the backend count, dates and totals separately from row revenue in cents", () => {
  const html = result(tool("getSalesAnalytics", { data: [sale], meta: salesMeta }, { productId: "p1" }));
  assert.match(html, /p1 · 14 days/);
  assert.ok(html.includes(range.from) && html.includes(range.to));
  assert.match(html, /Reported count 5 · 1 shown/);
  assert.match(html, /Totals · 17 units · 8 orders · €1,324\.56 EUR revenue/);
  assert.match(html, /Desk lamp.*4 units · 3 orders · €51\.96 EUR revenue/);
  assert.doesNotMatch(html, /132456|5196|USD|\$|Limit/);
});

test("empty results keep real metadata, while malformed results and service failures never appear empty", () => {
  for (const [name, meta] of [
    ["getSupportTickets", { ...range, count: 0 }],
    ["getReturnsHistory", { ...range, count: 0 }],
    ["getInventoryStock", { pagination: { ...pagination, page: 1, total: 0, totalPages: 0, hasNextPage: false, hasPreviousPage: false } }],
    ["getSalesAnalytics", { ...salesMeta, count: 0, totals: { unitsSold: 0, ordersCount: 0, revenue: 0 } }],
  ]) {
    const empty = result(tool(name, { data: [], meta }));
    assert.match(empty, /No records returned/);
    assert.match(empty, meta.pagination ? /0 matching products/ : /Reported count 0/);
    if (meta.totals) assert.match(empty, /€0\.00 EUR revenue/);
    const missing = result(tool(name, { data: [], meta: null, error: "The requested record could not be found. Check the ID and try again." }));
    assert.match(missing, /record not found/);
    assert.doesNotMatch(missing, /No records|lookup failed|Reported count/);
    for (const output of [{ data: [], meta: null, error: "private error" }, { data: [{ id: "private" }], meta }, { data: [] }]) {
      const failure = result(tool(name, output));
      assert.match(failure, /lookup failed/);
      assert.doesNotMatch(failure, /private|No records|Reported count|Totals|matching products/);
    }
    if (!meta.pagination) {
      const reversed = result(tool(name, { data: [], meta: { ...meta, from: meta.to, to: meta.from } }));
      assert.match(reversed, /lookup failed/);
      assert.doesNotMatch(reversed, /No records|Reported count|Totals/);
    }
  }
  const invalidFilter = result(tool("getSupportTickets", { data: [ticket], meta: range }, { status: "private" }));
  assert.match(invalidFilter, /lookup failed/);
  assert.doesNotMatch(invalidFilter, /private|Package missing/);
});

test("active, interrupted, denied and failed tool calls have safe, distinct statuses", () => {
  const part = { type: "tool-getInventoryStock", toolCallId: "call", state: "input-streaming" };
  assert.match(result(part, true), /role="status".*Looking up inventory/);
  assert.match(result({ ...part, state: "input-available" }), /lookup interrupted/);
  for (const state of ["output-denied", "output-error"]) {
    for (const type of ["tool-getInventoryStock", "dynamic-tool"]) {
      const html = result({ ...part, type, toolName: "getInventoryStock", state, errorText: "private response" }, true);
      assert.match(html, /Inventory lookup failed/);
      assert.doesNotMatch(html, /private|No records|Looking up/);
    }
  }
});

test("only validated catalog reads render, without leaking error details or exposing non-admin tools", () => {
  const item = { id: "p1", name: "Desk lamp", price: 1499, currency: "USD", url: "/products/p1" };
  const products = { products: [item], pagination, limit: 2, notice: "One page" };
  const details = { product: { ...item, description: "Warm light", category: "lighting" }, stock: null, notice: "private", stockError: "private" };
  const categories = { categories: [{ name: "Lighting", slug: "lighting", productCount: 4 }] };
  assert.match(result(tool("searchProducts", products)), /Desk lamp.*\$14\.99/);
  assert.match(result(tool("getAllCategories", categories)), /Lighting.*\(4\)/);
  const html = result(tool("getProductDetails", details));
  assert.match(html, /Warm light.*availability is unknown/);
  assert.doesNotMatch(html, /private/);
  for (const [name, output] of [["searchProducts", products], ["getAllCategories", categories], ["getProductDetails", details]]) {
    for (const bad of [{ ...output, error: "private error" }, {}]) {
      const failure = result(tool(name, bad));
      assert.match(failure, /lookup failed/);
      assert.doesNotMatch(failure, /private|Desk lamp|Lighting/);
    }
  }
  for (const name of ["returnOrder", "unrecognized"]) {
    assert.equal(result(tool(name, products)), "");
    assert.equal(result({ type: "dynamic-tool", toolName: name, state: "output-error", errorText: "private" }), "");
  }
});

test("source previews use projected rows and distinguish omitted rows from coverage", () => {
  const preview = {
    analysis: {
      artifactId: "analysis_" + "a".repeat(64), sourceKind: "sales", fetchedCount: 38, shownCount: 1, omittedCount: 37,
      coverage: { state: "partial", reasons: ["sales_filtered"] }, responseWindow: { from: range.from, to: range.to }, sourceCurrency: "EUR",
    },
    data: [{ productId: "p1", productName: "<Desk lamp>", unitsSold: 11, unexpectedInternalField: "private" }],
  };
  const html = result(tool("getSalesAnalytics", preview, { analysis: true }));
  assert.match(html, /Sales calculation input/);
  assert.match(html, /38 fetched · 1 shown · 37 omitted/);
  assert.match(html, /Coverage .*Partial/);
  assert.match(html, /Source currency EUR/);
  assert.match(html, /&lt;Desk lamp&gt;.*11 units sold/);
  assert.doesNotMatch(html, /private|analysis_a|lookup failed|Reported count/);
  assert.match(result(tool("getInventoryStock", preview)), /Inventory lookup failed/);
  const inventory = result(tool("getInventoryStock", {
    ...preview, analysis: { ...preview.analysis, sourceKind: "inventory", responseWindow: null },
    data: [{ productId: "p1", productName: "Desk lamp", stock: 3, updatedAt: range.to }],
  }, { analysis: true }));
  assert.match(inventory, /Record updated/);
  assert.doesNotMatch(inventory, /Current stock|Observed/);
  const missing = {
    ...preview,
    analysis: { sourceKind: "returns", fetchedCount: 0, shownCount: 0, omittedCount: 0,
      coverage: { state: "unknown", reasons: ["artifact_unavailable"] }, artifactUnavailable: "Narrow the selection." },
    data: [],
  };
  const unavailable = result(tool("getReturnsHistory", missing, { analysis: true }));
  assert.match(unavailable, /Narrow the selection/);
  assert.doesNotMatch(unavailable, /No records|0 fetched/);
});

test("the same chat renders user text, tool results and streamed Markdown in order, then permits follow-ups", () => {
  const messages = [
    { id: "user", role: "user", parts: [{ type: "text", text: "Any low stock?" }] },
    { id: "answer", role: "assistant", parts: [
      { type: "reasoning", text: "private reasoning" },
      tool("getInventoryStock", { data: [stock], meta: { pagination } }),
      { type: "text", text: "**Three** left." },
    ] },
  ];
  const chat = new Chat({ messages: structuredClone(messages) });
  chat.setStatus({ status: "streaming" });
  const html = conversation("sending", [], {}, { chat });
  assert.match(html, /role="log".*Any low stock\?.*Desk lamp.*data-streamdown="strong">Three.*Replying…/);
  assert.doesNotMatch(html, /private|What would you like to check/);
  assert.match(html, /<textarea[^>]* disabled=/);
  chat.setStatus({ status: "ready" });
  const recovered = conversation("failed", [], {}, { chat, interruptedAssistantIds: ["answer"] });
  assert.match(recovered, /This response was interrupted/);
  assert.doesNotMatch(recovered, /<textarea[^>]* disabled=|Replying…/);
  assert.equal(recovered.match(/Desk lamp/g)?.length, 1);
  assert.deepEqual(chat.messages, messages);
});

test("support calculation previews show ticket filters and coverage without a full ticket card", () => {
  const output = {
    analysis: {
      sourceKind: "support", fetchedCount: 25, shownCount: 1, omittedCount: 24,
      coverage: { state: "partial", reasons: ["support_limit_reached"] },
    },
    data: [{id:"ticket-1", status:"open", priority:"urgent", category:"shipping", assignee:null,
      createdAt:"2026-12-01T12:00:00Z", updatedAt:"2026-12-01T12:00:00Z", lastMessageAt:"2026-12-01T12:00:00Z"}],
    notice: "Source-backed calculation preview.",
  };
  const html = result(tool("getSupportTickets", output, {analysis:true}));
  assert.match(html, /Support tickets calculation input/);
  assert.match(html, /25 fetched · 1 shown · 24 omitted/);
  assert.match(html, /reached its ticket limit/);
  assert.match(html, /open · urgent · shipping · Unassigned/);
});
