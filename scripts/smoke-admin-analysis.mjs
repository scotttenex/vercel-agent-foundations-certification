import assert from "node:assert/strict";

const base = process.env.SMOKE_BASE_URL ?? "http://localhost:3105";
const password = process.env.ADMIN_PASSWORD;
assert.ok(password, "Set server-only ADMIN_PASSWORD before this smoke.");
let cookie = "";
const request = (path, init = {}) => fetch(new URL(path, base), {
  ...init, redirect: "manual", headers: { origin: base, ...(cookie ? { cookie } : {}), ...init.headers },
});
const decode = value => value.replaceAll("&amp;", "&").replaceAll("&quot;", '"');
const login = await request("/admin/login");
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
const create = await request("/api/admin/chat/session", { method: "POST", headers: json, body: "{}" });
assert.equal(create.status, 200);
let session = await create.json();
const runs = [];
async function send(text) {
  const message = { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] };
  const response = await request("/api/admin/chat", { method: "POST", headers: json, body: JSON.stringify({ id: session.id, expectedRevision: session.revision, message }) });
  assert.equal(response.status, 200);
  runs.push(response.headers.get("x-workflow-run-id"));
  const stream = await response.text();
  assert.ok(!stream.includes(password), "The stream must never expose configuration.");
  for (let attempt = 0; attempt < 40; attempt++) {
    const restored = await request(`/api/admin/chat/session?id=${session.id}`);
    assert.equal(restored.status, 200);
    session = await restored.json();
    if (!session.activeTurn) return session.messages.at(-1);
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
assert.equal(calculation.output.report.helperVersion, "low-stock-top-sellers@1");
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
assert.equal(rateCalculation.output.report.helperVersion, "return-rate@1");
const saved = await send("Please remember this employee reporting preference for future conversations: use ISO weeks. Save it under key certification-reporting.");
const receipt = saved.parts.find(part => part.type === "tool-saveMemory" && part.state === "output-available");
assert.equal(receipt?.output.status, "saved", receipt?.output.message ?? "Expected a checkpointed save.");
const before = session;
const restored = await request(`/api/admin/chat/session?id=${session.id}`);
assert.equal(restored.status, 200);
session = await restored.json();
assert.equal(session.messages.filter(message => message.id === saved.id).length, 1);
assert.equal(session.memory, undefined, "Private preload must not appear in browser history.");
const next = await request("/api/admin/chat/session", { method: "POST", headers: json, body: "{}" });
assert.equal(next.status, 200);
session = await next.json();
assert.notEqual(session.id, before.id);
const recalled = await send("What reporting preference did I ask you to remember? Do not look up store figures or save anything.");
const text = recalled.parts.filter(part => part.type === "text").map(part => part.text).join(" ");
assert.match(text, /ISO\s*weeks/i);
assert.ok(!recalled.parts.some(part => part.type === "tool-saveMemory"), "Recall must preload existing memory.");
console.log(JSON.stringify({passed:true,runs:runs.length,verifiedReports:2,readonlyHistoricalDetails:true,savedRevision:receipt.output.revision,newConversationRecall:true}));
