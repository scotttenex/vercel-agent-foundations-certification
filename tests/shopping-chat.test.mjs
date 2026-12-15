import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Chat } from "@ai-sdk/react";
import { createUIMessageStreamResponse } from "ai";
import swc from "next/dist/build/swc/index.js";

const root = new URL("../", import.meta.url);
const react = JSON.stringify(import.meta.resolve("react"));
const navigations = globalThis.shoppingNavigations = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    let source;
    if (specifier === "react" && context.parentURL?.endsWith("/components/agent-sidebar.tsx")) {
      source = `export const useEffect=()=>{},useState=value=>[typeof value==="function"?value():globalThis.shoppingSidebarView,()=>{}];`;
    } else if (specifier === "@/components/ui/sidebar") {
      source = `export const useSidebar=()=>({}),Sidebar=({children})=>children,SidebarHeader=Sidebar,SidebarContent=Sidebar;`;
    } else if (specifier.startsWith("@/components/ai-elements/")) {
      const names = ["Conversation", "ConversationContent", "ConversationEmptyState", "ConversationScrollButton", "Message", "MessageContent", "MessageResponse", "PromptInput", "PromptInputBody", "PromptInputFooter", "PromptInputTools"];
      source = `import {createElement} from ${react}; function Wrapper({children}) {return createElement("div",null,children)}; ${names.map(name => `export const ${name}=Wrapper;`).join("")}
        export const PromptInputSubmit = "button", PromptInputTextarea = "textarea";`;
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
const { AgentChat, ShoppingNotice } = await import("../components/agent-chat.tsx");
const { createShoppingClient } = await import("../lib/shopping-client.ts");
const { AgentSidebar } = await import("../components/agent-sidebar.tsx");
const user = { id: "u1", role: "user", parts: [{ type: "text", text: "Show products" }] };
const product = { id: "p1", name: "Useful Mug", price: 1250, currency: "USD", url: "/products/p1", images: [] };
const render = (chat, props = {}) => renderToStaticMarkup(createElement(AgentChat, {
  chat, phase: "ready", onProductNavigate: () => navigations.push("closed"), ...props,
}));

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

const session = (messages = [], revision = 0, activeTurn, id = "c1") =>
  Response.json({ id, revision, messages, activeTurn });
const active = { messageId: user.id, assistantId: "a1", runId: "run/1", state: "running" };
const assistant = { id: "a1", role: "assistant", parts: [{ type: "text", text: "Hello" }] };
const answer = [
  { type: "start", messageId: assistant.id },
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", delta: "Hel" },
  { type: "text-delta", id: "t", delta: "lo" },
  { type: "text-end", id: "t" },
  { type: "finish" },
];
const stream = (chunks = answer) => createUIMessageStreamResponse({
  headers: { "x-workflow-run-id": active.runId, "x-shopping-revision": "1" },
  stream: new ReadableStream({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  } }),
});
const lost = () => { throw new TypeError("fetch failed"); };
const getSession = "GET /api/chat/session?id=c1";
const getReturns = "GET /api/chat/returns?id=c1";
const savedReturns = (returnReferences = []) => Response.json({ id: "c1", returnReferences });
const replay = "GET /api/chat/run%2F1/stream?id=c1&startIndex=";

// Exercise Chat, WorkflowChatTransport and actual SSE parsing. Only replace
// browser storage, Web Locks and HTTP, recording storage at each request.
function browser(t, ...responses) {
  const queues = new Map();
  const locks = {
    request(name, options, callback) {
      // Grant even if aborted in the queue to exercise the callback's own guard.
      const previous = queues.get(name) ?? Promise.resolve();
      const result = previous.then(() => (callback ?? options)({ name }));
      queues.set(name, result.catch(() => {}));
      return result;
    },
  };
  const nav = { locks };
  t.mock.getter(globalThis, "navigator", () => nav);
  const storage = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  const requests = [];
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "sessionStorage", previous);
    else delete globalThis.sessionStorage;
    assert.equal(responses.length, 0, "unused HTTP fixtures");
    assert.ok(requests.every(r => r.expected), "unexpected HTTP request");
  });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const response = responses.shift();
    requests.push({
      path: `${init.method ?? "GET"} ${url}`, body: init.body && JSON.parse(init.body),
      contentType: new Headers(init.headers).get("content-type"), signal: init.signal,
      pending: JSON.parse(storage.get("shopping:pending:c1") ?? "null"), expected: !!response,
    });
    return typeof response === "function" ? response(requests.at(-1)) : response;
  });
  let view;
  const create = () => createShoppingClient(next => { view = next; });
  return { client: create(), create, requests, storage, get view() { return view; },
    get paths() { return requests.map(r => r.path); } };
}

