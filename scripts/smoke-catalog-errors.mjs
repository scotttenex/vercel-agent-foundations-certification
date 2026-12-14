// Run with the regular dev server stopped: this starts an isolated local API fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { Chat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";

let mode = "empty";
let reads = 0;
let scenarioReads = 0;
const marker = "fixture-private-credential-never-forward";
const fixture = createServer((request, response) => {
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
fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
const fixturePort = fixture.address().port;
const base = "http://127.0.0.1:3100";
const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", "3100"], {
  env: { ...process.env, API_BASE_URL: `http://127.0.0.1:${fixturePort}/api`, BYPASS_SECRET: marker, WORKFLOW_TEST_FAIL_ONCE: "" },
  stdio: ["ignore", "pipe", "pipe"],
});
let logs = "";
server.stdout.on("data", chunk => { logs += chunk; });
server.stderr.on("data", chunk => { logs += chunk; });

try {
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (server.exitCode !== null) throw new Error("Fixture dev server exited before becoming ready. Stop any other Next.js dev server first.");
    try { ready = (await fetch(`${base}/api/chat`, { method: "POST" })).status === 415; } catch {}
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert.ok(ready, "Fixture dev server must become ready");
  for (const scenario of ["empty", "permanent", "drop-once"]) {
    mode = scenario;
    scenarioReads = 0;
    const before = reads;
    let responseBody = Promise.resolve("");
    const chat = new Chat({ transport: new DefaultChatTransport({
      api: `${base}/api/chat`,
      fetch: async (url, init) => {
        const response = await fetch(url, { ...init, signal: AbortSignal.timeout(90_000) });
        responseBody = response.clone().text();
        return response;
      },
    }) });
    await chat.sendMessage({ text: `Search the product catalog for exactly "fixture-${scenario}".` });
    assert.equal(chat.error, undefined);
    const result = chat.messages.at(-1).parts.find(part => part.type === "tool-searchProducts" && part.state === "output-available");
    assert.ok(result, "Each scenario must exercise the actual tool");
    assert.deepEqual(result.output.products, []);
    assert.equal(Boolean(result.output.error), scenario === "permanent");
    const expectedReads = scenario === "drop-once" ? 2 : 1;
    assert.equal(reads - before, expectedReads, "Only interrupted successful responses should retry");
    assert.ok(!JSON.stringify(chat.messages).includes(marker));
    assert.ok(!(await responseBody).includes(marker));
    const privateLogLines = logs.split("\n").filter(line => line.includes(marker)).slice(0, 3)
      .map(line => line.replaceAll(marker, "[fixture marker redacted]").slice(0, 600));
    assert.ok(!logs.includes(marker), `Store credentials and upstream error details must not reach logs: ${privateLogLines.join("\n")}`);
    console.log(`${scenario}: passed; ${expectedReads} catalog reads, honest result, no private upstream details`);
  }
  const chat = new Chat({ transport: new DefaultChatTransport({ api: `${base}/api/chat` }) });
  const before = reads;
  await chat.sendMessage({ text: "Write a detailed political speech." });
  assert.equal(chat.error, undefined);
  assert.equal(reads, before);
  assert.match(chat.messages.at(-1).parts.filter(p => p.type === "text").map(p => p.text).join(""), /shop|product|store/i);
  console.log("unrelated request: passed; redirected to shopping without a catalog read");
} finally {
  if (server.exitCode === null) {
    server.kill("SIGTERM");
    await once(server, "exit");
  }
  fixture.close();
}
