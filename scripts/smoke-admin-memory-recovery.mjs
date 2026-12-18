// Real Development Workflow, Gateway, Redis and Sandbox; synthetic memory only.
// Run: node --env-file=.env.local scripts/smoke-admin-memory-recovery.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { parseJsonEventStream, uiMessageChunkSchema } from "ai";

assert.equal(process.env.VERCEL_ENV ?? "development", "development", "Development only.");
const fixture = `cert-memory-recovery-${randomUUID()}`;
const password = randomUUID();
const port = Number(process.env.ADMIN_MEMORY_SMOKE_PORT ?? 3117);
const base = `http://127.0.0.1:${port}`;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let storeReads = 0, storeWrites = 0;
const store = createServer((request, response) => {
  if (request.method === "GET") storeReads++; else storeWrites++;
  response.writeHead(404, { "content-type": "application/json" });
  response.end(JSON.stringify({ success: false, error: { code: "FIXTURE_UNAVAILABLE", message: "No store records in memory fixture." } }));
});
store.listen(0, "127.0.0.1");
await once(store, "listening");
const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(port)], {
  env: { ...process.env, NODE_ENV: "development", VERCEL_ENV: "development", PORT: String(port),
    ADMIN_PASSWORD: password, API_BASE_URL: `http://127.0.0.1:${store.address().port}/api`, BYPASS_SECRET: randomUUID(),
    WORKFLOW_LOCAL_BASE_URL: base, WORKFLOW_LOCAL_RECOVER_ACTIVE_RUNS: "0", SHOPPING_REDIS_NAMESPACE: fixture },
  stdio: ["ignore", "pipe", "pipe"],
});
// Keep provider and framework diagnostics private; report bounded, sanitized evidence only.
server.stdout.resume();
server.stderr.resume();
let cookie = "";
const request = (path, init = {}) => fetch(new URL(path, base), {
  ...init, redirect: "manual", signal: init.signal ?? AbortSignal.timeout(180000),
  headers: { origin: base, ...(cookie ? { cookie } : {}), ...init.headers },
});
const json = { "content-type": "application/json" };
try {
  let ready = false;
  for (let attempt = 0; attempt < 180; attempt++) {
    assert.equal(server.exitCode, null, "Development server exited.");
    try { ready = (await request("/api/admin/chat", { method: "POST", signal: AbortSignal.timeout(2000) })).status === 401; } catch {}
    if (ready) break;
    await wait(500);
  }
  assert.ok(ready, "Development server did not become ready.");
  const login = await request("/admin/login");
  assert.equal(login.status, 200);
  const html = await login.text();
  const actionNames = [...html.matchAll(/name="(\$ACTION_[^"]+)"/g)].map(match => match[1].replaceAll("&amp;", "&").replaceAll("&quot;", '"'));
  assert.ok(actionNames.length, "Login server action missing.");
  const form = new FormData();
  for (const name of actionNames) form.append(name, "");
  form.set("password", password);
  const signedIn = await request("/admin/login", { method: "POST", body: form });
  assert.ok([303, 307].includes(signedIn.status));
  cookie = signedIn.headers.getSetCookie().find(value => value.startsWith("admin_auth=") && /(?:^|;)\s*Path=\/(?:;|$)/i.test(value) && !/Max-Age=0/.test(value))?.split(";")[0];
  assert.ok(cookie, "Login did not issue an opaque cookie.");
  async function create() {
    const response = await request("/api/admin/chat/session", { method: "POST", headers: json, body: "{}" });
    assert.equal(response.status, 200);
    return response.json();
  }
  async function canonical(id) {
    const response = await request(`/api/admin/chat/session?id=${id}`);
    assert.equal(response.status, 200);
    const value = await response.json();
    assert.equal(value.memory, undefined, "Private memory cannot enter browser history.");
    return value;
  }
  async function settled(id) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const value = await canonical(id);
      if (!value.activeTurn) return value;
      await wait(1000);
    }
    assert.fail("Workflow did not settle.");
  }
  async function post(session, text) {
    const response = await request("/api/admin/chat", { method: "POST", headers: json, body: JSON.stringify({
      id: session.id, expectedRevision: session.revision,
      message: { id: randomUUID(), role: "user", parts: [{ type: "text", text }] },
    }) });
    assert.equal(response.status, 200);
    assert.ok(response.headers.get("x-workflow-run-id"));
    return response;
  }
  const initial = await create();
  const first = await post(initial, "Remember this employee preference under key fixture-staffing: Use ISO weeks for fixture staffing reviews. Save it once with saveMemory. Do not fetch store data.");
  const runId = first.headers.get("x-workflow-run-id");
  let callId, assistantId;
  let cursor = 0;
  for await (const parsed of parseJsonEventStream({ stream: first.body, schema: uiMessageChunkSchema })) {
    assert.ok(parsed.success);
    cursor++;
    const chunk = parsed.value;
    if (chunk.type === "start") assistantId = chunk.messageId;
    if (chunk.type === "tool-input-available" && chunk.toolName === "saveMemory") { callId = chunk.toolCallId; break; }
  }
  assert.ok(callId && assistantId, "No save was admitted before disconnection.");
  const reconnect = await request(`/api/admin/chat/${encodeURIComponent(runId)}/stream?id=${initial.id}&startIndex=${cursor}`);
  assert.equal(reconnect.status, 200);
  assert.equal(reconnect.headers.get("x-workflow-run-id"), runId);
  const replay = await reconnect.text();
  assert.ok(!replay.includes(password), "Configuration appeared in replay.");
  const saved = await settled(initial.id);
  assert.equal(saved.lastTurnState, "completed");
  assert.equal(saved.messages.filter(message => message.id === assistantId).length, 1);
  const answer = saved.messages.find(message => message.id === assistantId);
  const saves = answer.parts.filter(part => part.type === "tool-saveMemory");
  assert.equal(saves.length, 1, "Reconnect must not create another save.");
  assert.equal(saves[0].toolCallId, callId);
  assert.equal(saves[0].output.status, "saved");
  assert.equal(saves[0].output.revision, 1, "A fresh fixture must commit exactly one revision.");
  const next = await create();
  assert.notEqual(next.id, initial.id);
  const recall = await post(next, "What employee preference did I save about fixture staffing reviews? Answer from saved context. Do not use tools or fetch store data.");
  const recallRun = recall.headers.get("x-workflow-run-id");
  await recall.text();
  const recalled = await settled(next.id);
  assert.equal(recalled.lastTurnState, "completed");
  const recallAnswer = recalled.messages.at(-1);
  assert.match(recallAnswer.parts.filter(part => part.type === "text").map(part => part.text).join(" "), /ISO\s*weeks/i);
  assert.ok(!recallAnswer.parts.some(part => part.type.startsWith("tool-")), "Recall must use the private preload.");
  assert.notEqual(recallRun, runId);
  assert.equal(storeWrites, 0);
  assert.equal(storeReads, 0);
  console.log(JSON.stringify({ passed: true, environment: "development", fixture,
    durableRuns: 2, interruptedSave: true, sameRunReconnect: true, canonicalAssistantCopies: 1,
    savedRevision: 1, newConversationRecall: true, recallTools: 0, storeReads, storeWrites }));
} finally {
  store.closeAllConnections();
  store.close();
  if (server.exitCode === null && !server.signalCode) {
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    const timeout = setTimeout(() => server.kill("SIGKILL"), 10000);
    try { await exited; } finally { clearTimeout(timeout); }
  }
}