test("concurrent first restores share one cookie and can reopen the accepted message", async t => {
  const reading = Promise.withResolvers();
  const release = Promise.withResolvers();
  const histories = new Map();
  let cookie;
  const first = {
    ok: true,
    async json() {
      reading.resolve();
      await release.promise;
      cookie = "c1";
      return { id: cookie, messages: [], revision: 0 };
    },
  };
  const history = () => session(histories.get(cookie), histories.has(cookie) ? 2 : 0, undefined, cookie);
  const open = () => {
    cookie ??= "c2"; // A racing cookie-less POST creates a different conversation.
    return history();
  };
  const fixture = browser(t, first, open, ({ body }) => {
    if (body.id !== cookie) return new Response(null, { status: 404 });
    histories.set(cookie, [body.message, assistant]);
    return stream();
  }, history, open);
  const lock = t.mock.method(navigator.locks, "request");
  const other = fixture.create();
  const restoring = fixture.client.restore();
  await reading.promise;
  const sending = other.restore().then(() => other.send("Show products"));
  await new Promise(resolve => setImmediate(resolve));
  const beforeRelease = fixture.paths;
  release.resolve();
  await Promise.all([restoring, sending]);
  await fixture.client.restore();
  assert.deepEqual(beforeRelease, ["POST /api/chat/session"]);
  assert.equal(lock.mock.callCount(), 3, "only the three session POSTs need a lock");
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", "POST /api/chat/session", "POST /api/chat",
    getSession, "POST /api/chat/session"]);
  assert.equal(fixture.view.chat.id, "c1");
  assert.deepEqual(fixture.view.chat.messages, [fixture.requests[2].body.message, assistant]);
});

test("stopped restores and resets queued behind a session POST never issue a request", async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fixture = browser(t, () => { started.resolve(); return release.promise; });
  const holding = fixture.client.restore();
  await started.promise;
  const reader = fixture.create();
  const resetter = fixture.create();
  const restoring = reader.restore();
  const resetting = resetter.reset();
  await new Promise(resolve => setImmediate(resolve));
  reader.stop();
  resetter.stop();
  release.resolve(session());
  await Promise.all([holding, restoring, resetting]);
  assert.deepEqual(fixture.paths, ["POST /api/chat/session"]);
  assert.equal(fixture.view.phase, "ready");
});

test("missing Web Locks blocks session creation and sending with browser and HTTPS guidance", async t => {
  const fixture = browser(t);
  navigator.locks = undefined;
  await fixture.client.restore();
  assert.equal(fixture.view.phase, "unsupported");
  const html = renderToStaticMarkup(createElement(ShoppingNotice, fixture.view));
  assert.match(html, /role="alert"/);
  assert.match(html, /modern browser/i);
  assert.match(html, /HTTPS/);
  assert.doesNotMatch(html, /Retry/);
  await fixture.client.send("Find a mug");
  await fixture.client.retry();
  await fixture.client.reset();
  assert.equal(fixture.view.phase, "unsupported");
  assert.deepEqual(fixture.paths, []);
});

test("a send persists one user message before POST, reconnects at SDK cursors and refreshes the revision", async t => {
  const history = [user, { ...assistant, id: "a0" }];
  const fixture = browser(t,
    session(history, 4),
    stream(answer.slice(0, 3)), stream(answer.slice(3, 5)), stream(answer.slice(5)),
    () => session([...history, fixture.requests[1].body.message, assistant], 6),
    new Response(null, { status: 404 }),
    new Response(null, { status: 404 }),
  );
  const { client, requests } = fixture;
  await client.restore();
  const owner = fixture.view.chat;
  await Promise.all([client.send("  What else? "), client.send("duplicate")]);
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", "POST /api/chat", replay + 3, replay + 5, getSession]);
  assert.deepEqual(requests[0].body, {});
  assert.equal(requests[0].contentType, "application/json");
  assert.equal(requests[1].contentType, "application/json");
  const id = requests[1].body.message.id;
  assert.ok(id);
  assert.deepEqual(requests[1].pending, { id, text: "What else?" });
  assert.deepEqual(requests[1].body, { id: "c1", expectedRevision: 4,
    message: { id, role: "user", parts: [{ type: "text", text: "What else?" }] } });
  assert.equal(fixture.storage.size, 0);
  assert.equal(fixture.view.chat, owner);
  assert.equal(fixture.view.phase, "ready");
  await client.send("Next");
  assert.equal(requests.at(-2).body.expectedRevision, 6);
  assert.equal(fixture.view.phase, "expired");
  await client.retry();
  assert.equal(requests.length, 7);
});

test("restore reconciles a starting turn and resumes once from zero without a submission", async t => {
  let streamed;
  const fixture = browser(t,
    session([user], 1, { ...active, runId: undefined, state: "starting" }),
    session([user], 1, active), stream(),
    () => { streamed = fixture.view.chat.messages; return session([user, assistant], 2); },
  );
  fixture.storage.set("shopping:pending:c1", JSON.stringify({ id: user.id, text: "Show products" }));
  await fixture.client.restore();
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", getSession, replay + 0, getSession]);
  assert.equal(fixture.requests[1].pending, null);
  assert.deepEqual(streamed.map(message => message.id), ["u1", "a1"]);
  assert.equal(streamed[1].parts[0].text, "Hello");
  assert.deepEqual(fixture.view.chat.messages, [user, assistant]);
  assert.equal(fixture.view.phase, "ready");
});

