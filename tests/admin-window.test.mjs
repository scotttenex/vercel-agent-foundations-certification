import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
const lib = new URL("../lib/", import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith(".") && context.parentURL?.startsWith(lib) && !/\.[a-z]+$/.test(specifier)) {
    return { url: new URL(`${specifier}.ts`, context.parentURL).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { returnsHistoryInputSchema, returnsHistoryOutputSchema, salesAnalyticsInputSchema, salesAnalyticsOutputSchema } = await import("../lib/admin-contract.ts");

test("store tool schemas accept inclusive date-only upper bounds with precise timestamp starts", () => {
  for (const [from, to, valid] of [
    ["2026-12-15T12:00:00Z", "2026-12-15", true],
    ["2026-12-15T23:59:59.999Z", "2026-12-15", true],
    ["2026-12-15T23:59:59.9990001Z", "2026-12-15", false],
    ["2026-12-16T00:59:59.999+01:00", "2026-12-15", true],
    ["2026-12-15T00:00:00.0000002Z", "2026-12-15T01:00:00.0000001+01:00", false],
    ["2026-12-15T00:00:00.0000001Z", "2026-12-15T01:00:00.0000001+01:00", true],
  ]) {
    const range = { from, to };
    for (const schema of [returnsHistoryInputSchema, salesAnalyticsInputSchema]) {
      assert.equal(schema.safeParse(range).success, valid, JSON.stringify(range));
    }
    assert.equal(returnsHistoryOutputSchema.safeParse({ data: [], meta: { ...range, count: 0 } }).success, valid);
    assert.equal(salesAnalyticsOutputSchema.safeParse({ data: [], meta: { ...range, count: 0, days: 1, currency: "USD",
      totals: { unitsSold: 0, ordersCount: 0, revenue: 0 } } }).success, valid);
  }
});
