import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";

let base = process.env.SMOKE_BASE_URL ?? "http://localhost:3105";
const review = process.argv.slice(2).includes("--review");
if (review) {
  assert.ok(/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/.test(base),
    "Review requires a local loopback origin.");
  const target = new URL(base);
  assert.ok(target.port && target.port !== "0", "Review requires an explicit nonzero local port.");
  if (target.hostname === "localhost") target.hostname = "127.0.0.1";
  base = target.origin;
  assert.ok(process.env.VERCEL_ENV === undefined || process.env.VERCEL_ENV === "development",
    "Review requires Development.");
  assert.ok(/^cert-review-[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(process.env.SHOPPING_REDIS_NAMESPACE),
    "Review requires an isolated cert-review-<UUID> namespace shared with the local server.");
}
const password = review ? crypto.randomUUID() : process.env.ADMIN_PASSWORD;
assert.ok(password, "Set server-only ADMIN_PASSWORD before this smoke.");
let server;
try {
  if (review) {
    const { hostname, port } = new URL(base);
    const host = hostname === "[::1]" ? "::1" : hostname;
    const probe = createServer();
    probe.listen(Number(port), host);
    await once(probe, "listening");
    await new Promise(resolve => probe.close(resolve));

    // Use a one-time password so a different local app cannot authorize the probe.
    server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", host, "--port", port], {
      env: { ...process.env, NODE_ENV: "development", VERCEL_ENV: "development", PORT: port,
        ADMIN_PASSWORD: password, WORKFLOW_LOCAL_BASE_URL: base, WORKFLOW_LOCAL_RECOVER_ACTIVE_RUNS: "0" },
      stdio: ["ignore", "pipe", "ignore"],
    });
    await new Promise((resolve, reject) => {
      let startup = "";
      const fail = () => {
        clearTimeout(timeout);
        reject(new Error("Owned review server failed to start on the requested port."));
      };
      const timeout = setTimeout(fail, 60000);
      server.once("error", fail);
      server.once("exit", fail);
      function inspect(chunk) {
        startup = (startup + chunk).slice(-8192);
        if (!startup.includes("Ready in ")) return;
        clearTimeout(timeout);
        server.stdout.off("data", inspect);
        server.stdout.resume();
        if (startup.includes(base + "\n") || startup.includes(base + "\r")) resolve();
        else fail();
      }
      server.stdout.on("data", inspect);
    });
  }
  await smoke();
} finally {
  if (server?.pid && server.exitCode === null && !server.signalCode) {
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    const timeout = setTimeout(() => server.kill("SIGKILL"), 10000);
    try { await exited; } finally { clearTimeout(timeout); }
  }
}