const completedHistory = () => Response.json({ id: "c1", revision: 2, messages: [user, assistant], lastTurnState: "completed" });
const failedHistory = () => Response.json({ id: "c1", revision: 2, messages: [user], lastTurnState: "failed" });

for (const [state, phase, history] of [
  ["completed", "ready", completedHistory],
  ["failed", "failed", failedHistory],
  ["active", "disconnected", () => session([user], 1, active)],
]) {
  test(`canonical ${state} history wins after three empty SDK reconnect streams`, async t => {
    t.mock.method(console, "error", () => {}); // The SDK logs each empty stream.
    const fixture = browser(t, session([user], 1, active), stream([]), stream([]), stream([]), history,
      ...(state === "active" ? [session([user], 1, active), stream(), completedHistory] : []));
    await fixture.client.restore();
    assert.deepEqual(fixture.paths, ["POST /api/chat/session", replay + 0, replay + 0, replay + 0, getSession]);
    assert.equal(fixture.view.phase, phase);
    assert.equal(fixture.view.chat.error, undefined);
    assert.deepEqual(fixture.view.chat.messages, state === "completed" ? [user, assistant] : [user]);
    if (state === "active") {
      await fixture.client.retry();
      assert.deepEqual(fixture.paths.slice(5), [getSession, replay + 0, getSession]);
      assert.equal(fixture.view.phase, "ready");
      assert.deepEqual(fixture.view.chat.messages, [user, assistant]);
    }
  });
}

test("a clean SDK finish cannot mask a canonical failure", async t => {
  const fixture = browser(t, session([user], 1, active), stream(), failedHistory);
  await fixture.client.restore();
  assert.equal(fixture.view.phase, "failed");
  assert.deepEqual(fixture.view.chat.messages, [user]);
});

test("return references survive a failed parent restore and clear on a new conversation", async t => {
  const returnReferences = [{ actionId: crypto.randomUUID(), orderId: "10001" }];
  const history = () => Response.json({ id: "c1", revision: 1, messages: [user], lastTurnState: "failed", returnReferences });
  const fixture = browser(t, history, history, session([], 0, undefined, "new"));
  await fixture.client.restore();
  assert.deepEqual(fixture.view.returnReferences, returnReferences);
  assert.match(render(fixture.view.chat, fixture.view), /aria-label="Order return"/);
  await fixture.client.restore();
  assert.deepEqual(fixture.view.returnReferences, returnReferences);
  await fixture.client.reset();
  assert.deepEqual(fixture.view.returnReferences, []);
});

test("a partial assistant response stays visibly interrupted after a successful turn and reload", async t => {
  const partial = { ...assistant, id: "partial", parts: [{ type: "text", text: "Two items matched" }] };
  const history = (messages, lastTurnState) => Response.json({
    id: "c1", revision: messages.length, messages, lastTurnState, interruptedAssistantIds: [partial.id],
  });
  const completed = () => history([user, partial, fixture.requests[1].body.message, assistant], "completed");
  const fixture = browser(t, history([user, partial], "failed"), stream(), completed, completed,
    session([], 0, undefined, "new"));
  await fixture.client.restore();
  assert.equal(fixture.view.phase, "failed");
  assert.match(render(fixture.view.chat, fixture.view), /Two items matched.*role="status"[^>]*>[^<]*interrupted/i);

  await fixture.client.send("Which items?");
  const checkHistory = () => {
    assert.equal(fixture.view.phase, "ready");
    assert.deepEqual(fixture.view.interruptedAssistantIds, [partial.id]);
    assert.deepEqual(fixture.view.chat.messages[1], partial);
    const html = render(fixture.view.chat, fixture.view);
    assert.match(html, /Two items matched.*role="status"[^>]*>[^<]*interrupted.*Which items\?.*Hello/i);
    assert.equal(html.match(/interrupted/gi).length, 1);
    assert.doesNotMatch(html, /couldn’t finish/);
  };
  checkHistory();
  fixture.client.stop();
  const next = fixture.create();
  await next.restore();
  checkHistory();
  await next.reset();
  assert.deepEqual(fixture.view.interruptedAssistantIds, []);
});

test("retry after a mid-tool disconnect rebuilds text and the tool exactly once before the history refresh", async t => {
  const chunks = [
    ...answer.slice(0, 5),
    { type: "tool-input-start", toolCallId: "call", toolName: "searchProducts" },
    { type: "tool-input-delta", toolCallId: "call", inputTextDelta: "{" },
    { type: "tool-input-available", toolCallId: "call", toolName: "searchProducts", input: {} },
    { type: "tool-output-available", toolCallId: "call", output: { products: [product], limit: 1, notice: "" } },
    { type: "finish" },
  ];
  let replayed;
  const fixture = browser(t,
    session([user], 1, active), stream(chunks.slice(0, 7)), lost, savedReturns(),
    session([user], 1, active), stream(chunks),
    () => { replayed = fixture.view.chat.messages; return session(replayed, 2); },
  );
  await fixture.client.restore();
  assert.equal(fixture.view.phase, "disconnected");
  const owner = fixture.view.chat;
  await fixture.client.retry();
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", replay + 0, replay + 7, getReturns, getSession, replay + 0, getSession]);
  assert.equal(fixture.view.chat, owner);
  assert.deepEqual(replayed.map(message => message.id), ["u1", "a1"]);
  assert.deepEqual(replayed[1].parts.map(part => part.type), ["text", "tool-searchProducts"]);
  assert.equal(replayed[1].parts[0].text, "Hello");
  assert.equal(replayed[1].parts[1].state, "output-available");
  assert.equal(render(owner).match(/Useful Mug/g).length, 1);
});

