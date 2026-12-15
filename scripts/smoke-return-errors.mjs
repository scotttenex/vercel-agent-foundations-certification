// Stop the normal dev server first. This runs real durable steps against a local store fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { checkReturn } from "./smoke-returns.mjs";
import { runSmoke } from "./shopping-smoke-client.mjs";

const marker = "return-fixture-private-detail";
const calls = new Map();
const count = id => calls.get(id) ?? { order: 0, authorization: 0, filing: 0 };
const order = id => ({ id, status: id === "92003" ? "paid" : "fulfilled", items: [{ productId: "fixture-mug", quantity: 1, unitPrice: 1000, lineTotal: 1000 }], subtotal: 1000, tax: 0, total: 1000, currency: "USD", email: "private-fixture@example.invalid", createdAt: new Date().toISOString() });
const fixture = createServer(async (request, response) => {
  const path = new URL(request.url, "http://localhost").pathname;
  let body;
  try {
    const parts = [];
    for await (const part of request) parts.push(part);
    body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
  } catch { response.writeHead(400).end(); return; }
  const id = path.startsWith("/api/orders/") ? decodeURIComponent(path.split("/").at(-1)) : body?.orderId;
  const counts = count(id);
  calls.set(id, counts);
  const json = (status, value) => {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(value));
  };
  if (path.startsWith("/api/orders/") && request.method === "GET") {
    counts.order++;
    if (id === "92004") json(404, { success: false, error: { code: "ORDER_NOT_FOUND", message: marker } });
    else json(200, { success: true, data: order(id) });
  } else if (path === "/api/refunds/preauthorize" && request.method === "POST") {
    counts.authorization++;
    if (id === "92005") { response.destroy(); return; }
    if (id === "92001") await new Promise(resolve => setTimeout(resolve, 20_000));
    json(201, { success: true, data: { id: `auth-${id}`, orderId: id, amount: 1000, currency: "USD", status: "authorized", createdAt: new Date().toISOString() } });
  } else if (path === "/api/returns" && request.method === "POST") {
    counts.filing++;
    if (id === "92001" && counts.filing < 3) {
      json(503, { success: false, error: { code: "RETURN_TEMPORARILY_UNAVAILABLE", message: marker } });
    } else if (id === "92002") {
      // The remote service accepted the write; its response was lost.
      response.destroy();
    } else {
      json(201, { success: true, data: { id: `ret-${id}`, orderId: id, items: body.items, reason: body.reason, status: "pending", decision: null, refundAmount: null, callback: null, scheduledFireAt: new Date().toISOString(), notes: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), processedAt: null } });
    }
  } else json(404, { success: false, error: { code: "NOT_FOUND", message: marker } });
});

await runSmoke("Return failures", async () => {
  const port = Number(process.env.SHOPPING_FIXTURE_PORT ?? 3100);
  const probe = createServer();
  probe.listen(port, "127.0.0.1");
  await once(probe, "listening");
  await new Promise(resolve => probe.close(resolve));
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, PORT: String(port), WORKFLOW_LOCAL_BASE_URL: base, WORKFLOW_LOCAL_RECOVER_ACTIVE_RUNS: "0", SHOPPING_REDIS_NAMESPACE: `returns-${crypto.randomUUID()}`, API_BASE_URL: `http://127.0.0.1:${fixture.address().port}/api`, BYPASS_SECRET: marker, WORKFLOW_TEST_FAIL_ONCE: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  server.stdout.on("data", chunk => { logs = (logs + chunk).slice(-2_000_000); });
  server.stderr.on("data", chunk => { logs = (logs + chunk).slice(-2_000_000); });
  try {
    let ready = false;
    const deadline = AbortSignal.timeout(90_000);
    while (!deadline.aborted) {
      if (server.exitCode !== null || server.signalCode) throw Error("Fixture server exited.");
      try { ready = (await fetch(`${base}/api/chat`, { method: "POST", signal: deadline })).status === 415; } catch {}
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.ok(ready);
    for (const [orderId, expected, authorization, filing] of [
      ["92001", "filed", 1, 3],
      ["92002", "outcome_unknown", 1, 1],
      ["92003", "failed", 0, 0],
      ["92004", "failed", 0, 0],
      ["92005", "outcome_unknown", 1, 0],
    ]) {
      const { client } = await checkReturn({ base, orderId, expected, background: orderId === "92001" });
      assert.deepEqual(count(orderId), { order: 1, authorization, filing });
      const notifications = logs.split("\n").filter(line => line.includes("[returnOrder]") && line.includes(`order ${orderId}`)).length;
      assert.equal(notifications, authorization > 0 ? 1 : 0);
      assert.ok(!JSON.stringify(client.chat.messages).includes(marker));
      assert.ok(!JSON.stringify(client.chat.messages).includes("private-fixture@example.invalid"));
      assert.ok(!logs.includes(marker), "Private upstream details must not reach logs.");
      console.log(`Passed ${orderId}: ${expected}, ${notifications} notification(s), ${authorization} authorization(s), ${filing} filing attempt(s), no private upstream details.`);
    }
  } finally {
    fixture.closeAllConnections();
    fixture.close();
    if (server.exitCode === null && !server.signalCode) {
      const exited = once(server, "exit");
      server.kill("SIGTERM");
      const timeout = setTimeout(() => server.kill("SIGKILL"), 10_000);
      try { await exited; } finally { clearTimeout(timeout); }
    }
  }
});