async function smoke() {
  let cookie = "";
  const request = (path, init = {}) => {
    if (server) assert.ok(server.exitCode === null && !server.signalCode, "Review server stopped.");
    return fetch(new URL(path, base), {
      ...init, redirect: "manual", headers: { origin: base, ...(cookie ? { cookie } : {}), ...init.headers },
    });
  };
  const decode = value => value.replaceAll("&amp;", "&").replaceAll("&quot;", '"');
  const login = await request("/admin/login", review ? { signal: AbortSignal.timeout(90000) } : {});
  assert.equal(login.status, 200);
  const html = await login.text();
  const names = [...html.matchAll(/name="(\$ACTION_[^"]+)"/g)].map(match => decode(match[1]));
  assert.ok(names.length, "The login form must expose a server action.");
  const form = new FormData();
  for (const name of names) form.append(name, "");
  form.set("password", password);
  const signedIn = await request("/admin/login", { method: "POST", body: form });
  assert.ok([303, 307].includes(signedIn.status), "Login must redirect after success.");
  for (const value of signedIn.headers.getSetCookie()) {
    if (value.startsWith("admin_auth=") && /(?:^|;)\s*Path=\/(?:;|$)/i.test(value) && !/Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(value)) cookie = value.split(";")[0];
  }
  assert.ok(cookie);
  assert.ok(!cookie.includes(password), "The password must not be an authentication cookie.");
  const json = { "content-type": "application/json" };
  async function createSession() {
    const response = await request("/api/admin/chat/session", { method: "POST", headers: json, body: "{}" });
    assert.equal(response.status, 200);
    return response.json();
  }
  let session = await createSession();
  const runs = [];
  async function send(text) {
    const message = { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] };
    const response = await request("/api/admin/chat", { method: "POST", headers: json, body: JSON.stringify({ id: session.id, expectedRevision: session.revision, message }) });
    assert.equal(response.status, 200);
    runs.push(response.headers.get("x-workflow-run-id"));
    const stream = await response.text();
    assert.ok(!stream.includes(password), "The stream must never expose configuration.");
    let assistantId;
    for (const line of stream.split(/\r?\n/)) {
      if (!line.startsWith("data: {")) continue;
      const chunk = JSON.parse(line.slice(6));
      if (chunk.type === "start") {
        assistantId = chunk.messageId;
        break;
      }
    }
    for (let attempt = 0; attempt < 40; attempt++) {
      const restored = await request(`/api/admin/chat/session?id=${session.id}`);
      assert.equal(restored.status, 200);
      session = await restored.json();
      if (!session.activeTurn) {
        assert.equal(session.lastTurnState, "completed", "Expected a completed admin turn.");
        const answer = session.messages.at(-1);
        assert.ok(answer?.role === "assistant" && answer.id && answer.id === assistantId,
          "Expected the final assistant message from this run.");
        return answer;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    assert.fail("The admin workflow did not settle.");
  }
  const from = new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10);
  const to = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const analysis = await send(`For ${from} through ${to} UTC, identify the five best-selling products by units, then show which have low stock now. Fetch sales and all unfiltered inventory with analysis=true, and use bash report mode low-stock-top-sellers with topN 5 and those two current-turn artifact IDs. State the actual report limits.`);
  const calculation = analysis.parts.find(part => part.type === "tool-bash" && part.state === "output-available");
  assert.equal(calculation?.output.status, "completed", calculation?.output.message ?? "Expected a completed Sandbox report.");
  assert.equal(calculation.output.verified, true);
  assert.equal(calculation.output.report.helperVersion, "low-stock-top-sellers@2");
  const statusQuery = new URLSearchParams({ id: session.id, assistantId: analysis.id, toolCallId: calculation.toolCallId, page: "1" });
  const status = await request(`/api/admin/chat/operations?${statusQuery}`);
  assert.equal(status.status, 200);
  const details = await status.json();
  assert.equal(details.operation.status, "completed");
  assert.equal(details.analysis.status, "historical");
  assert.ok(!JSON.stringify(details).includes("sbx_"));
  const rates = await send(`For the same ${from} through ${to} UTC, fetch completed approved returns with limit 500 and sales using analysis=true on both. Use bash report mode return-rate with those two NEW current-turn artifacts. Explain the period proxy and any data limits.`);
  const rateCalculation = rates.parts.find(part => part.type === "tool-bash" && part.state === "output-available");
  assert.equal(rateCalculation?.output.status, "completed", rateCalculation?.output.message ?? "Expected a completed return-rate report.");
  assert.equal(rateCalculation.output.verified, true);
  assert.equal(rateCalculation.output.report.helperVersion, "return-rate@2");
  const saved = await send("Please remember this employee reporting preference for future conversations: use ISO weeks. Save it under key certification-reporting.");
  const receipt = saved.parts.find(part => part.type === "tool-saveMemory" && part.state === "output-available");
  assert.equal(receipt?.output.status, "saved", receipt?.output.message ?? "Expected a checkpointed save.");
  const before = session;
  const restored = await request(`/api/admin/chat/session?id=${session.id}`);
  assert.equal(restored.status, 200);
  session = await restored.json();
  assert.equal(session.messages.filter(message => message.id === saved.id).length, 1);
  assert.equal(session.memory, undefined, "Private preload must not appear in browser history.");
  session = await createSession();
  assert.notEqual(session.id, before.id);
  const recalled = await send("What reporting preference did I ask you to remember? Do not look up store figures or save anything.");
  const text = recalled.parts.filter(part => part.type === "text").map(part => part.text).join(" ");
  assert.match(text, /ISO\s*weeks/i);
  assert.ok(!recalled.parts.some(part => part.type === "tool-saveMemory"), "Recall must preload existing memory.");
  const summary = {
    passed: true, verifiedReports: 2, readonlyHistoricalDetails: true,
    savedRevision: receipt.output.revision, newConversationRecall: true,
  };
  if (review) {
    assert.ok(receipt.output.key === "certification-reporting", "Expected the requested preference key.");
    const prefix = "CERT-REVIEW-CORRECTED";
    const correction = await send(`Please replace the ISO weeks preference under the existing key certification-reporting. Save this corrected employee preference: Begin operational summaries with ${prefix}.`);
    const updated = correction.parts.find(part => part.type === "tool-saveMemory" && part.state === "output-available");
    assert.ok(updated?.output.status === "saved" && updated.output.key === receipt.output.key &&
      updated.output.revision > receipt.output.revision, "Expected a checkpointed correction to the same key.");

    const previousId = session.id;
    session = await createSession();
    assert.ok(session.id !== previousId && session.id !== before.id, "Expected a new conversation.");
    const support = await send(`Give a fresh operational summary of support tickets for ${from} through ${to} UTC using my saved formatting preference. Do not save anything. Call getSupportTickets with analysis=true and limit 500. Then use bash in Sandbox script mode with only that new artifact ID. Use /usr/local/bin/node to read /inputs/<artifactId>.json and count its rows array by priority. Never invent rows or calculate from the preview. Print only a flat JSON object mapping observed priority names to integer counts on stdout ({} for no rows). Explain coverage in your answer.`);
    assert.ok(!support.parts.some(part => part.type === "tool-saveMemory"), "Recall must not write memory.");
    const answer = support.parts.filter(part => part.type === "text").map(part => part.text).join(" ");
    assert.ok(answer.trimStart().startsWith(prefix), "Expected the corrected prefix in a fresh conversation.");
    const preview = support.parts.find(part => part.type === "tool-getSupportTickets" &&
      part.state === "output-available" && part.input.analysis === true &&
      part.output.analysis?.sourceKind === "support" && part.output.analysis.artifactId)?.output;
    assert.ok(preview, "Expected a fresh support artifact.");
    const script = support.parts.find(part => part.type === "tool-bash" && part.state === "output-available" &&
      part.input.mode === "script" && part.input.artifactIds.length === 1 &&
      part.input.artifactIds[0] === preview.analysis.artifactId && part.output.status === "completed");
    assert.ok(script && script.output.verified === false && script.output.exitCode === 0 && !script.output.truncated,
      "Expected a successful exploratory script using the new support artifact.");
    let counts;
    try {
      counts = JSON.parse(script.output.stdout);
    } catch {
      assert.fail("Expected JSON priority counts from the support script.");
    }
    assert.ok(counts && typeof counts === "object" && !Array.isArray(counts) &&
      Object.entries(counts).every(([key, value]) => ["low", "normal", "high", "urgent"].includes(key) &&
        Number.isSafeInteger(value) && value >= 0), "Invalid priority counts.");
    assert.equal(Object.values(counts).reduce((sum, count) => sum + count, 0), preview.analysis.fetchedCount);
    for (const row of preview.data) {
      assert.ok(counts[row.priority] >= preview.data.filter(item => item.priority === row.priority).length,
        "Priority counts must include the observed preview rows.");
    }
    assert.ok(runs.every(id => /^wrun_[a-zA-Z0-9_-]+$/.test(id)), "Expected workflow run IDs.");
    Object.assign(summary, {
      runIds: runs, correctedRevision: updated.output.revision, correctedRecall: true,
      supportScript: true, fetchedCount: preview.analysis.fetchedCount, priorityCounts: counts,
    });
  }
  console.log(JSON.stringify({ ...summary, runs: runs.length }));
}
