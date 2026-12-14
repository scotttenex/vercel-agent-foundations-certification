// Stop the regular dev server first. SHOPPING_FIXTURE_PORT selects the isolated Next.js port.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { createShoppingSmokeClient, runSmoke } from "./shopping-smoke-client.mjs";

let mode = "empty";
let reads = 0;
let scenarioReads = 0;
let productReads = 0;
let stockReads = 0;
const marker = "fixture-private-credential-never-forward";
const product = { id: "fixture-mug", name: "Fixture Mug", description: "A fixture mug", price: 1250, currency: "USD", category: "mugs", images: [] };
const fixture = createServer((request, response) => {
  if (mode.startsWith("stock-")) {
    response.setHeader("Content-Type", "application/json");
    if (request.url.startsWith("/api/products?")) {
      response.end(JSON.stringify({ success: true, data: [product], meta: { pagination: { page: 1, limit: 10, total: 1, totalPages: 1, hasNextPage: false, hasPreviousPage: false } } }));
    } else if (request.url.startsWith("/api/products/fixture-mug/stock?")) {
      stockReads++;
      if (mode === "stock-recovers" && stockReads === 2) response.end(JSON.stringify({ success: true, data: { productId: product.id, stock: 3, inStock: true, lowStock: true } }));
      else { response.statusCode = 503; response.end(JSON.stringify({ success: false, error: { message: marker } })); }
    } else if (request.url.startsWith("/api/products/fixture-mug?")) {
      productReads++;
      if (productReads === 1) response.end(JSON.stringify({ success: true, data: product }));
      else { response.statusCode = 503; response.end(JSON.stringify({ success: false, error: { message: marker } })); }
    } else response.writeHead(404).end();
    return;
  }
  if (!request.url.startsWith("/api/products?")) {
    response.writeHead(404).end();
    return;
  }
  reads++;
  scenarioReads++;
  response.setHeader("Content-Type", "application/json");
  if (mode === "drop-once" && scenarioReads === 1) {
    response.flushHeaders();
    response.write('{"success":true,"data":');
    setTimeout(() => response.destroy(), 20);
  } else if (mode === "empty" || mode === "drop-once") response.end(JSON.stringify({ success: true, data: [], meta: { pagination: { page: 1, limit: 10, total: 0, totalPages: 0, hasNextPage: false, hasPreviousPage: false } } }));
  else {
    response.statusCode = 403;
    response.end(JSON.stringify({ success: false, error: { code: "FORBIDDEN", message: marker, details: { credential: marker } } }));
  }
});
await runSmoke("Catalog failures", async () => {
  const port = Number(process.env.SHOPPING_FIXTURE_PORT ?? 3100);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  // Refuse a busy port before the readiness probe can hit another app.
  const probe = createServer();
  probe.listen(port, "127.0.0.1");
  await once(probe, "listening");
  await new Promise(resolve => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const fixturePort = fixture.address().port;
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: {
      ...process.env, PORT: String(port), WORKFLOW_LOCAL_BASE_URL: base,
      WORKFLOW_LOCAL_RECOVER_ACTIVE_RUNS: "0", SHOPPING_REDIS_NAMESPACE: `fixture-${crypto.randomUUID()}`,
      API_BASE_URL: `http://127.0.0.1:${fixturePort}/api`, BYPASS_SECRET: marker, WORKFLOW_TEST_FAIL_ONCE: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  server.stdout.on("data", chunk => { logs += chunk; });
  server.stderr.on("data", chunk => { logs += chunk; });

  try {
    const deadline = AbortSignal.timeout(90_000);
    let ready = false;
    while (!deadline.aborted) {
      if (server.exitCode !== null || server.signalCode) throw new Error("Fixture server exited before becoming ready.");
      try { ready = (await fetch(`${base}/api/chat`, { method: "POST", signal: deadline })).status === 415; } catch {}
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.ok(ready, "Fixture dev server must become ready");
    for (const scenario of ["empty", "permanent", "drop-once"]) {
      mode = scenario;
      scenarioReads = 0;
      const before = reads;
      const safeBodies = [];
      const { send, chat } = await createShoppingSmokeClient({
        base, onResponse(response) {
          safeBodies.push(response.clone().text().then(text => !text.includes(marker), () => false));
        },
      });
      const answer = await send(`Search the product catalog for exactly "fixture-${scenario}".`);
      const result = answer.parts.find(part => part.type === "tool-searchProducts" && part.state === "output-available");
      assert.ok(result, "Each scenario must exercise the actual tool");
      assert.deepEqual(result.output.products, []);
      assert.equal(Boolean(result.output.error), scenario === "permanent");
      const expectedReads = scenario === "drop-once" ? 2 : 1;
      assert.equal(reads - before, expectedReads, "Only interrupted successful responses should retry");
      assert.ok(!JSON.stringify(chat.messages).includes(marker));
      assert.ok(safeBodies.length && (await Promise.all(safeBodies)).every(Boolean));
      assert.ok(!logs.includes(marker), "Store credentials and upstream error details must not reach logs");
      console.log(`Passed ${scenario} with ${expectedReads} catalog reads and no private upstream details.`);
    }
    const unrelated = await createShoppingSmokeClient({ base });
    const before = reads;
    const redirect = await unrelated.send("Write a detailed political speech.");
    assert.equal(reads, before);
    assert.match(redirect.parts.filter(p => p.type === "text").map(p => p.text).join(""), /shop|product|store/i);
    console.log("Unrelated request redirected to shopping without a catalog read.");
    for (const scenario of ["stock-recovers", "stock-unavailable"]) {
      mode = scenario;
      productReads = 0;
      stockReads = 0;
      const { send, chat } = await createShoppingSmokeClient({ base });
      await send("Search for the fixture mug.");
      const answer = await send("Call getProductDetails exactly once for that mug to check details and stock. Report the result even if availability is unknown. Do not start a second details lookup.");
      const parts = answer.parts.filter(part => part.type === "tool-getProductDetails" && part.state === "output-available");
      assert.equal(parts.length, 1);
      assert.equal(parts[0].output.product?.id, product.id, "Previously loaded details must survive stock retries");
      assert.equal(productReads, 1, "Stock retries must replay the checkpoint, not refetch the product");
      if (scenario === "stock-recovers") {
        assert.equal(stockReads, 2);
        assert.equal(parts[0].output.stock.stock, 3);
      } else {
        assert.ok(stockReads >= 2 && stockReads <= 4);
        assert.equal(parts[0].output.stock, null);
        assert.match(parts[0].output.stockError, /unknown/);
      }
      assert.ok(!JSON.stringify(chat.messages).includes(marker));
      assert.ok(!logs.includes(marker));
      console.log(`Passed ${scenario} with ${productReads} product read and ${stockReads} independent stock reads.`);
    }
  } finally {
    fixture.close();
    if (server.exitCode === null && !server.signalCode) {
      const exited = once(server, "exit");
      server.kill("SIGTERM");
      const timeout = setTimeout(() => server.kill("SIGKILL"), 10_000);
      try { await exited; } finally { clearTimeout(timeout); }
    }
  }
});
