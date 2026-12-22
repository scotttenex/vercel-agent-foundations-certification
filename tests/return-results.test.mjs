import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Chat } from "@ai-sdk/react";
import swc from "next/dist/build/swc/index.js";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

// Render the real chat, tool dispatch, return card and formatter without browser controls.
const root = new URL("../", import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/components/ai-elements/")) {
      const source = `
        const wrap = ({ children }) => children;
        export const Conversation = wrap, ConversationContent = wrap, ConversationScrollButton = wrap,
          ConversationEmptyState = ({ description }) => description, Message = wrap, MessageContent = wrap,
          MessageResponse = wrap, PromptInput = wrap, PromptInputBody = wrap, PromptInputFooter = wrap,
          PromptInputTools = wrap, PromptInputSubmit = "button", PromptInputTextarea = "textarea";`;
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    if (specifier === "next/link" || specifier === "next/image") {
      return { url: "data:text/javascript,export default null", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const extension = specifier.startsWith("@/components/") ? ".tsx" : ".ts";
      return { url: new URL(specifier.slice(2) + extension, root).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(root.href) || !url.endsWith(".tsx")) return nextLoad(url, context);
    const filename = fileURLToPath(url);
    const { code } = swc.transformSync(readFileSync(filename, "utf8"), {
      filename, jsc: { parser: { syntax: "typescript", tsx: true }, transform: { react: { runtime: "automatic" } } },
      module: { type: "es6" },
    });
    return { format: "module", source: code, shortCircuit: true };
  },
});

const { ReturnStatusProvider, SavedReturnCards } = await import("../components/shopping-return-result.tsx");
const { AgentChat } = await import("../components/agent-chat.tsx");
const { ShoppingToolResult } = await import("../components/shopping-tool-result.tsx");
const receipt = { actionId: crypto.randomUUID(), orderId: "10001", status: "queued", message: "private upstream message" };
const part = { type: "tool-returnOrder", state: "output-available", toolCallId: "return-1", output: receipt };
const render = (props, active = false) => renderToStaticMarkup(createElement(ShoppingToolResult, { part: { ...part, ...props }, active }));
const result = changes => render({ output: { ...receipt, ...changes } });

test("chat acknowledges a saved return once and leaves the next question enabled", () => {
  const chat = new Chat({ messages: [{ role: "assistant", id: "answer", parts: [part] }] });
  const html = renderToStaticMarkup(createElement(AgentChat, { chat, phase: "ready" }));
  assert.equal(html.match(/Return request received for processing/g)?.length, 1);
  assert.match(html, /role="status" aria-atomic="true"/);
  assert.match(html, /Order .*10001/);
  assert.match(html, /Waiting to start/);
  assert.match(html, /placeholder="Ask about products or returns"/);
  assert.doesNotMatch(html, /<textarea[^>]*disabled|private upstream|filed|refund|email/i);
});

test("only a changed reason receipt shows a fixed accessible warning in restored chat", () => {
  const conflict = { ...part, toolCallId: "return-2", output: { ...receipt, notice: "original_reason_retained" } };
  const messages = [
    { role: "assistant", id: "original", parts: [part] },
    { role: "assistant", id: "repeat", parts: [conflict] },
  ];
  const chat = new Chat({ messages: structuredClone(messages) });
  const html = renderToStaticMarkup(createElement(AgentChat, { chat, phase: "ready" }));
  assert.equal(html.match(/aria-label="Order return"/g)?.length, 2);
  assert.equal(html.match(/role="alert"/g)?.length, 1);
  assert.match(html, /role="alert"[^>]*>The original reason was kept\. Your new reason wasn’t applied\./);
  assert.doesNotMatch(html, /private upstream|original_reason_retained/);
  assert.deepEqual(chat.messages, messages);
  assert.doesNotMatch(result({ message: "The original reason was kept." }), /role="alert"|original reason/);
  assert.match(result({ ...conflict.output, status: "filed" }), /Return filed.*original reason was kept/);
});

test("a changed reason before admission renders the warning without a processing acknowledgment", () => {
  const html = result({ notice: "original_reason_retained", admission: "unconfirmed" });
  assert.match(html, /original reason was kept/);
  assert.match(html, /Checking saved return request/);
  assert.doesNotMatch(html, /Return request received for processing|Return filed/);
});

