import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import swc from "next/dist/build/swc/index.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const root = new URL("../", import.meta.url);
const pollingComponent = new URL("../components/admin-command-result.tsx?polling", import.meta.url);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "react" && context.parentURL === pollingComponent.href) {
      const source = `
        export const useState = (...args) => globalThis.operationHooks.useState(...args);
        export const useEffect = (...args) => globalThis.operationHooks.useEffect(...args);
        export const useRef = (...args) => globalThis.operationHooks.useRef(...args);
      `;
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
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
    if (!url.startsWith(root.href) || !new URL(url).pathname.endsWith(".tsx")) return next(url, context);
    const filename = fileURLToPath(url);
    const { code } = swc.transformSync(readFileSync(filename, "utf8"), {
      filename, jsc: { parser: { syntax: "typescript", tsx: true }, transform: { react: { runtime: "automatic" } } },
      module: { type: "es6" },
    });
    return { format: "module", source: code, shortCircuit: true };
  },
});

const { AdminCommandResult, AdminHistoricalAnalysisResult } = await import("../components/admin-command-result.tsx");
const { AdminCommandResult: PollingCommandResult } = await import(pollingComponent);
const { bashOutputSchema } = await import("../lib/admin-sandbox-contract.ts");
const scope = { conversationId: crypto.randomUUID(), assistantId: crypto.randomUUID(), toolCallId: "call-42", access: true, reconnecting: false };
const { assistantId, toolCallId } = scope;
const input = { mode: "script", script: "printf '<script>hello</script>'", description: "Check fetched rows", artifactIds: [] };
const receipt = {
  operationId: "op-1", assistantId, toolCallId, status: "completed", verified: false,
  exitCode: 0, stdout: "<img src=evil>\u001b", stderr: "<unsafe>", truncated: true, durationMs: 720,
};

const { verified: _verified, ...operation } = receipt;
const uncertainOperation = { ...operation, status: "uncertain", exitCode: null };
const lifecycleHeader = "X-Admin-Operation-Lifecycle";
const operationResponse = (operation, lifecycle) => Response.json({ operation }, {
  headers: lifecycle ? { [lifecycleHeader]: lifecycle } : undefined,
});

// Drive the production component's state and effect without adding a DOM dependency.
function mountPollingResult(t, read) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const fetch = t.mock.method(globalThis, "fetch", read);
  const state = [];
  let dependencies, cleanup;
  const advance = async ms => {
    await setImmediate();
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  const unmount = () => {
    cleanup?.();
    cleanup = undefined;
  };
  t.after(unmount);
  return {
    fetch, advance, unmount,
    render(options = {}) {
      let cursor = 0;
      let effect;
      globalThis.operationHooks = {
        useState(initial) {
          const index = cursor++;
          if (!(index in state)) state[index] = initial;
          return [state[index], update => {
            state[index] = typeof update === "function" ? update(state[index]) : update;
          }];
        },
        useEffect(run, next) {
          if (dependencies?.length === next.length && next.every((value, i) => Object.is(value, dependencies[i]))) return;
          dependencies = next;
          effect = run;
        },
      };
      let tree;
      try {
        tree = PollingCommandResult({ kind: "bash", part: { input, state: "input-available" }, active: true, scope, ...options });
      } finally {
        delete globalThis.operationHooks;
      }
      if (effect) {
        unmount();
        cleanup = effect();
      }
      return tree;
    },
  };
}

function findElement(tree, predicate) {
  if (!tree || typeof tree !== "object") return undefined;
  if (predicate(tree)) return tree;
  for (const child of [tree.props?.children].flat(Infinity)) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
}

function button(tree, text) {
  return findElement(tree, node => node.props?.children === text && typeof node.props.onClick === "function");
}

