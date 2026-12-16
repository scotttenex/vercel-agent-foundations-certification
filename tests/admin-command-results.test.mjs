import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import swc from "next/dist/build/swc/index.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const root = new URL("../", import.meta.url);
registerHooks({
  resolve(specifier, context, next) {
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

const { AdminCommandResult, AdminHistoricalAnalysisResult } = await import("../components/admin-command-result.tsx");
const { bashOutputSchema } = await import("../lib/admin-sandbox-contract.ts");
const scope = { conversationId: crypto.randomUUID(), assistantId: crypto.randomUUID(), toolCallId: "call-42", access: true, reconnecting: false };
const { assistantId, toolCallId } = scope;
const input = { mode: "script", script: "printf '<script>hello</script>'", description: "Check fetched rows", artifactIds: [] };
const receipt = {
  operationId: "op-1", assistantId, toolCallId, status: "completed", verified: false,
  exitCode: 0, stdout: "<img src=evil>\u001b", stderr: "<unsafe>", truncated: true, durationMs: 720,
};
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