for (const outcome of ["absent", "active", "completed"]) {
  test(`retry checks an uncertain POST first when the original is ${outcome}`, async t => {
    const submitted = () => fixture.requests[1].body.message;
    const complete = () => session([submitted(), assistant], 2);
    const fixture = browser(t, session(), lost, savedReturns(),
      ...(outcome === "completed" ? [complete] : [
        () => outcome === "active" ? session([submitted()], 1, { ...active, messageId: submitted().id }) : session(),
        stream(), complete,
      ]),
    );
    await fixture.client.restore();
    await fixture.client.send("Find a mug");
    assert.equal(fixture.view.phase, "disconnected");
    assert.equal(fixture.storage.size, 1);
    assert.equal(render(fixture.view.chat, fixture.view).match(/Find a mug/g).length, 1);
    await Promise.all([fixture.client.retry(), fixture.client.retry()]);
    assert.deepEqual(fixture.paths, ["POST /api/chat/session", "POST /api/chat", getReturns, getSession,
      ...(outcome === "completed" ? [] : [outcome === "absent" ? "POST /api/chat" : replay + 0, getSession])]);
    if (outcome === "absent") assert.deepEqual(fixture.requests[4].body, fixture.requests[1].body);
    assert.equal(fixture.view.phase, "ready");
    assert.equal(fixture.storage.size, 0);
    assert.deepEqual(fixture.view.chat.messages, [submitted(), assistant]);
  });
}

test("a pending message survives refresh and a 409 without posting again until explicitly retried", async t => {
  const fixture = browser(t, session(), lost, savedReturns(), session(), session(), new Response(null, { status: 409 }),
    session([user, assistant], 2), session([user, assistant], 2), stream(),
    () => session([user, assistant, fixture.requests[1].body.message], 4));
  await fixture.client.restore();
  await fixture.client.send("Saved message");
  fixture.client.stop();
  const next = fixture.create();
  await next.restore();
  assert.equal(fixture.view.phase, "pending");
  assert.equal(fixture.view.pendingText, "Saved message");
  await next.send("Do not overwrite");
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", "POST /api/chat", getReturns, "POST /api/chat/session"]);
  await next.retry();
  assert.deepEqual(fixture.view.chat.messages, [user, assistant]);
  assert.equal(fixture.view.phase, "pending");
  assert.equal(fixture.requests.length, 7);
  await next.retry();
  assert.deepEqual(fixture.paths.slice(4), [getSession, "POST /api/chat", getSession, getSession, "POST /api/chat", getSession]);
  assert.deepEqual(fixture.requests[8].body, { ...fixture.requests[1].body, expectedRevision: 2 });
  assert.equal(fixture.storage.size, 0);
});

const savedKey = "shopping:pending:c1";
const savedMessage = { id: "saved", text: "Find a mug" };
const httpError = status => new Response(null, { status });