test("a pending uncertain receipt keeps polling past 65 seconds without a manual status action", async t => {
  const mounted = mountPollingResult(t, async () => operationResponse(uncertainOperation, "pending"));
  const props = { part: { input, state: "output-available", output: { ...receipt, status: "uncertain", exitCode: null } } };
  mounted.render(props);
  await mounted.advance(0);

  const tree = mounted.render(props);
  assert.match(renderToStaticMarkup(tree), /Calculation outcome uncertain/);
  assert.ok(!button(tree, "Check status"), "Check status would interrupt the automatic poll");

  for (let count = 2; count <= 22; count++) {
    await mounted.advance(3000);
    assert.equal(mounted.fetch.mock.callCount(), count);
    assert.ok(!button(mounted.render(props), "Check status"));
  }
  await mounted.advance(2000);
  assert.equal(mounted.fetch.mock.callCount(), 22);
  await mounted.advance(1000);
  assert.equal(mounted.fetch.mock.callCount(), 23);
  assert.ok(!button(mounted.render(props), "Check status"));
});

test("terminal absence stops polling and a manual late check can recover a receipt", async t => {
  let result;
  const mounted = mountPollingResult(t, async () => operationResponse(result ?? null, "terminal"));
  mounted.render();
  await mounted.advance(75000);
  assert.equal(mounted.fetch.mock.callCount(), 1);
  const tree = mounted.render();
  assert.match(renderToStaticMarkup(tree), /Calculation outcome uncertain/);
  assert.ok(button(tree, "Check status"), "terminal absence must remain manually repairable");
  result = operation;
  button(tree, "Check status").props.onClick();
  mounted.render();
  await mounted.advance(75000);
  assert.equal(mounted.fetch.mock.callCount(), 2);
  assert.ok(findElement(mounted.render(), node => node.props?.role === "status" && node.props.children === "Calculation completed"));
});

test("active absence continues polling until the canonical lifecycle ends", async t => {
  let lifecycle = "pending";
  const mounted = mountPollingResult(t, async () => operationResponse(null, lifecycle));
  mounted.render();
  await mounted.advance(0);
  for (let tick = 0; tick < 25; tick++) await mounted.advance(3000);
  assert.equal(mounted.fetch.mock.callCount(), 26);
  lifecycle = "terminal";
  await mounted.advance(3000);
  await mounted.advance(75000);
  assert.equal(mounted.fetch.mock.callCount(), 27);
  assert.ok(button(mounted.render(), "Check status"));
});

test("a pending uncertain receipt polls until terminal uncertainty, then checks are one-shot", async t => {
  const answers = ["pending", "terminal", "pending"];
  const mounted = mountPollingResult(t, async () => operationResponse(uncertainOperation, answers.shift()));
  mounted.render();
  await mounted.advance(2999);
  assert.equal(mounted.fetch.mock.callCount(), 1);
  await mounted.advance(1);
  assert.equal(mounted.fetch.mock.callCount(), 2);
  await mounted.advance(65000);
  assert.equal(mounted.fetch.mock.callCount(), 2);

  const tree = mounted.render();
  assert.match(renderToStaticMarkup(tree), /Calculation outcome uncertain/);
  button(tree, "Check status").props.onClick();
  mounted.render();
  await mounted.advance(65000);
  assert.equal(mounted.fetch.mock.callCount(), 3);
  assert.ok(button(mounted.render(), "Check status"));
});

test("legacy queued and running receipts poll every three seconds past a minute, while uncertainty stops", async t => {
  let status = "queued";
  const mounted = mountPollingResult(t, async () => operationResponse({ ...operation, status }));
  mounted.render();
  await mounted.advance(2999);
  assert.equal(mounted.fetch.mock.callCount(), 1);
  for (let count = 2; count <= 23; count++) {
    if (count === 3) status = "running";
    await mounted.advance(count === 2 ? 1 : 3000);
    assert.equal(mounted.fetch.mock.callCount(), count);
  }
  assert.match(renderToStaticMarkup(mounted.render()), /Running calculation/);
  status = "uncertain";
  await mounted.advance(3000);
  await mounted.advance(65000);
  assert.equal(mounted.fetch.mock.callCount(), 24);
  const tree = mounted.render();
  assert.match(renderToStaticMarkup(tree), /Calculation outcome uncertain/);
  status = "running";
  button(tree, "Check status").props.onClick();
  mounted.render();
  await mounted.advance(65000);
  assert.equal(mounted.fetch.mock.callCount(), 25);
  const refreshed = mounted.render();
  assert.match(renderToStaticMarkup(refreshed), /Running calculation/);
  assert.ok(button(refreshed, "Check status"));
});

