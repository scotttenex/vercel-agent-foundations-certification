import assert from "node:assert/strict";
import test from "node:test";
import { returnOrderInputSchema, returnTaskSchema } from "../lib/return-contract.ts";

test("order identifiers reject path syntax, personal addresses and control characters before admission", () => {
  for (const orderId of [".", "..", "person@example.invalid", "68301\n", "68\n301", "../68301", "68301/other", "%2e%2e", "68301?x=1"]) {
    assert.equal(returnOrderInputSchema.safeParse({ orderId, reason: "Wrong size" }).success, false, JSON.stringify(orderId));
  }
  assert.equal(returnOrderInputSchema.parse({ orderId: " 68301 ", reason: "Wrong size" }).orderId, "68301");
});

test("public return snapshots reject unexpected private fields instead of stripping them", () => {
  const task = { actionId: crypto.randomUUID(), orderId: "68301", status: "queued", message: "Started" };
  for (const extra of [{ ownerHash: "private" }, { email: "private@example.invalid" }, { effects: {} }]) {
    assert.equal(returnTaskSchema.safeParse({ ...task, ...extra }).success, false);
  }
  for (const extra of [{ email: "private@example.invalid" }, { authorizationId: "private" }]) {
    assert.equal(returnTaskSchema.safeParse({ ...task, refund: { amount: 1200, currency: "USD", ...extra } }).success, false);
  }
});