for (const [status, reason] of [[400, "invalid"], [413, "full"]]) {
  test(`submission ${status} replaces the optimistic message with history and stays terminal until New chat succeeds`, async t => {
    const canonical = () => session([user, assistant], 2);
    const fixture = browser(t, session(), httpError(status), canonical, canonical, lost,
      session([], 0, undefined, "new"));
    const checkTerminal = async client => {
      assert.equal(fixture.view.phase, reason);
      assert.equal(fixture.view.pendingText, undefined);
      assert.deepEqual(fixture.view.chat.messages, [user, assistant]);
      const html = render(fixture.view.chat, fixture.view);
      assert.match(html, /role="alert".*new chat/i);
      assert.match(html, reason === "full" ? /chat is full/i : /invalid|can’t continue|cannot continue/i);
      assert.doesNotMatch(html, /Retry|Rejected question/);
      assert.match(html, /<textarea[^>]*disabled/);
      assert.match(html, /<button[^>]*disabled/);
      const count = fixture.requests.length;
      await client.retry();
      await client.send("Another submission");
      assert.equal(fixture.requests.length, count);
    };
    await fixture.client.restore();
    await fixture.client.send("Rejected question");
    assert.deepEqual(fixture.paths, ["POST /api/chat/session", "POST /api/chat", getSession]);
    const marker = JSON.parse(fixture.storage.get(savedKey));
    assert.deepEqual(marker, { terminal: reason });
    assert.deepEqual(fixture.requests[2].pending, marker);
    await checkTerminal(fixture.client);
    fixture.client.stop();
    const next = fixture.create();
    await next.restore();
    await checkTerminal(next);
    await next.reset();
    assert.equal(fixture.view.phase, "reset-error");
    assert.deepEqual(JSON.parse(fixture.storage.get(savedKey)), marker);
    await next.reset();
    assert.deepEqual(fixture.requests.at(-1).pending, marker);
    assert.equal(fixture.storage.has(savedKey), false);
    assert.equal(fixture.view.chat.id, "new");
    assert.equal(fixture.view.phase, "ready");
  });

  test(`a rejected retry (${status}) remains retired when canonical history is unavailable`, async t => {
    const history = () => session([user, assistant], 2);
    const references = [{ actionId: crypto.randomUUID(), orderId: "10001" }];
    const fixture = browser(t, history, history, httpError(status), lost, savedReturns(references), history);
    fixture.storage.set(savedKey, JSON.stringify(savedMessage));
    await fixture.client.restore();
    assert.equal(fixture.view.phase, "pending");
    await fixture.client.retry();
    assert.equal(fixture.requests[2].body.message.id, savedMessage.id);
    assert.equal(fixture.view.phase, reason);
    assert.deepEqual(fixture.view.returnReferences, references);
    assert.deepEqual(fixture.requests[4].pending, { terminal: reason });
    assert.deepEqual(fixture.view.chat.messages, [user, assistant]);
    assert.equal(fixture.view.pendingText, undefined);
    await fixture.client.retry();
    fixture.client.stop();
    const next = fixture.create();
    await next.restore();
    assert.equal(fixture.view.phase, reason);
    await next.retry();
    assert.deepEqual(fixture.paths, ["POST /api/chat/session", getSession, "POST /api/chat", getSession, getReturns, "POST /api/chat/session"]);
  });

  test(`submission ${status} stays terminal when history and return discovery both fail`, async t => {
    const returnReferences = [{ actionId: crypto.randomUUID(), orderId: "10001" }];
    const history = Response.json({ id: "c1", revision: 2, messages: [user, assistant], returnReferences });
    const fixture = browser(t, history, httpError(status), httpError(502), lost);
    await fixture.client.restore();
    await fixture.client.send("Rejected question");
    assert.equal(fixture.view.phase, reason);
    assert.deepEqual(fixture.view.returnReferences, returnReferences);
    assert.deepEqual(fixture.view.chat.messages, [user, assistant]);
    assert.deepEqual(JSON.parse(fixture.storage.get(savedKey)), { terminal: reason });
    await fixture.client.retry();
    await fixture.client.send("Never resubmit");
    assert.deepEqual(fixture.paths, ["POST /api/chat/session", "POST /api/chat", getSession, getReturns]);
  });

  test(`session restore and history ${status} keep a legacy pending message recoverable`, async t => {
    const fixture = browser(t, httpError(status), session(), httpError(status));
    fixture.storage.set(savedKey, JSON.stringify(savedMessage));
    await fixture.client.restore();
    assert.equal(fixture.view.phase, "disconnected");
    await fixture.client.retry();
    assert.equal(fixture.view.phase, "pending");
    await fixture.client.retry();
    assert.equal(fixture.view.phase, "disconnected");
    assert.equal(fixture.view.pendingText, savedMessage.text);
    assert.deepEqual(JSON.parse(fixture.storage.get(savedKey)), savedMessage);
    assert.deepEqual(fixture.paths, ["POST /api/chat/session", "POST /api/chat/session", getSession]);
  });

  test(`replay ${status} preserves an unrelated pending message through reconciliation`, async t => {
    const fixture = browser(t, session([user], 1, active), httpError(status),
      session([user], 1, active), stream(), completedHistory);
    fixture.storage.set(savedKey, JSON.stringify(savedMessage));
    await fixture.client.restore();
    assert.equal(fixture.view.phase, "disconnected");
    assert.deepEqual(JSON.parse(fixture.storage.get(savedKey)), savedMessage);
    await fixture.client.retry();
    assert.equal(fixture.view.phase, "pending");
    assert.equal(fixture.view.pendingText, savedMessage.text);
    assert.deepEqual(fixture.paths, ["POST /api/chat/session", replay + 0, getSession, replay + 0, getSession]);
  });

  test(`automatic replay ${status} during send does not retire the accepted submission`, async t => {
    const fixture = browser(t, session(), stream(answer.slice(0, 3)), httpError(status),
      () => session([fixture.requests[1].body.message, assistant], 2));
    await fixture.client.restore();
    await fixture.client.send("Find a mug");
    assert.equal(fixture.view.phase, "disconnected");
    assert.deepEqual(JSON.parse(fixture.storage.get(savedKey)), fixture.requests[1].pending);
    await fixture.client.retry();
    assert.equal(fixture.view.phase, "ready");
    assert.equal(fixture.storage.size, 0);
    assert.deepEqual(fixture.paths, ["POST /api/chat/session", "POST /api/chat", replay + 3, getSession]);
  });
}

