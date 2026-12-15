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
const first = await send("Use getInventoryStock to show exactly two low-stock products, limit 2, page 1. Give their names and current stock; do not calculate anything.");
const inventory = first.parts.find(part => part.type === "tool-getInventoryStock" && part.state === "output-available");
assert.ok(inventory, "The answer must contain an actual inventory lookup.");
assert.ok(!inventory.output.error, "The inventory read must succeed.");
assert.ok(inventory.output.data.length > 0, "The smoke needs at least one real low-stock record.");
const product = inventory.output.data[0].product;
const followup = await send("Use the product ID of the first result from your last inventory lookup to get its current product details. Give its name.");
const details = followup.parts.find(part => part.type === "tool-getProductDetails" && part.state === "output-available");
assert.equal(details?.output.product?.id, product.id, "Follow-up must retain the actual product identity.");
const operations = await send("Fetch support tickets with limit 1, returns history with limit 1, and sales analytics using their default date windows. Use all three tools. Report only their returned counts; do not compute anything.");
for (const name of ["getSupportTickets", "getReturnsHistory", "getSalesAnalytics"]) {
  const result = operations.parts.find(part => part.type === `tool-${name}` && part.state === "output-available");
  assert.ok(result && !result.output.error && result.output.meta, `${name} must return validated live records and metadata.`);
}
const unauthenticated = await fetch(new URL(`/api/admin/chat/session?id=${session.id}`, base), { headers: { origin: base } });
assert.equal(unauthenticated.status, 401);
const forged = await fetch(new URL(`/api/admin/chat/session?id=${session.id}`, base), { headers: { origin: base, cookie: `admin_auth=${"f".repeat(64)}` } });
assert.equal(forged.status, 401);
assert.equal(new Set(runs).size, 3);
console.log(JSON.stringify({ passed: true, runs: runs.length, realInventory: true, followupVerified: true, allBackOfficeTools: true, unauthorizedDenied: true }));
