import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/lib/")) {
      return { url: new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { watchReturnStatus } = await import("../lib/return-client.ts");
const receipt = Object.freeze({ actionId: crypto.randomUUID(), orderId: "10001", status: "queued", message: "Received" });
const filing = { ...receipt, status: "filing", notification: "simulated", refund: { amount: 1250, currency: "USD" } };
const filed = { ...filing, status: "filed", returnId: "ret-10001" };

function browser(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests = [];
  t.mock.method(globalThis, "fetch", (url, init) => {
    const response = Promise.withResolvers();
    requests.push({ url, init, ...response });
    return response.promise;
  });
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  const intersections = new Map();
  globalThis.IntersectionObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(card) { this.card = card; intersections.set(card, this.callback); }
    disconnect() { intersections.delete(this.card); }
  };
  const watches = [];
  t.after(() => {
    for (const watch of watches) watch.stop();
    delete globalThis.document;
    delete globalThis.IntersectionObserver;
    for (const { url, init } of requests) {
      assert.match(url, /^\/api\/chat\/returns\/[a-f0-9-]+$/);
      assert.equal(init.method, "GET");
      assert.equal(init.cache, "no-store");
      assert.equal(init.body, undefined);
      assert.equal(init.credentials, undefined);
      assert.equal(init.headers, undefined);
    }
  });
  return {
    requests,
    mount(initial = receipt) {
      const card = {};
      const views = [];
      const watch = watchReturnStatus(card, initial, view => views.push(view));
      watches.push(watch);
      return { ...watch, views, visible: (show = true) => intersections.get(card)?.([{ intersectionRatio: show ? 1 : 0 }]) };
    },
    hidden(value) {
      document.hidden = value;
      document.dispatchEvent(new Event("visibilitychange"));
    },
    async advance(ms) {
      t.mock.timers.tick(ms);
      await setImmediate();
    },
  };
}

test("a restored receipt refreshes immediately, polls serially and leaves chat history untouched", async t => {
  const { requests, mount, advance } = browser(t);
  const card = mount();
  assert.equal(requests.length, 0);
  card.visible();
  assert.equal(requests[0].url, `/api/chat/returns/${receipt.actionId}`);
  card.visible();
  await card.refresh();
  await advance(5000);
  assert.equal(requests.length, 1);
  requests[0].resolve(Response.json(filing));
  await setImmediate();
  assert.deepEqual(card.views, [{ task: filing }]);
  await advance(1999);
  assert.equal(requests.length, 1);
  await advance(1);
  requests[1].resolve(Response.json(filed));
  await setImmediate();
  assert.deepEqual(card.views.at(-1), { task: filed });
  await advance(30000);
  assert.equal(requests.length, 2);
  card.stop();

  const restored = mount(receipt);
  restored.visible();
  requests[2].resolve(Response.json(filed));
  await setImmediate();
  assert.deepEqual(restored.views, [{ task: filed }]);
  assert.equal(receipt.status, "queued");
});

test("invalid, unrelated and failed reads keep confirmed progress until a successful status retry", async t => {
  const { requests, mount, advance } = browser(t);
  const card = mount();
  card.visible();
  requests[0].resolve(Response.json(filing));
  await setImmediate();
  for (const response of [
    Response.json({ ...filed, actionId: crypto.randomUUID() }),
    Response.json({ ...filed, orderId: "20002" }),
    Response.json({ ...filed, refund: { amount: "1250", currency: "USD" } }),
    new Response("invalid JSON"),
    Response.json({ ...filed, message: "private upstream error" }, { status: 503 }),
  ]) {
    const retry = card.refresh();
    requests.at(-1).resolve(response);
    await retry;
    assert.deepEqual(card.views.at(-1), { task: filing, issue: "refresh" });
  }
  await advance(5000);
  assert.equal(requests.length, 7);
  requests.at(-1).resolve(Response.json(filed));
  await setImmediate();
  assert.deepEqual(card.views.at(-1), { task: filed });
});

test("a timed out read is aborted and can be rechecked without a second polling loop", async t => {
  const { requests, mount, advance } = browser(t);
  const card = mount();
  card.visible();
  const { signal } = requests[0].init;
  signal.addEventListener("abort", () => requests[0].reject(signal.reason));
  await advance(8000);
  assert.equal(signal.aborted, true);
  assert.deepEqual(card.views, [{ task: receipt, issue: "refresh" }]);
  const retry = card.refresh();
  await card.refresh();
  await advance(5000);
  assert.equal(requests.length, 2);
  requests[1].resolve(Response.json(filed));
  await retry;
  assert.deepEqual(card.views.at(-1), { task: filed });
});

test("hidden tabs, offscreen cards and action replacement abort reads and discard late results", async t => {
  const { requests, mount, hidden, advance } = browser(t);
  hidden(true);
  const card = mount();
  card.visible();
  assert.equal(requests.length, 0);
  hidden(false);
  hidden(true);
  assert.equal(requests[0].init.signal.aborted, true);
  await advance(30000);
  assert.equal(requests.length, 1);
  hidden(false);
  card.visible(false);
  assert.equal(requests[1].init.signal.aborted, true);
  await advance(30000);
  assert.equal(requests.length, 2);
  card.visible();
  card.stop();
  assert.equal(requests[2].init.signal.aborted, true);
  const other = { ...receipt, actionId: crypto.randomUUID() };
  const replacement = mount(other);
  replacement.visible();
  assert.equal(requests[3].url, `/api/chat/returns/${other.actionId}`);
  for (const request of requests.slice(0, 3)) request.resolve(Response.json(filed));
  requests[3].resolve(Response.json(other));
  await setImmediate();
  assert.deepEqual(card.views, []);
  assert.deepEqual(replacement.views, [{ task: other }]);
  replacement.visible(false);
  await advance(30000);
  assert.equal(requests.length, 4);
});

test("an unknown receipt refreshes on restoration and allows read-only checks after polling stops", async t => {
  const { requests, mount, hidden, advance } = browser(t);
  const unknown = { ...receipt, status: "outcome_unknown" };
  const card = mount(unknown);
  card.visible();
  requests[0].resolve(Response.json(unknown));
  await setImmediate();
  hidden(true);
  hidden(false);
  await advance(30000);
  assert.equal(requests.length, 1);
  const retry = card.refresh();
  requests[1].resolve(Response.json(filed));
  await retry;
  assert.deepEqual(card.views.at(-1), { task: filed });
  await card.refresh();
  assert.equal(requests.length, 2);
  assert.equal(unknown.status, "outcome_unknown");
});

test("definitive terminal and expired results stay stopped even on visibility changes or manual refresh", async t => {
  const { requests, mount, hidden, advance } = browser(t);
  for (const task of [filed, { ...receipt, status: "failed" }, null]) {
    const count = requests.length;
    if (task) mount(task).visible();
    const card = mount();
    card.visible();
    requests[count].resolve(task ? Response.json(task) : new Response(null, { status: 404 }));
    await setImmediate();
    assert.deepEqual(card.views, [task ? { task } : { task: receipt, issue: "unavailable" }]);
    hidden(true);
    hidden(false);
    await card.refresh();
    await advance(30000);
    assert.equal(requests.length, count + 1);
  }
});