test("submission 503 reconciles history before resending the same pending ID", async t => {
  const references = [{ actionId: crypto.randomUUID(), orderId: "10001" }];
  const fixture = browser(t, session(), httpError(503), savedReturns(references), session(), stream(),
    () => session([fixture.requests[1].body.message, assistant], 2));
  await fixture.client.restore();
  await fixture.client.send("Find a mug");
  assert.equal(fixture.view.phase, "disconnected");
  assert.deepEqual(fixture.view.returnReferences, references);
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", "POST /api/chat", getReturns]);
  await fixture.client.retry();
  assert.deepEqual(fixture.paths.slice(3), [getSession, "POST /api/chat", getSession]);
  assert.deepEqual(fixture.requests[4].body, fixture.requests[1].body);
  assert.equal(fixture.view.phase, "ready");
  assert.equal(fixture.storage.size, 0);
});

test("retrying an initial restore only offers a saved message, even after a failed reset", async t => {
  const fixture = browser(t, lost, httpError(404), session(), lost, session([], 0, undefined, "new"));
  fixture.storage.set("shopping:pending:c1", JSON.stringify({ id: "saved", text: "Find a mug" }));
  await fixture.client.restore();
  assert.equal(fixture.view.phase, "disconnected");
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", "GET /api/chat/returns"]);
  await fixture.client.retry();
  assert.equal(fixture.view.phase, "pending");
  assert.equal(fixture.view.pendingText, "Find a mug");
  await fixture.client.reset();
  assert.equal(fixture.view.phase, "reset-error");
  await fixture.client.retry();
  assert.equal(fixture.requests.length, 4);
  await fixture.client.reset();
  assert.equal(fixture.view.chat.id, "new");
  assert.equal(fixture.storage.size, 0);
  assert.deepEqual(fixture.requests.map(r => r.body), [{}, undefined, {}, { reset: true }, { reset: true }]);
});

test("blocked storage prevents an untracked POST and retry checks the session before sending", async t => {
  const fixture = browser(t, session(), session(), stream(), () => session([fixture.requests[2].body.message, assistant], 2));
  await fixture.client.restore();
  const write = t.mock.method(sessionStorage, "setItem", () => { throw new Error("blocked"); });
  await fixture.client.send("Find a mug");
  assert.equal(fixture.view.phase, "storage-error");
  assert.equal(fixture.requests.length, 1);
  write.mock.restore();
  await fixture.client.retry();
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", getSession, "POST /api/chat", getSession]);
  assert.equal(fixture.requests[2].pending.text, "Find a mug");
  assert.equal(fixture.view.phase, "ready");
});

test("a stream conflict refreshes canonical history and an expired session requires a new chat", async t => {
  const conflict = () => new Response(null, { status: 409 });
  const fixture = browser(t, session([user], 1, active), conflict, conflict, new Response(null, { status: 404 }), new Response(null, { status: 404 }));
  await fixture.client.restore();
  assert.equal(fixture.view.phase, "expired");
  await fixture.client.send("Not in this chat");
  await fixture.client.retry();
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", replay + 0, getSession, getSession, "GET /api/chat/returns?id=c1"]);
});

test("a failed workflow is acknowledged without resubmitting its task or exposing the error", async t => {
  const fixture = browser(t, session(), stream([{ type: "error", errorText: "private marker" }, { type: "finish" }]),
    () => session([fixture.requests[1].body.message], 2));
  await fixture.client.restore();
  await fixture.client.send("Find a mug");
  assert.equal(fixture.view.phase, "failed");
  assert.equal(fixture.storage.size, 0);
  const html = render(fixture.view.chat, fixture.view);
  assert.match(html, /couldn’t finish/);
  assert.doesNotMatch(html, /private marker|Retry/);
  await fixture.client.retry();
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", "POST /api/chat", getSession]);
});

test("a late canonical response cannot replace a reset chat", async t => {
  const refresh = Promise.withResolvers();
  const started = Promise.withResolvers();
  const fixture = browser(t, session(), stream(), () => { started.resolve(); return refresh.promise; },
    session([], 0, undefined, "new"));
  await fixture.client.restore();
  const old = fixture.view.chat;
  const sending = fixture.client.send("Find a mug");
  await started.promise;
  await fixture.client.reset();
  assert.deepEqual(fixture.requests.at(-1).body, { reset: true });
  assert.equal(fixture.requests.at(-1).path, "POST /api/chat/session");
  refresh.resolve(session([user, assistant], 2));
  await sending;
  assert.notEqual(fixture.view.chat, old);
  assert.equal(fixture.view.chat.id, "new");
  assert.deepEqual(fixture.view.chat.messages, []);
  assert.equal(fixture.view.phase, "ready");
  assert.equal(fixture.storage.size, 0);
});

test("progress and recovery controls expose safe, actionable states", () => {
  const notice = phase => renderToStaticMarkup(createElement(ShoppingNotice, { phase }));
  assert.match(notice("restoring"), /Restoring/);
  assert.match(notice("reconnecting"), /Reconnecting/);
  assert.match(notice("disconnected"), /Retry/);
  assert.match(notice("expired"), /expired.*new chat/);
  assert.doesNotMatch(notice("expired"), /Retry/);
});


