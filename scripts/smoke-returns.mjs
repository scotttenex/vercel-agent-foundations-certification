import assert from "node:assert/strict";
import { returnTaskSchema } from "../lib/return-contract.ts";
import { checkStream, createShoppingSmokeClient, runSmoke } from "./shopping-smoke-client.mjs";

const terminal = new Set(["filed", "failed", "outcome_unknown"]);

export async function checkReturn({ base, orderId, expected = "filed", background = false } = {}) {
  assert.ok(orderId, "Set RETURN_SMOKE_ORDER_ID to an assigned demo order.");
  const client = await createShoppingSmokeClient({ base });
  const other = await createShoppingSmokeClient({ base });
  const reason = "The item does not fit as expected.";
  const answer = await client.send(`Please return my entire order ${orderId} because ${reason} Use returnOrder exactly once with that order ID and reason, then acknowledge the request.`);
  const part = answer.parts.find(p => p.type === "tool-returnOrder" && p.state === "output-available");
  assert.ok(part, "A real return tool result is required.");
  const initial = returnTaskSchema.parse(part.output);
  assert.equal(initial.orderId, orderId);
  assert.ok(!("ownerHash" in part.output || "email" in part.output || "effects" in part.output));

  const path = `/api/chat/returns/${encodeURIComponent(initial.actionId)}`;
  for (const request of [other.request(path), client.request(path, { credentials: "omit" }), client.request(path, { headers: { origin: "https://unrelated.example" } })]) {
    const response = await request;
    assert.ok([403, 404].includes(response.status), "Return status must require the owner and same origin.");
    await response.body?.cancel();
  }
  async function status() {
    const response = await client.request(path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/);
    const raw = await response.json();
    assert.ok(!("ownerHash" in raw || "email" in raw || "effects" in raw));
    const task = returnTaskSchema.parse(raw);
    assert.equal(task.actionId, initial.actionId);
    assert.equal(task.orderId, orderId);
    return task;
  }
  if (background) assert.ok(!terminal.has((await status()).status), "The chat must acknowledge before slow processing completes.");

  // Replaying the exact original submission must retain the chat run and action.
  const duplicate = await client.post({ id: client.initial.id, expectedRevision: 0, message: client.chat.messages[0] });
  assert.equal(checkStream(duplicate), client.runs[0]);
  await duplicate.body.cancel();

  const restored = await client.load();
  const saved = restored.messages.flatMap(m => m.parts).find(p => p.type === "tool-returnOrder" && p.state === "output-available");
  assert.equal(saved.output.actionId, initial.actionId);
  await client.send("While that processes, tell me briefly how you can help me find store products. Do not start another return.");

  const deadline = Date.now() + 150_000;
  let task = await status();
  while (!terminal.has(task.status) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    task = await status();
  }
  assert.equal(task.status, expected);
  if (expected === "filed") {
    assert.ok(task.returnId);
    assert.ok(task.refund && task.refund.amount >= 0);
    assert.equal(task.notification, "simulated");
  }
  assert.equal((await status()).actionId, initial.actionId);
  assert.equal(client.runs.length, 2, "The background task must permit a second shopping turn.");
  return { client, task, path };
}

if (import.meta.main) {
  await runSmoke("Shopping returns", async () => {
    await checkReturn({ orderId: process.env.RETURN_SMOKE_ORDER_ID, background: true });
    console.log("Passed background return, a second shopping turn, duplicate submission, canonical reload and owner-only current status.");
  });
}
