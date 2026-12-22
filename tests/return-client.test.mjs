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
const { selectReturnReceipt, selectReturnView, watchReturnStatus } = await import("../lib/return-client.ts");
const selectReturnSnapshot = (task, saved) => selectReturnView({ task }, saved).task;
const receipt = Object.freeze({ actionId: crypto.randomUUID(), orderId: "10001", status: "queued", message: "Received" });
const filing = { ...receipt, status: "filing", notification: "simulated", refund: { amount: 1250, currency: "USD" } };
const filed = { ...filing, status: "filed", returnId: "ret-10001" };

test("replayed receipts retain the furthest stage and uncertainty until a definitive result", () => {
  for (const [cached, incoming, expected] of [
    ["queued", "looking_up", "looking_up"],
    ["looking_up", "queued", "looking_up"],
    ["notifying", "looking_up", "notifying"],
    ["authorizing", "notifying", "authorizing"],
    ["filing", "authorizing", "filing"],
    ["authorizing", "filing", "filing"],
    ["outcome_unknown", "filing", "outcome_unknown"],
    ["filing", "outcome_unknown", "outcome_unknown"],
    ["outcome_unknown", "filed", "filed"],
    ["outcome_unknown", "failed", "failed"],
    ["filed", "outcome_unknown", "filed"],
    ["failed", "queued", "failed"],
    ["filed", "failed", "filed"],
    ["failed", "filed", "failed"],
  ]) {
    const saved = Object.freeze({ ...receipt, status: cached, message: `Saved ${cached}` });
    const historical = Object.freeze({ ...receipt, status: incoming, message: `Receipt ${incoming}` });
    const selected = selectReturnReceipt(historical, saved);
    assert.equal(selected.status, expected, `${cached} followed by historical ${incoming}`);
    assert.equal(selected.message, expected === cached ? saved.message : historical.message);
  }
});

test("receipt merges retain confirmed effects without sharing receipt-only metadata", () => {
  const confirmed = Object.freeze({ ...filing, notice: "original_reason_retained", admission: "unconfirmed" });
  const historical = Object.freeze({ ...receipt, status: "authorizing" });
  assert.deepEqual(selectReturnReceipt(historical, confirmed), filing);
  assert.deepEqual(selectReturnReceipt(confirmed, historical), filing);
  const sameStage = { ...confirmed, status: "authorizing" };
  assert.deepEqual(selectReturnReceipt(historical, sameStage), { ...filing, status: "authorizing" });
  assert.deepEqual(selectReturnReceipt(sameStage, historical), { ...filing, status: "authorizing" });
  assert.deepEqual(selectReturnReceipt({ ...receipt, status: "outcome_unknown" }, confirmed), { ...filing, status: "outcome_unknown" });
  assert.deepEqual(selectReturnReceipt({ ...receipt, status: "filed", returnId: "ret-1" }, confirmed), { ...filing, status: "filed", returnId: "ret-1" });
  assert.equal(confirmed.admission, "unconfirmed");
  assert.equal(confirmed.notice, "original_reason_retained");
});