test("retrying a transient automatic status error re-arms pending polling", async t => {
  let calls = 0;
  const mounted = mountPollingResult(t, async () => ++calls === 2
    ? new Response(null, { status: 503 })
    : operationResponse(uncertainOperation, "pending"));
  mounted.render();
  await mounted.advance(0);
  await mounted.advance(3000);
  const error = mounted.render();
  assert.match(renderToStaticMarkup(error), /Could not check the latest status/);
  button(error, "Retry status check").props.onClick();
  mounted.render();
  await mounted.advance(0);
  assert.equal(calls, 3);
  for (let tick = 0; tick < 22; tick++) await mounted.advance(3000);
  assert.equal(calls, 25);
  assert.doesNotMatch(renderToStaticMarkup(mounted.render()), /Check status/);
});

test("operation reads still reject unexpected body fields and malformed operation data", async t => {
  let body = { operation: uncertainOperation, lifecycle: "terminal" };
  const mounted = mountPollingResult(t, async () => Response.json(body, { headers: { [lifecycleHeader]: "terminal" } }));
  mounted.render();
  await mounted.advance(0);
  const tree = mounted.render();
  assert.match(renderToStaticMarkup(tree), /Could not check the latest status/);
  body = { operation: { ...operation, status: "invalid" } };
  button(tree, "Retry status check").props.onClick();
  mounted.render();
  await mounted.advance(65000);
  assert.match(renderToStaticMarkup(mounted.render()), /Could not check the latest status/);
  assert.equal(mounted.fetch.mock.callCount(), 2);
});

test("unmount clears a pending poll, and logout aborts an in-flight read", async t => {
  let resolve;
  let stall = true;
  const mounted = mountPollingResult(t, async () => stall
    ? new Promise(finish => { resolve = finish; })
    : operationResponse({ ...operation, status: "running" }, "pending"));
  mounted.render();
  const signal = mounted.fetch.mock.calls[0].arguments[1].signal;
  assert.equal(signal.aborted, false);
  mounted.render({ scope: { ...scope, access: false } });
  assert.equal(signal.aborted, true);
  resolve(operationResponse({ ...operation, status: "running" }, "pending"));
  await mounted.advance(3000);
  assert.equal(mounted.fetch.mock.callCount(), 1);

  stall = false;
  const relocatedScope = { ...scope, conversationId: crypto.randomUUID() };
  mounted.render({ scope: relocatedScope });
  await mounted.advance(0);
  mounted.unmount();
  await mounted.advance(3000);
  assert.equal(mounted.fetch.mock.callCount(), 2);
});

test("access errors end polling and only a 401 announces logout", async t => {
  for (const status of [401, 403, 404]) {
    await t.test(`${status}`, async t => {
      const onAccessLost = t.mock.fn();
      const scoped = { scope: { ...scope, onAccessLost } };
      const mounted = mountPollingResult(t, async () => new Response(null, { status }));
      mounted.render(scoped);
      await mounted.advance(0);
      assert.match(renderToStaticMarkup(mounted.render(scoped)), /Access to this operation has ended/);
      assert.equal(onAccessLost.mock.callCount(), status === 401 ? 1 : 0);
      await mounted.advance(65000);
      assert.equal(mounted.fetch.mock.callCount(), 1);
    });
  }
});

function command(part, options = {}) {
  const props = { part: { input, ...part }, kind: "bash", active: false, scope, ...options };
  return renderToStaticMarkup(createElement(AdminCommandResult, props));
}

