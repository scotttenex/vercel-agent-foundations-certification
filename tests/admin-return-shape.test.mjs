import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "./shopping-contract") return { url: new URL("../lib/shopping-contract.ts", import.meta.url).href, shortCircuit: true };
  return next(specifier, context);
} });
const { returnsHistoryOutputSchema } = await import("../lib/admin-contract.ts");

test("a return with no associated order remains a successful historical read", () => {
  const record = {
    id: "return-1", orderId: "10001", callback: null, items: [{ productId: "product-1", quantity: 1 }],
    reason: "Wrong item", status: "pending", scheduledFireAt: "2026-12-15T00:00:00Z",
    decision: null, refundAmount: null, notes: null, createdAt: "2026-12-14T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z", processedAt: null, order: null,
  };
  const meta = { count: 1, from: "2026-12-01", to: "2026-12-15" };
  const result = returnsHistoryOutputSchema.parse({ data: [record], meta });
  assert.deepEqual(result, { data: [record], meta });
  assert.equal(result.data[0].refundAmount, null);
  assert.equal(result.error, undefined);
});
