import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { NextRequest, NextResponse } from "next/server.js";

// Exercise the real actions, proxy, request parsing and cookie serialization.
// Only Next's action context, the redirect boundary and Redis REST are local.
const root = new URL("../", import.meta.url);
const stub = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return stub("");
    if (specifier === "next/headers") return stub("export const cookies = async () => globalThis.adminTestCookies");
    if (specifier === "next/navigation") return stub("export function redirect(location) { throw { location } }");
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    if (specifier.startsWith("@/lib/")) return { url: new URL(`${specifier.slice(2)}.ts`, root).href, shortCircuit: true };
    if (context.parentURL?.startsWith(new URL("lib/", root).href) && specifier.startsWith(".")) {
      return { url: new URL(`${specifier}.ts`, context.parentURL).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { loginAction, logoutAction } = await import("../lib/admin-actions.ts");
const { AdminAuthError, requireAdminSession, readAdminIdentity } = await import("../lib/admin-auth.ts");
const { authorizeAdminRequest, revalidateAdminIdentity } = await import("../lib/admin-request.ts");
const { proxy, config } = await import("../proxy.ts");
const day = 86400;
const password = randomUUID();
const records = new Map();
const commands = [];
let response;
let failure;
let onAuthReply;

beforeEach(() => {
  Object.assign(process.env, {
    NODE_ENV: "production", ADMIN_PASSWORD: password, KV_REST_API_URL: "https://redis.invalid",
    KV_REST_API_TOKEN: randomUUID(), VERCEL_ENV: "development",
  });
  delete process.env.SHOPPING_REDIS_NAMESPACE;
  records.clear();
  commands.length = 0;
  failure = undefined;
  onAuthReply = undefined;
  response = new NextResponse();
  globalThis.adminTestCookies = response.cookies;
});

globalThis.fetch = async (url, init) => {
  assert.equal(url, "https://redis.invalid");
  assert.equal(init.method, "POST");
  assert.equal(init.cache, "no-store");
  assert.ok(init.headers.Authorization === `Bearer ${process.env.KV_REST_API_TOKEN}`);
  const command = JSON.parse(init.body);
  commands.push(command);
  if (failure) return failure();
  const [op, key, value, mode, deadline] = command;
  if (op === "SET") {
    assert.equal(mode, "PXAT");
    records.set(key, { value, expiresAt: Number(deadline) });
    return Response.json({ result: "OK" });
  }
  if (op === "EVAL") {
    assert.match(key, /redis\.call\(['"]GET['"], KEYS\[1\]\)/);
    assert.equal(value, "1");
    const result = records.get(mode)?.value ?? null;
    await onAuthReply?.();
    return Response.json({ result });
  }
  if (op === "DEL") return Response.json({ result: Number(records.delete(key)) });
  assert.fail("Unexpected Redis command");
};

function request(path, token, method = "GET") {
  const headers = token ? { cookie: `other=1; admin_auth=${token}; unrelated=2` } : {};
  return new NextRequest(new URL(path, "https://shop.invalid"), { headers, method });
}

function form(value) {
  const data = new FormData();
  if (value !== undefined) data.set("password", value);
  return data;
}

const authError = status => error => error instanceof AdminAuthError && error.status === status;
const redirected = location => error => error.location === location;

async function login() {
  await assert.rejects(loginAction(form(password)), redirected("/admin"));
  return response.cookies.get("admin_auth").value;
}

function assertLegacyRemoval(result) {
  const cookies = result.headers.getSetCookie();
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], /^admin_auth=;/);
  assert.match(cookies[0], /Path=\/admin(?:;|$)/i);
  assert.match(cookies[0], /Max-Age=0/i);
  // A middleware cookie override would mask the incoming token during logout.
  assert.equal(result.headers.has("x-middleware-set-cookie"), false);
}

test("login issues a fresh root cookie, stores only the token hash and never slides the deadline", async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const loginProxy = await proxy(request("/admin/login", password, "POST"));
  assertLegacyRemoval(loginProxy);
  const token = await login();
  const cookie = response.cookies.get("admin_auth");
  assert.ok(/^[a-f0-9]{64}$/.test(token) && token !== password);
  assert.equal(cookie.path, "/");
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.sameSite, "lax");
  assert.equal(cookie.secure, true);
  assert.equal(cookie.maxAge, day);
  const expiresAt = now + day * 1000;
  assert.equal([...records.values()][0].expiresAt, expiresAt);
  const session = await requireAdminSession();
  assert.deepEqual(Object.keys(session).sort(), ["expiresAt", "id", "ownerHash", "verifiedAt"]);
  assert.equal(session.expiresAt, expiresAt);
  assert.ok(session.ownerHash === createHash("sha256").update(token).digest("hex"));
  assert.ok(!JSON.stringify(commands).includes(token) && !JSON.stringify(commands).includes(password));
  t.mock.timers.tick(day * 1000 - 1);
  const apiRequest = new Request(request("/api/admin/chat", token));
  const cookieIdentity = await requireAdminSession(apiRequest);
  const durableIdentity = await readAdminIdentity(session.id, session.ownerHash);
  assert.deepEqual({ ...cookieIdentity, verifiedAt: session.verifiedAt }, session);
  assert.deepEqual(durableIdentity, cookieIdentity);
  assert.equal(cookieIdentity.verifiedAt, Date.now());
  assert.equal(commands.filter(([op]) => op === "SET").length, 1);
  t.mock.timers.tick(1);
  // Even a stale Redis record cannot extend the session.
  await assert.rejects(requireAdminSession(apiRequest), authError(401));
  await assert.rejects(readAdminIdentity(session.id, session.ownerHash), authError(401));
  process.env.NODE_ENV = "development";
  assert.ok(await login() !== token);
  assert.equal(response.cookies.get("admin_auth").secure, false);
});

test("removing password configuration fails existing identities closed while logout can still revoke them", async () => {
  const token = await login();
  const identity = await requireAdminSession();
  delete process.env.ADMIN_PASSWORD;
  const count = commands.length;
  await assert.rejects(requireAdminSession(request("/api/admin/chat", token)), authError(503));
  await assert.rejects(readAdminIdentity(identity.id, identity.ownerHash), authError(503));
  assert.equal(commands.length, count);
  await assert.rejects(logoutAction(), redirected("/admin/login"));
  assert.equal(records.size, 0);
  assert.equal(response.cookies.get("admin_auth").maxAge, 0);
});

test("invalid, oversized and ambiguous form inputs never start a session", async () => {
  const duplicate = form(password);
  duplicate.append("password", "extra");
  for (const input of [null, {}, form(), form(""), form("incorrect"), form(new Blob()), duplicate]) {
    await assert.rejects(loginAction(input), redirected("/admin/login?error=1"));
  }
  process.env.ADMIN_PASSWORD = "x".repeat(4097);
  await assert.rejects(loginAction(form(process.env.ADMIN_PASSWORD)), redirected("/admin/login?error=1"));
  delete process.env.ADMIN_PASSWORD;
  await assert.rejects(loginAction(form(password)), authError(503));
  assert.equal(commands.length, 0);
  assert.equal(response.headers.has("set-cookie"), false);
});

test("missing, legacy, malformed, forged and mismatched identities cannot access admin data", async () => {
  const token = await login();
  const { id, ownerHash } = await requireAdminSession();
  for (const invalid of [undefined, password, "bad", token + "0", randomBytes(32).toString("hex"), ownerHash]) {
    await assert.rejects(requireAdminSession(request("/api/admin/chat", invalid)), authError(401));
  }
  await assert.rejects(readAdminIdentity(randomUUID(), ownerHash), authError(401));
  await assert.rejects(readAdminIdentity(id, randomBytes(32).toString("hex")), authError(401));
  await assert.rejects(readAdminIdentity(undefined, ownerHash), authError(401));
  assert.deepEqual(config.matcher, ["/admin/:path*"]);
  for (const path of ["/admin?private=1", "/admin/orders", "/admin/login-other", "/admin/login/child"]) {
    const denied = await proxy(request(path));
    assert.equal(denied.headers.get("location"), "https://shop.invalid/admin/login");
  }
  assert.equal((await proxy(request("/admin/login"))).headers.get("x-middleware-next"), "1");
  assert.equal((await proxy(request("/admin", token))).headers.get("x-middleware-next"), "1");
});

test("sessions are isolated by deployment environment and preview branch", async () => {
  process.env.VERCEL_ENV = "preview";
  process.env.VERCEL_GIT_COMMIT_REF = "one";
  await login();
  const identity = await requireAdminSession();
  process.env.VERCEL_GIT_COMMIT_REF = "two";
  await assert.rejects(requireAdminSession(), authError(401));
  process.env.VERCEL_ENV = "production";
  await assert.rejects(readAdminIdentity(identity.id, identity.ownerHash), authError(401));
});

test("signing in again revokes the replaced token only after credentials pass", async () => {
  const original = await login();
  const { id, ownerHash } = await requireAdminSession();
  await assert.rejects(loginAction(form("incorrect")), redirected("/admin/login?error=1"));
  await readAdminIdentity(id, ownerHash);
  const replacement = await login();
  assert.ok(replacement !== original);
  assert.equal(records.size, 1);
  await assert.rejects(requireAdminSession(request("/admin", original)), authError(401));
  await assert.rejects(readAdminIdentity(id, ownerHash), authError(401));
  await requireAdminSession(request("/admin", replacement));
});

test("logout revokes the session before clearing cookies, including for durable reads", async () => {
  const token = await login();
  const { id, ownerHash } = await requireAdminSession();
  assertLegacyRemoval(await proxy(request("/admin", token, "POST")));
  failure = () => Response.json({ error: "unavailable" });
  await assert.rejects(logoutAction(), authError(503));
  assert.ok(response.cookies.get("admin_auth").value === token);
  assert.equal(records.size, 1);
  failure = undefined;
  await assert.rejects(logoutAction(), redirected("/admin/login"));
  const cleared = response.cookies.get("admin_auth");
  assert.equal(cleared.path, "/");
  assert.equal(cleared.maxAge, 0);
  assert.equal(records.size, 0);
  await assert.rejects(requireAdminSession(request("/api/admin/chat", token)), authError(401));
  await assert.rejects(readAdminIdentity(id, ownerHash), authError(401));
});

for (const boundary of ["server cookie", "initial HTTP request", "proxy"]) {
  test(`a delayed positive Redis reply cannot authorize the ${boundary} after logout`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const token = await login();
    const captured = Promise.withResolvers();
    const release = Promise.withResolvers();
    onAuthReply = () => { captured.resolve(); return release.promise; };
    const pending = boundary === "proxy" ? proxy(request("/admin", token))
      : boundary === "initial HTTP request" ? authorizeAdminRequest(request("/api/admin/chat", token))
      : requireAdminSession();
    await captured.promise;
    await assert.rejects(logoutAction(), redirected("/admin/login"));
    t.mock.timers.tick(6001);
    release.resolve();
    if (boundary === "proxy") {
      const denied = await pending;
      assert.equal(denied.status, 307);
      assert.equal(denied.headers.get("location"), "https://shop.invalid/admin/login");
    } else {
      await assert.rejects(pending, authError(401));
    }
    assert.deepEqual(commands.map(([op]) => op), ["SET", "EVAL", "DEL", "EVAL"]);
  });
}