test("historical merges cannot import another action or order's status or effects", () => {
  for (const saved of [{ ...filed, actionId: crypto.randomUUID() }, { ...filed, orderId: "20002" }]) {
    assert.deepEqual(selectReturnReceipt(receipt, saved), receipt);
  }
});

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
    mount(initial = receipt, selectView = view => view) {
      const card = {};
      const views = [];
      const watch = watchReturnStatus(card, initial, view => views.push(selectView(view)));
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

for (const reverse of [false, true]) {
  test(`shared receipts retain a filed reference after ${reverse ? "progress then confirmation" : "confirmation then delayed progress"} and restoration`, async t => {
    const { requests, mount, advance } = browser(t);
    const snapshots = new Map();
    const remember = view => {
      const task = selectReturnSnapshot(view.task, snapshots.get(view.task.actionId));
      if (!view.issue) snapshots.set(task.actionId, task);
      return { ...view, task };
    };
    const first = mount(receipt, remember);
    const second = mount({ ...receipt, notice: "original_reason_retained" }, remember);
    first.visible();
    second.visible();
    requests[0].resolve(Response.json(reverse ? filing : filed));
    await setImmediate();
    requests[1].resolve(Response.json(reverse ? filed : filing));
    await setImmediate();
    assert.equal(snapshots.get(receipt.actionId).returnId, "ret-10001");
    assert.equal(snapshots.get(receipt.actionId).notice, undefined);
    first.stop();
    second.stop();

    const restored = selectReturnSnapshot(receipt, snapshots.get(receipt.actionId));
    assert.deepEqual(restored, filed);
    // A definitive snapshot needs no request, so an outage cannot erase it.
    mount(restored).visible();
    await advance(10000);
    assert.equal(requests.length, 2);
  });
}

test("definitive historical receipts replace cached progress and survive another restoration", () => {
  for (const definitive of [filed, { ...filing, status: "failed", failure: "filing_exhausted" }]) {
    const snapshot = selectReturnSnapshot({ ...definitive, notice: "original_reason_retained", admission: "unconfirmed" }, filing);
    assert.deepEqual(snapshot, definitive);
    assert.deepEqual(selectReturnSnapshot(receipt, snapshot), definitive);
    assert.deepEqual(selectReturnSnapshot({ ...filing, status: "outcome_unknown" }, snapshot), definitive);
  }
});

test("unknown evidence can advance without importing another action or receipt's notice", () => {
  const unknown = { ...filing, status: "outcome_unknown" };
  assert.deepEqual(selectReturnSnapshot(filed, unknown), filed);
  assert.deepEqual(selectReturnSnapshot(filing, { ...filed, actionId: crypto.randomUUID() }), filing);
  assert.deepEqual(selectReturnSnapshot(filing, { ...filed, orderId: "20002" }), filing);
  assert.deepEqual(selectReturnSnapshot({ ...filed, notice: "original_reason_retained", admission: "unconfirmed" }), filed);
});

test("a sibling's definitive confirmation clears stale refresh errors on an unconfirmed receipt", () => {
  const unconfirmed = { ...receipt, notice: "original_reason_retained", admission: "unconfirmed" };
  assert.deepEqual(selectReturnView({ task: unconfirmed, issue: "refresh" }, filed), { task: filed });
  assert.deepEqual(selectReturnView({ task: unconfirmed, issue: "refresh" }, filing), { task: filing, issue: "refresh" });
  assert.deepEqual(selectReturnView({ task: unconfirmed, issue: "unavailable" }, filed), { task: filed, issue: "unavailable" });
  assert.equal(unconfirmed.admission, "unconfirmed");
});

test("a changed reason notice stays with its receipt through polling and restoration", async t => {
  const { requests, mount, advance } = browser(t);
  const notice = "original_reason_retained";
  const conflict = Object.freeze({ ...receipt, notice, admission: "unconfirmed", message: "Original reason kept" });
  const card = mount(conflict);
  card.visible();
  requests[0].resolve(Response.json(filing));
  await setImmediate();
  assert.deepEqual(card.views, [{ task: { ...filing, notice } }]);
  await advance(2000);
  requests[1].resolve(Response.json(filed));
  await setImmediate();
  assert.deepEqual(card.views.at(-1), { task: { ...filed, notice } });
  card.stop();

  const restored = mount(conflict);
  restored.visible();
  requests[2].resolve(Response.json(filed));
  await setImmediate();
  assert.deepEqual(restored.views, [{ task: { ...filed, notice } }]);
  assert.equal(conflict.status, "queued");

  const original = mount(receipt);
  original.visible();
  requests[3].resolve(Response.json({ ...filed, notice }));
  await setImmediate();
  assert.deepEqual(original.views, [{ task: filed }]);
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

for (const status of [404, 410, 503]) {
  test(`a ${status} status read retains cached uncertainty and confirmed effects`, async t => {
    const { requests, mount } = browser(t);
    const unknown = { ...filing, status: "outcome_unknown" };
    const card = mount(selectReturnReceipt(receipt, unknown), view => selectReturnView(view, unknown));
    card.visible();
    requests[0].resolve(new Response(null, { status }));
    await setImmediate();
    assert.deepEqual(card.views, [{ task: unknown, issue: status === 503 ? "refresh" : "unavailable" }]);
  });
}

for (const resolved of [{ ...filing, status: "authorizing" }, filed, { ...filing, status: "failed", failure: "filing_exhausted" }]) {
  test(`a successful status read resolves cached uncertainty to ${resolved.status}`, async t => {
    const { requests, mount } = browser(t);
    let saved = { ...filing, status: "outcome_unknown" };
    const card = mount(selectReturnReceipt(receipt, saved), view => {
      const selected = selectReturnView(view, saved);
      if (!selected.issue) saved = selected.task;
      return selected;
    });
    card.visible();
    requests[0].resolve(Response.json(resolved));
    await setImmediate();
    assert.deepEqual(card.views, [{ task: resolved }]);
    assert.deepEqual(selectReturnReceipt(receipt, saved), resolved);
  });
}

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
