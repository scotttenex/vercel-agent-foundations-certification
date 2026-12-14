import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Chat } from "@ai-sdk/react";
import swc from "next/dist/build/swc/index.js";

const root = new URL("../", import.meta.url);
const react = JSON.stringify(import.meta.resolve("react"));
const navigations = globalThis.shoppingNavigations = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    let source;
    if (specifier.startsWith("@/components/ai-elements/")) {
      const names = ["Conversation", "ConversationContent", "ConversationEmptyState", "ConversationScrollButton", "Message", "MessageContent", "MessageResponse", "PromptInput", "PromptInputBody", "PromptInputFooter", "PromptInputSubmit", "PromptInputTextarea", "PromptInputTools"];
      source = `import {createElement} from ${react}; function Wrapper({children}) {return createElement("div",null,children)}; ${names.map(name => `export const ${name}=Wrapper;`).join("")}`;
    } else if (specifier === "next/link") {
      source = `import {createElement} from ${react}; export default function Link({children,onNavigate,...props}) {if(onNavigate)globalThis.shoppingNavigations.push(onNavigate);return createElement("a",props,children)}`;
    } else if (specifier === "next/image") {
      source = `import {createElement} from ${react}; export default function Image({fill,priority,...props}) {return createElement("img",props)}`;
    }
    if (source) return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    if (specifier.startsWith("@/")) return { url: new URL(specifier.slice(2) + (specifier.startsWith("@/components/") ? ".tsx" : ".ts"), root).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith(new URL("components/", root).href) && url.endsWith(".tsx")) return {
      format: "module", source: swc.transformSync(readFileSync(fileURLToPath(url), "utf8"), {
        filename: fileURLToPath(url), jsc: { parser: { syntax: "typescript", tsx: true }, transform: { react: { runtime: "automatic" } } }, module: { type: "es6" },
      }).code, shortCircuit: true,
    };
    return nextLoad(url, context);
  },
});
const { AgentChat } = await import("../components/agent-chat.tsx");
const user = { id: "u1", role: "user", parts: [{ type: "text", text: "Show products" }] };
const product = { id: "p1", name: "Useful Mug", price: 1250, currency: "USD", url: "/products/p1", images: [] };
const render = chat => renderToStaticMarkup(createElement(AgentChat, { chat, onProductNavigate: () => navigations.push("closed") }));

test("failed dynamic shopping calls render a safe status even without assistant text", () => {
  for (const toolName of ["searchProducts", "getAllCategories", "getProductDetails"]) {
    const chat = new Chat({ messages: [user, { id: "a1", role: "assistant", parts: [{ type: "dynamic-tool", toolName, toolCallId: "bad", state: "output-error", input: {}, errorText: "private-provider-error" }] }] });
    const html = render(chat);
    assert.match(html, /couldn’t be loaded/);
    assert.match(html, /role="status"/);
    assert.doesNotMatch(html, /private-provider-error/);
  }
});

test("new chat views reuse the owner's messages and wire both product navigation links", () => {
  const chat = new Chat({ messages: [user, { id: "a1", role: "assistant", parts: [
    { type: "tool-searchProducts", toolCallId: "search", state: "output-available", input: {}, output: { products: [product], limit: 10, notice: "One page" } },
    { type: "tool-getProductDetails", toolCallId: "details", state: "output-available", input: { productId: "p1" }, output: { product: { ...product, description: "Coffee mug", category: "mugs" }, stock: null, notice: "No option data" } },
  ] }] });
  navigations.length = 0;
  assert.match(render(chat), /Useful Mug/);
  assert.equal(navigations.length, 2);
  for (const navigate of [...navigations]) navigate();
  assert.equal(navigations.filter(value => value === "closed").length, 2);
  assert.match(render(chat), /Coffee mug/);
  assert.equal(chat.messages.length, 2);
});