test("a terminal canonical receipt exposes the calculation disclosure and confines escaped command output", () => {
  const html = command({ state: "output-available", output: receipt });
  assert.match(html, /role="status">Calculation completed/);
  assert.match(html, /Exploratory output/);
  assert.match(html, /Exit code 0 · 0.72 s/);
  assert.match(html, /Command output was truncated/);
  assert.match(html, /<summary[^>]*min-h-11[^>]*>View calculation/);
  assert.match(html, /<pre aria-label="Bash script" tabindex="0"[^>]*overflow-auto/);
  assert.match(html, /&lt;script&gt;hello&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=evil&gt;\\u\{1b\}/);
  assert.match(html, /&lt;unsafe&gt;/);
  assert.doesNotMatch(html, /<script>|<img src=evil|Loading calculation details/);
});

test("preparing, reconnecting, uncertain and failed are distinct before any polling", () => {
  const preparing = command({ state: "input-available" }, { active: true });
  assert.match(preparing, /Preparing calculation/);
  assert.doesNotMatch(preparing, /Running|View calculation|Exit code/);
  const reconnecting = command({ state: "input-available" }, { scope: { ...scope, reconnecting: true } });
  assert.match(reconnecting, /Preparing calculation.*Reconnecting to this conversation/);
  const uncertain = command({ state: "output-available", output: { ...receipt, status: "uncertain", exitCode: null } });
  assert.match(uncertain, /Calculation outcome uncertain.*Exit code unavailable/);
  assert.doesNotMatch(uncertain, /View calculation|Exploratory output|Calculation completed/);
  const failed = command({ state: "output-available", output: { ...receipt, status: "failed", exitCode: 2 } });
  assert.match(failed, /Calculation failed.*Exit code 2.*View calculation/);
  assert.doesNotMatch(failed, /Calculation completed/);
  const mismatched = command({ state: "output-available", output: { ...receipt, assistantId: crypto.randomUUID() } });
  assert.doesNotMatch(mismatched, /Calculation completed|img src=evil/);
});

test("memory announces a scoped save only with a confirmed receipt", () => {
  const memoryInput = { key: "Sales preference", kind: "preference", text: "Show top 5 <products>" };
  const options = { kind: "saveMemory" };
  const saved = { operationId: "op-1", assistantId, toolCallId, status: "saved", revision: 2, key: "Sales preference" };
  const html = command({ state: "output-available", input: memoryInput, output: saved }, options);
  assert.match(html, /Saved to shared memory.*Shared across admin conversations for this store/);
  assert.match(html, /Sales preference.*Revision 2/);
  assert.doesNotMatch(html, /Show top 5|<products>|View calculation|Exit code/);
  assert.match(command({ state: "output-available", input: memoryInput, output: { ...saved, status: "uncertain" } }, options), /Memory save outcome uncertain/);
  assert.doesNotMatch(command({ state: "output-error", input: memoryInput }, options), /Saved to shared memory|Sales preference|Show top 5/);
});

const coverage = { state: "partial", reasons: ["returns_limit_reached"] };
const dateRange = { from: "2026-12-01", to: "2026-12-15" };
const report = {
  schemaVersion: 1, request: { kind: "return-rate" }, helperVersion: "return-rate@1",
  measure: "Return units per unit sold in the reporting window",
  selection: { status: "completed", decision: "approved", timestamp: "createdAt" },
  outcome: "calculated", counts: { ranked: 5 }, sourceCurrency: "EUR", coverage,
  sources: ["sales", "returns"].map(sourceKind => ({ sourceKind, artifactId: `analysis_${"a".repeat(64)}`, digest: "b".repeat(64),
    responseWindow: dateRange, coverage: { ...coverage, fetchedCount: 5 } })),
  rows: [{ productId: "p1", productName: "Lamp", status: "ranked", returnedUnits: 1, soldUnits: 4, percent: 25, salesCurrency: "EUR" }],
  totalRowCount: 5, availableRowCount: 5, shownRowCount: 1,
};