test("a saved action reference restores a card after the parent lost its receipt, without rewriting messages", () => {
  const message = { role: "assistant", id: "answer", parts: [{ ...part, state: "output-error", errorText: "private upstream" }] };
  const chat = new Chat({ messages: [message] });
  const props = { chat, phase: "failed", returnReferences: [{ actionId: receipt.actionId, orderId: receipt.orderId }] };
  const html = renderToStaticMarkup(createElement(AgentChat, props));
  assert.equal(html.match(/aria-label="Order return"/g)?.length, 1);
  assert.match(html, /Order .*10001/);
  assert.deepEqual(chat.messages, [message]);
  assert.match(html, /Checking saved return request/);
  assert.doesNotMatch(html, /Return request received for processing/);
  chat.messages = [{ ...message, parts: [part] }];
  const withReceipt = renderToStaticMarkup(createElement(AgentChat, props));
  assert.equal(withReceipt.match(/aria-label="Order return"/g)?.length, 1);
});

test("each pending stage reports progress without claiming a completed return", () => {
  for (const [status, label] of [
    ["looking_up", /Looking up your order/],
    ["notifying", /Simulating a return notification/],
    ["authorizing", /Requesting refund pre-authorization/],
    ["filing", /Filing your return/],
  ]) {
    const html = result({ status });
    assert.match(html, /Return request received for processing/);
    assert.match(html, label);
    assert.doesNotMatch(html, /private upstream|filed|issued|return reference|pre-authorized/i);
  }
});

test("confirmed steps no longer appear in progress while waiting for the next step", () => {
  const notified = result({ status: "notifying", notification: "simulated" });
  assert.match(notified, /No real email was sent/);
  assert.doesNotMatch(notified, /Simulating a return notification/);
  const authorized = result({ status: "authorizing", refund: { amount: 1250, currency: "USD" } });
  assert.match(authorized, /pre-authorized only .*\$12\.50/);
  assert.doesNotMatch(authorized, /Requesting refund|filed|issued/i);
});

test("filing confirmation shows a reference, pre-authorization in cents and simulated email only", () => {
  const html = result({ status: "filed", returnId: "ret-10001", refund: { amount: 1250, currency: "USD" }, notification: "simulated" });
  assert.match(html, /Return filed/);
  assert.match(html, /Return reference .*ret-10001/);
  assert.match(html, /Refund pre-authorized only .*\$12\.50/);
  assert.match(html, /Notification simulated. No real email was sent/);
  assert.doesNotMatch(html, /private upstream|issued|paid|approved|waiting to start/i);
});

test("failed and uncertain outcomes stay distinct and never invite a duplicate submission", () => {
  const failure = result({ status: "failed" });
  assert.match(failure, /Return processing failed/);
  const unknown = result({ status: "outcome_unknown", refund: { amount: 1250, currency: "USD" }, notification: "simulated" });
  assert.match(unknown, /Return outcome unknown/);
  assert.match(unknown, /Don’t submit this return again.*Check its status/);
  assert.match(unknown, /Check status again/);
  assert.match(unknown, /pre-authorized only/);
  assert.doesNotMatch(failure + unknown, /private upstream|filed|issued|try again|pending review|href=/i);
});

test("failure guidance uses only known reasons and excludes arbitrary service messages", () => {
  for (const [failure, guidance] of [
    ["not_found", /Order not found/],
    ["ineligible", /Only fulfilled orders/],
    ["authorization_declined", /declined refund pre-authorization/],
    ["filing_exhausted", /after repeated attempts/],
  ]) {
    const html = result({ status: "failed", failure });
    assert.match(html, guidance);
    assert.doesNotMatch(html, /private upstream/);
  }
  assert.match(result({ status: "failed", failure: "private upstream" }), /Return request not confirmed/);
});

test("in-flight, interrupted, unconfirmed and invalid tool calls use safe return-specific messages", () => {
  assert.match(render({ state: "input-streaming" }, true), /Starting your return/);
  assert.match(render({ state: "input-available" }), /interrupted.*Reconnect to check.*Don’t submit/i);
  for (const type of ["dynamic-tool", "tool-returnOrder"]) {
    for (const state of ["output-error", "output-denied"]) {
      const html = render({ type, toolName: "returnOrder", state, errorText: "private upstream error" }, true);
      assert.match(html, /role="status".*Return request not confirmed/);
      assert.doesNotMatch(html, /private upstream|couldn’t be loaded|try again/i);
    }
  }
  const invalid = result({ actionId: "https://example.invalid" });
  assert.match(invalid, /Return request not confirmed/);
  assert.doesNotMatch(invalid, /example.invalid|received for processing/);
});