test("a restore outage discovers returns and pins retries to their owner without submitting a saved message", async t => {
  const references = [{ actionId: crypto.randomUUID(), orderId: "10001" }];
  const fixture = browser(t, httpError(503), savedReturns(references), lost, httpError(502), session());
  fixture.storage.set(savedKey, JSON.stringify(savedMessage));
  await fixture.client.restore();
  assert.equal(fixture.view.phase, "disconnected");
  assert.equal(fixture.view.chat, undefined);
  assert.deepEqual(fixture.view.returnReferences, references);
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", "GET /api/chat/returns"]);
  await fixture.client.retry();
  assert.equal(fixture.view.phase, "disconnected");
  assert.equal(fixture.view.chat, undefined);
  assert.deepEqual(fixture.view.returnReferences, references);
  await fixture.client.retry();
  assert.equal(fixture.view.chat.id, "c1");
  assert.equal(fixture.view.phase, "pending");
  assert.equal(fixture.view.pendingText, savedMessage.text);
  assert.deepEqual(fixture.paths.slice(2), [getSession, getReturns, getSession]);
});

test("standalone return cards stay in the same sidebar slot throughout a chat retry outage", async t => {
  const references = [{ actionId: crypto.randomUUID(), orderId: "10001" }];
  const sessionResponse = Promise.withResolvers();
  const fixture = browser(t, httpError(503), savedReturns(references), () => sessionResponse.promise, httpError(502));
  t.after(() => { delete globalThis.shoppingSidebarView; });
  const sidebar = () => {
    globalThis.shoppingSidebarView = fixture.view;
    return renderToStaticMarkup(createElement(AgentSidebar));
  };
  await fixture.client.restore();
  assert.match(sidebar(), /aria-label="Order return"/);
  const retrying = fixture.client.retry();
  assert.equal(fixture.view.phase, "restoring");
  assert.match(sidebar(), /aria-label="Order return"/);
  sessionResponse.resolve(httpError(503));
  await retrying;
  assert.equal(fixture.view.phase, "disconnected");
  assert.match(sidebar(), /aria-label="Order return"/);
});

test("saving the first return reference preserves the mounted chat and its draft", async t => {
  const { ReturnStatusProvider } = await import("../components/shopping-return-result.tsx");
  const findProvider = element => {
    if (!element || typeof element !== "object") return;
    if (element.type === ReturnStatusProvider) return element;
    return [element.props?.children].flat().map(findProvider).find(Boolean);
  };
  t.after(() => { delete globalThis.shoppingSidebarView; });
  const chat = new Chat({ id: "c1", messages: [] });
  globalThis.shoppingSidebarView = { chat, phase: "ready", returnSessionId: "c1", returnReferences: [] };
  const before = findProvider(AgentSidebar());
  globalThis.shoppingSidebarView.returnReferences = [{ actionId: crypto.randomUUID(), orderId: "10001" }];
  const after = findProvider(AgentSidebar());
  assert.equal(before.key, after.key);
  assert.equal(before.props.hasReferences, false);
  assert.equal(after.props.hasReferences, true);
  assert.equal(before.props.children.type, after.props.children.type);
  assert.equal(before.props.children.key, after.props.children.key);
  globalThis.shoppingSidebarView.chat = new Chat({ id: "c2", messages: [] });
  assert.notEqual(findProvider(AgentSidebar()).key, after.key);
});

test("retry cannot switch owners when only return discovery identified the session", async t => {
  const references = [{ actionId: crypto.randomUUID(), orderId: "10001" }];
  const foreign = Response.json({ id: "other", returnReferences: [{ actionId: crypto.randomUUID(), orderId: "10002" }] });
  const fixture = browser(t, lost, savedReturns(references), httpError(503), foreign,
    session([], 0, undefined, "other"), httpError(404));
  await fixture.client.restore();
  assert.deepEqual(fixture.view.returnReferences, references);
  await fixture.client.retry();
  assert.equal(fixture.view.phase, "disconnected");
  assert.deepEqual(fixture.view.returnReferences, []);
  await fixture.client.retry();
  assert.equal(fixture.view.phase, "expired");
  assert.equal(fixture.view.chat, undefined);
  assert.deepEqual(fixture.paths.slice(2), [getSession, getReturns, getSession, getReturns]);
});

test("a replay outage keeps known returns and a failed history refresh discovers newly saved returns", async t => {
  const returnReferences = [{ actionId: crypto.randomUUID(), orderId: "10001" }];
  const updated = [...returnReferences, { actionId: crypto.randomUUID(), orderId: "10002" }];
  const history = () => Response.json({ id: "c1", revision: 1, messages: [user], activeTurn: active, returnReferences });
  const fixture = browser(t, history, httpError(500), lost, history, stream(), httpError(504), savedReturns(updated));
  await fixture.client.restore();
  const owner = fixture.view.chat;
  assert.equal(fixture.view.phase, "disconnected");
  assert.deepEqual(fixture.view.returnReferences, returnReferences);
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", replay + 0, getReturns]);
  await fixture.client.retry();
  assert.equal(fixture.view.phase, "disconnected");
  assert.equal(fixture.view.chat, owner);
  assert.deepEqual(fixture.view.returnReferences, updated);
  assert.deepEqual(fixture.paths.slice(3), [getSession, replay + 0, getSession, getReturns]);
});