test("verified and historical report cards explain the source dates, ratio, coverage and preview", () => {
  const output = bashOutputSchema.parse({ ...receipt, stdout: "", stderr: "", status: "completed", verified: true, report });
  const html = command({ state: "output-available", input: {
    mode: "report", reportKind: "return-rate", description: "Check returns", artifactIds: ["a", "b"].map(char => `analysis_${char.repeat(64)}`),
  }, output });
  assert.match(html, /Product return rates/);
  assert.match(html, /2026-12-01.*2026-12-15/);
  assert.match(html, /returned units divided by units sold/);
  assert.match(html, /Coverage .*Partial/);
  assert.match(html, /record limit/);
  assert.match(html, /1 shown · 5 report rows.*Lamp.*1 returned units · 4 sold units.*25%/);
  assert.doesNotMatch(html, /Exploratory output|analysis_a/);
  const historical = renderToStaticMarkup(createElement(AdminHistoricalAnalysisResult, {
    output: { operationId: "op-1", assistantId, toolCallId, status: "historical", report, page: 2 },
  }));
  assert.match(historical, /Historical calculation.*Lamp.*25%/);
});

test("historical stock cards show source observations and distinguish the inventory record update", () => {
  const observedAt = "2026-12-16T08:31:00Z";
  const updatedAt = "2026-12-14T11:00:00Z";
  const { selection: _selection, measure: _measure, outcome: _outcome, ...base } = report;
  const stock = {
    ...base, request: { kind: "low-stock-top-sellers", topN: 1 }, helperVersion: "low-stock-top-sellers@1",
    counts: { low_stock: 1 }, totalRowCount: 1, availableRowCount: 1,
    sources: [report.sources[0], { ...report.sources[1], sourceKind: "inventory", responseWindow: null }],
    rows: [{ productId: "p1", productName: "Lamp", rank: 1, soldUnits: 4, status: "low_stock",
      stock: 2, lowStock: true, inStock: true, updatedAt }],
  };
  const renderReport = report => renderToStaticMarkup(createElement(AdminHistoricalAnalysisResult, {
    output: { operationId: "op-1", assistantId, toolCallId, status: "historical", report, page: 1 },
  }));
  const historical = renderReport({ ...stock, sources: stock.sources.map(source => ({ ...source, fetchedAt: observedAt })) });
  assert.match(historical, /Inventory observations for the top 1 products by units sold/);
  assert.match(historical, /Inventory .*Observed <time dateTime="2026-12-16T08:31:00Z">2026-12-16T08:31:00Z/);
  assert.match(historical, /Record updated <time dateTime="2026-12-14T11:00:00Z">2026-12-14T11:00:00Z/);
  assert.doesNotMatch(historical, /current inventory/i);
  const legacy = renderReport(stock);
  assert.match(legacy, /Inventory .*Observation time unavailable/);
  assert.match(legacy, /Record updated/);
});

test("an unavailable historical page explains the size limit", () => {
  const html = renderToStaticMarkup(createElement(AdminHistoricalAnalysisResult, {
    output: { status: "unavailable", message: "A report row exceeds the size limit.", page: 1, nextPage: 2 },
  }));
  assert.match(html, /report row exceeds the size limit/i);
});

test("new historical reports explain a suppressed ranking while old report versions remain readable", () => {
  const { selection: _selection, measure: _measure, outcome: _outcome, ...base } = report;
  const unavailable = {
    ...base, request: { kind: "low-stock-top-sellers", topN: 1 }, helperVersion: "low-stock-top-sellers@2",
    coverage: { state: "partial", reasons: ["conflicting_sales", "sales_ranking_unavailable"] },
    sources: [report.sources[0], { ...report.sources[1], sourceKind: "inventory", responseWindow: null }],
    rows: [], counts: {}, totalRowCount: 0, shownRowCount: 0, availableRowCount: 0,
  };
  const html = renderToStaticMarkup(createElement(AdminHistoricalAnalysisResult, {
    output: { operationId: "op-1", assistantId, toolCallId, status: "historical", report: unavailable, page: 1 },
  }));
  assert.match(html, /ranking is unavailable because sales records conflict/);
  assert.match(html, /0 shown · 0 report rows/);
  assert.doesNotMatch(html, /Sales rank 1/);
});