test("standalone recovery renders checking cards without chat controls or a claimed admission", () => {
  const html = renderToStaticMarkup(createElement(SavedReturnCards, { references: [{ actionId: receipt.actionId, orderId: receipt.orderId }] }));
  assert.match(html, /Checking saved return request/);
  assert.match(html, /Order .*10001/);
  assert.doesNotMatch(html, /textarea|Return request received for processing|private upstream/);
});

test("uncertain service errors show sanitized technical guidance without a refund decision", () => {
  const html = result({ status: "outcome_unknown", failure: "service_error" });
  assert.match(html, /store service could not confirm/i);
  assert.match(html, /Check status again/);
  assert.doesNotMatch(html, /declined|rejected|private upstream/);
});

for (const type of ["dynamic-tool", "tool-getReturnStatus"]) {
  test(type + " status recovery renders the tracked result once and distinguishes lookup failures", () => {
    const status = { ...part, type, toolName: "getReturnStatus", input: { actionId: receipt.actionId },
      output: { ...receipt, status: "filed", returnId: "ret-101" } };
    const chat = new Chat({ messages: [{ role: "assistant", id: "answer", parts: [status] }] });
    const html = renderToStaticMarkup(createElement(AgentChat, { chat, phase: "ready", returnReferences: [receipt] }));
    assert.match(html, /Return filed/);
    assert.match(html, /ret-101/);
    assert.doesNotMatch(html, /Checking saved return request|private upstream/);
    assert.match(render({ ...status, state: "input-available" }, true), /Checking return status/);
    const error = render({ ...status, state: "output-error", errorText: "private upstream" });
    assert.match(error, /return status/i);
    assert.doesNotMatch(error, /Starting your return|private upstream|request not confirmed/);
  });
}

// Mount React DOM against just the host operations used by these text-only cards.
// Keep the provider mounted as each new tool result replaces the previous card.
function mountReturnProvider(t) {
  const document = new EventTarget();
  const window = { document, HTMLIFrameElement: class {} };
  class Element extends EventTarget {
    nodeType = 1;
    ownerDocument = document;
    children = [];
    constructor(tag) { super(); this.tagName = tag.toUpperCase(); }
    setAttribute() {}
    removeAttribute() {}
    appendChild(node) { this.children.push(node); }
    removeChild(node) { this.children.splice(this.children.indexOf(node), 1); }
    set textContent(text) { this.children = [text]; }
    get textContent() { return this.children.map(node => node.textContent ?? node).join(""); }
  }
  Object.assign(document, {
    defaultView: window, createElement: tag => new Element(tag),
    createTextNode: text => ({ nodeType: 3, textContent: text }),
  });
  Object.assign(globalThis, { document, window, IS_REACT_ACT_ENVIRONMENT: true });
  const container = new Element("div");
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });
  return async (type, output, { chat, toolCallId = type, hasReferences = true, owner = "session" } = {}) => {
    const result = chat ? createElement(AgentChat, { chat, phase: "ready", returnReferences: [receipt] })
      : type === "saved" ? createElement(SavedReturnCards, { references: [output] })
      : createElement(ShoppingToolResult, { key: toolCallId, part: { ...part, type, toolCallId, output }, active: false });
    await act(() => root.render(createElement(ReturnStatusProvider, { key: owner, hasReferences }, result)));
    return container.textContent;
  };
}

for (const [update, expected] of [
  [{ status: "outcome_unknown" }, /Return outcome unknown/],
  [{ status: "notifying" }, /Simulating a return notification/],
  [{ status: "authorizing", refund: { amount: 1200, currency: "USD" } }, /Refund pre-authorized only.*12\.00/],
]) {
  test("fresh " + update.status + " survives a cached queue and failed refresh", async t => {
    const read = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
    const show = mountReturnProvider(t);
    assert.match(await show("tool-returnOrder", receipt), /Waiting to start/);
    const text = await show("tool-getReturnStatus", { ...receipt, ...update });
    assert.equal(read.mock.callCount(), 2);
    assert.match(text, /couldn’t refresh/);
    assert.match(text, expected);
    assert.doesNotMatch(text, /Waiting to start/);
    assert.match(await show("tool-returnOrder", receipt), expected);
  });
}

test("a saved definitive result still beats an inconclusive status lookup", async t => {
  const read = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const show = mountReturnProvider(t);
  assert.match(await show("tool-returnOrder", { ...receipt, status: "filed", returnId: "ret-100" }), /Return filed/);
  assert.match(await show("tool-getReturnStatus", { ...receipt, status: "outcome_unknown" }), /Return filed.*ret-100/);
  assert.equal(read.mock.callCount(), 0);
});