test("a 5000ms positive requires one new lookup and a 4999ms reply is fresh", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await login();
  const owner = await requireAdminSession();
  let reads = 0;
  onAuthReply = () => t.mock.timers.tick(++reads === 1 ? 5000 : 4999);
  const refreshed = await revalidateAdminIdentity(owner);
  assert.deepEqual({ ...refreshed, verifiedAt: owner.verifiedAt }, owner);
  assert.equal(refreshed.verifiedAt, Date.now() - 4999);
  assert.equal(reads, 2);
});

test("two stale positive identity replies fail closed with a bounded 503", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await login();
  const owner = await requireAdminSession();
  let reads = 0;
  onAuthReply = () => { reads++; t.mock.timers.tick(6001); };
  await assert.rejects(readAdminIdentity(owner.id, owner.ownerHash), authError(503));
  assert.equal(reads, 2);
});

test("delayed mismatches, expired sessions and revocations return 401 without retry", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await login();
  const { id, ownerHash, expiresAt } = await requireAdminSession();
  let reads = 0;
  onAuthReply = () => { reads++; t.mock.timers.tick(6001); };
  await assert.rejects(readAdminIdentity(randomUUID(), ownerHash), authError(401));
  t.mock.timers.tick(expiresAt - Date.now() - 1);
  await assert.rejects(readAdminIdentity(id, ownerHash), authError(401));
  records.clear();
  await assert.rejects(readAdminIdentity(id, ownerHash), authError(401));
  assert.equal(reads, 3);
});

test("Redis errors fail closed without redirecting, setting cookies or exposing diagnostics", async () => {
  for (const outage of [
    () => { throw new Error(password); },
    () => new Response(password, { status: 503 }),
    () => Response.json({ error: password }),
    () => Response.json({}),
    () => Response.json({ result: "malformed" }),
  ]) {
    failure = outage;
    await assert.rejects(loginAction(form(password)), authError(503));
    assert.equal(response.headers.has("set-cookie"), false);
    const req = request("/admin", randomBytes(32).toString("hex"));
    await assert.rejects(requireAdminSession(req), error => authError(503)(error) && !error.message.includes(password));
    const result = await proxy(req);
    assert.equal(result.status, 503);
    assert.equal(result.headers.has("location"), false);
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.ok(!(await result.text()).includes(password));
  }
  delete process.env.KV_REST_API_TOKEN;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  const count = commands.length;
  await assert.rejects(loginAction(form(password)), authError(503));
  assert.equal(commands.length, count);
});
