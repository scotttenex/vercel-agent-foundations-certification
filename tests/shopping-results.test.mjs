import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import swc from "next/dist/build/swc/index.js";

// Use the installed Next compiler for TSX; replace only browser-only Next
// wrappers. The actual product cards, formatter and result component render.
const root = new URL("../", import.meta.url);
const react = JSON.stringify(import.meta.resolve("react"));
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/link" || specifier === "next/image") {
      const source = specifier === "next/link"
        ? `import {createElement} from ${react}; export default function Link({children,...props}) {return createElement("a",props,children)}`
        : `import {createElement} from ${react}; export default function Image({fill,priority,...props}) {return createElement("img",props)}`;
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    if (specifier.startsWith("@/")) return { url: new URL(specifier.slice(2) + (specifier.startsWith("@/components/") ? ".tsx" : ".ts"), root).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith(new URL("components/", root).href) && url.endsWith(".tsx")) {
      return { format: "module", source: swc.transformSync(readFileSync(fileURLToPath(url), "utf8"), {
        filename: fileURLToPath(url), jsc: { parser: { syntax: "typescript", tsx: true }, transform: { react: { runtime: "automatic" } } }, module: { type: "es6" },
      }).code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const { ShoppingToolResult } = await import("../components/shopping-tool-result.tsx");
const product = { id: "p1", name: "Useful Mug", price: 1250, currency: "USD", url: "/products/p1", images: ["https://fixture.public.blob.vercel-storage.com/mug.png"] };
const render = (type, output, state = "output-available", active = false) => renderToStaticMarkup(createElement(ShoppingToolResult, { part: { type, toolCallId: "test", state, output }, active }));

test("search results render real cards with images, prices, links and pagination", () => {
  const html = render("tool-searchProducts", { products: [product], limit: 2, pagination: { page: 1, total: 4, hasNextPage: true } });
  assert.match(html, /href="\/products\/p1"/);
  assert.match(html, /Useful Mug/);
  assert.match(html, /\$12\.50/);
  assert.match(html, /alt="Useful Mug"/);
  assert.match(html, /mug\.png/);
  assert.match(html, /Page 1/);
  assert.match(html, /4 matching products/);
  assert.match(html, /next page/);
});

test("legacy search output renders with a missing-image fallback", () => {
  const { images, ...legacy } = product;
  const html = render("tool-searchProducts", { products: [legacy], limit: 10 });
  assert.match(html, /Image unavailable/);
  assert.match(html, /\$12\.50/);
  assert.doesNotMatch(html, /Page undefined/);
});

test("details render description, stock, options limitation and product link", () => {
  const html = render("tool-getProductDetails", { product: { ...product, description: "Built for coffee", category: "mugs" }, stock: { stock: 2, inStock: true, lowStock: true }, notice: "The API does not provide option data." });
  for (const text of ["Built for coffee", "Only 2 left in stock", "option data", "View product"]) assert.ok(html.includes(text));
  assert.match(html, /href="\/products\/p1"/);
  assert.match(html, /Product images/);
  assert.match(html, /tabindex="0"/);
});

test("unknown stock stays unknown while out-of-stock remains distinct", () => {
  const output = { product: { ...product, images: [], description: "A mug", category: "mugs" }, stock: null, notice: "No option data", stockError: "Current stock is unknown." };
  const unknown = render("tool-getProductDetails", output);
  assert.match(unknown, /stock is unknown/);
  assert.match(unknown, /Image unavailable/);
  assert.doesNotMatch(unknown, /Out of stock/);
  const unavailable = render("tool-getProductDetails", { ...output, stockError: undefined, stock: { stock: 0, inStock: false, lowStock: true } });
  assert.match(unavailable, /Out of stock/);
});

test("tool states show progress, interruption, empty and missing records", () => {
  assert.match(render("tool-getAllCategories", undefined, "input-streaming", true), /Looking up categories/);
  assert.match(render("tool-getProductDetails", undefined, "input-available", false), /Lookup interrupted/);
  assert.match(render("tool-getAllCategories", { categories: [] }), /No categories/);
  assert.match(render("tool-getProductDetails", { product: null, stock: null, error: "Product not found" }), /Product not found/);
  assert.match(render("tool-searchProducts", { products: [], limit: 10 }), /No products matched/);
  assert.match(render("tool-getProductDetails", undefined, "output-error"), /couldn’t be loaded/);
});

test("category results use API labels and counts", () => {
  const html = render("tool-getAllCategories", { categories: [{ slug: "new", name: "New category", productCount: 3 }] });
  assert.match(html, /New category/);
  assert.match(html, /\(3\)/);
});


test("invalid category guidance remains distinct from a temporary catalog outage", () => {
  const invalid = render("tool-searchProducts", { products: [], limit: 10, error: "Choose a category from the store's current category list." });
  assert.match(invalid, /Choose a category/);
  assert.doesNotMatch(invalid, /try again later/i);
  const outage = render("tool-searchProducts", { products: [], limit: 10, error: "I couldn't load products right now. Please try again later." });
  assert.match(outage, /try again later/);
});