for (const type of ["tool-getReturnStatus", "dynamic-tool"]) {
  for (const [update, expected] of [
    [{ status: "outcome_unknown" }, /Return outcome unknown.*Don’t submit this return again/],
    [{ status: "notifying", notification: "simulated" }, /Notification simulated\. No real email was sent/],
    [{ status: "authorizing", refund: { amount: 1250, currency: "USD" } }, /Refund pre-authorized only.*12\.50/],
    [{ status: "filing", notification: "simulated", refund: { amount: 1250, currency: "USD" } }, /Filing your return.*Refund pre-authorized only.*Notification simulated/],
  ]) {
    test(`${type}: saved ${update.status} survives parent recovery, older history and a failed refresh`, async t => {
      const latest = { ...receipt, ...update };
      let reads = 0;
      const read = t.mock.method(globalThis, "fetch", async (_url, init) => {
        assert.equal(init.method, "GET");
        return ++reads === 1 ? Response.json(latest) : new Response(null, { status: 503 });
      });
      const show = mountReturnProvider(t);
      // The parent restore failed, but its owned references still mount live cards.
      assert.match(await show("saved", receipt), expected);
      const messages = [{ id: "historical-answer", role: "assistant", parts: [
        { ...part, type, toolName: "getReturnStatus", output: { ...receipt } },
      ] }];
      const chat = new Chat({ messages: structuredClone(messages) });
      // Reconnecting mounts historical chat under the same owner/provider.
      const restored = await show(type, receipt, { chat });
      assert.match(restored, expected);
      assert.match(restored, /couldn’t refresh.*last confirmed update/);
      assert.doesNotMatch(restored, /Waiting to start|Checking saved return request/);
      assert.deepEqual(chat.messages, messages);
      assert.equal(read.mock.callCount(), 2);
      // A further receipt remount must not observe a regressed shared cache.
      assert.match(await show("tool-returnOrder", receipt), expected);
    });
  }
}

test("equal-stage historical lookups cannot hide confirmed side effects", async t => {
  const latest = { ...receipt, status: "authorizing", notification: "simulated", refund: { amount: 1250, currency: "USD" } };
  let reads = 0;
  t.mock.method(globalThis, "fetch", async () =>
    ++reads === 1 ? Response.json(latest) : new Response(null, { status: 503 }));
  const show = mountReturnProvider(t);
  await show("saved", receipt);
  const restored = await show("tool-getReturnStatus", { ...receipt, status: "authorizing" });
  assert.match(restored, /Refund pre-authorized only.*12\.50.*Notification simulated/);
  assert.doesNotMatch(restored, /Requesting refund pre-authorization/);
});

test("receipt warnings remain local and a new owner clears cached return evidence", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const show = mountReturnProvider(t);
  const conflict = { ...receipt, status: "outcome_unknown", notice: "original_reason_retained",
    message: "A request already exists for this order with a different reason. Its original reason was kept." };
  assert.match(await show("tool-getReturnStatus", conflict), /Return outcome unknown.*original reason was kept/);
  const original = await show("tool-returnOrder", receipt);
  assert.match(original, /Return outcome unknown/);
  assert.doesNotMatch(original, /original reason was kept|different reason|original_reason_retained/i);
  const newOwner = await show("tool-returnOrder", receipt, { owner: "new-session" });
  assert.match(newOwner, /Waiting to start/);
  assert.doesNotMatch(newOwner, /Return outcome unknown|original reason was kept/);
});

test("a successful refresh after recovery resolves the unknown warning without rewriting history", async t => {
  let reads = 0;
  const progress = { ...receipt, status: "authorizing", refund: { amount: 1250, currency: "USD" } };
  t.mock.method(globalThis, "fetch", async () => Response.json(++reads === 1
    ? { ...receipt, status: "outcome_unknown" } : progress));
  const show = mountReturnProvider(t);
  assert.match(await show("saved", receipt), /Return outcome unknown/);
  const messages = [{ id: "old-answer", role: "assistant", parts: [{ ...part, type: "tool-getReturnStatus" }] }];
  const chat = new Chat({ messages: structuredClone(messages) });
  const restored = await show("tool-getReturnStatus", receipt, { chat });
  assert.match(restored, /Refund pre-authorized only.*12\.50/);
  assert.doesNotMatch(restored, /Return outcome unknown|Waiting to start/);
  assert.deepEqual(chat.messages, messages);
});