test("missing parent restoration discovers independent returns without recreating chat", async t => {
  const references = [{ actionId: crypto.randomUUID(), orderId: "10001" }];
  const fixture = browser(t,
    new Response(null, { status: 404 }),
    Response.json({ id: "c1", returnReferences: references }),
    session([], 0, undefined, "new"),
  );
  await fixture.client.restore();
  assert.equal(fixture.view.phase, "expired");
  assert.equal(fixture.view.chat, undefined);
  assert.deepEqual(fixture.view.returnReferences, references);
  await fixture.client.send("Do not repeat this task");
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", "GET /api/chat/returns"]);
  await fixture.client.reset();
  assert.equal(fixture.view.phase, "ready");
  assert.deepEqual(fixture.view.returnReferences, []);
});

test("return discovery failures can retry and never resubmit a saved message", async t => {
  const references = [{ actionId: crypto.randomUUID(), orderId: "10001" }];
  const fixture = browser(t,
    new Response(null, { status: 404 }), new Response(null, { status: 503 }),
    new Response(null, { status: 404 }), Response.json({ id: "c1", returnReferences: references }),
  );
  fixture.storage.set("shopping:pending:c1", JSON.stringify({ id: "pending", text: "Return my order" }));
  await fixture.client.restore();
  assert.equal(fixture.view.phase, "disconnected");
  await fixture.client.retry();
  assert.equal(fixture.view.phase, "expired");
  assert.deepEqual(fixture.view.returnReferences, references);
  assert.ok(fixture.paths.every(path => path !== "POST /api/chat"));
});

test("new chat aborts in-flight return discovery and discards late references", async t => {
  const fetching = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fixture = browser(t,
    new Response(null, { status: 404 }),
    async () => { fetching.resolve(); await release.promise; return Response.json({ id: "c1", returnReferences: [{ actionId: crypto.randomUUID(), orderId: "10001" }] }); },
    session([], 0, undefined, "new"),
  );
  const restoring = fixture.client.restore();
  await fetching.promise;
  await fixture.client.reset();
  release.resolve();
  await restoring;
  assert.equal(fixture.view.phase, "ready");
  assert.deepEqual(fixture.view.returnReferences, []);
  assert.equal(fixture.view.chat.id, "new");
});

test("reset clears discovered returns immediately and a failed reset cannot rediscover the old owner", async t => {
  const references = [{ actionId: crypto.randomUUID(), orderId: "10001" }];
  const fetching = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fixture = browser(t, lost, savedReturns(references), httpError(503),
    ({ signal }) => { fetching.resolve(signal); return release.promise; },
    httpError(404), session([], 0, undefined, "new"));
  await fixture.client.restore();
  assert.deepEqual(fixture.view.returnReferences, references);
  const retrying = fixture.client.retry();
  const signal = await fetching.promise;
  const resetting = fixture.client.reset();
  assert.equal(signal.aborted, true);
  assert.deepEqual(fixture.view.returnReferences, []);
  await resetting;
  release.resolve(savedReturns(references));
  await retrying;
  assert.equal(fixture.view.phase, "reset-error");
  assert.deepEqual(fixture.view.returnReferences, []);
  await fixture.client.reset();
  assert.equal(fixture.view.chat.id, "new");
  assert.deepEqual(fixture.view.returnReferences, []);
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", "GET /api/chat/returns", getSession, getReturns,
    "POST /api/chat/session", "POST /api/chat/session"]);
});


test("return discovery cannot replace a known conversation with another cookie owner's references", async t => {
  const fixture = browser(t,
    session(), new Response(null, { status: 404 }),
    Response.json({ id: "other", returnReferences: [{ actionId: crypto.randomUUID(), orderId: "10001" }] }),
  );
  await fixture.client.restore();
  await fixture.client.send("Find mugs");
  assert.equal(fixture.view.phase, "expired");
  assert.deepEqual(fixture.view.returnReferences, []);
  assert.equal(fixture.paths.at(-1), "GET /api/chat/returns?id=c1");
});


for (const status of [400, 413]) test("submission " + status + " retires its message and discovers returns after a secondary parent 404", async t => {
  const references = [{ actionId: crypto.randomUUID(), orderId: "10001" }];
  const fixture = browser(t,
    session(), new Response(null, { status }), new Response(null, { status: 404 }),
    Response.json({ id: "c1", returnReferences: references }),
  );
  await fixture.client.restore();
  await fixture.client.send("Rejected message");
  assert.equal(fixture.view.phase, "expired");
  assert.deepEqual(fixture.view.returnReferences, references);
  assert.equal(fixture.view.chat.messages.length, 0);
  assert.deepEqual(JSON.parse(fixture.storage.get("shopping:pending:c1")), { terminal: status === 400 ? "invalid" : "full" });
  assert.deepEqual(fixture.paths, ["POST /api/chat/session", "POST /api/chat", getSession, "GET /api/chat/returns?id=c1"]);
  await fixture.client.send("Never resubmit");
  assert.equal(fixture.requests.length, 4);
});
