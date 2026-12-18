import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

assert.equal(process.env.VERCEL_ENV ?? "development", "development", "Run this smoke only in Development.");
const mode = process.argv[2];
const child = ["recall", "recover-empty", "recover-resume", "parallel-child"].includes(mode);
const fixture = child ? process.argv[3] : `cert-sandbox-${randomUUID()}`;
assert.match(fixture, /^cert-sandbox-[a-f0-9-]{36}$/, "Use a smoke-generated fixture.");
process.env.SHOPPING_REDIS_NAMESPACE = fixture;
const lib = new URL("../lib/", import.meta.url).href;
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (!context.parentURL?.startsWith(lib)) return next(specifier, context);
  if (specifier === "server-only") return { url: "data:text/javascript,", shortCircuit: true };
  if (specifier === "next/headers") return next("next/headers.js", context);
  if (specifier.startsWith("./") && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context);
  return next(specifier, context);
} });
const { getVercelOidcToken } = await import("@vercel/oidc");
const { hash, sessionKey } = await import("../lib/shopping-session.ts");
const { issueAdminToken, revokeAdminToken } = await import("../lib/admin-auth.ts");
const { workspaceNamespace } = await import("../lib/admin-workspace-store.ts");
const { executeAdminBash, loadAdminMemory, saveAdminMemory, stageAdminArtifact, getAdminArtifactHandles, getAnalysisResult, getAdminOperation } =
  await import("../lib/admin-sandbox.ts");
const { prepareAdminAnalysisArtifact } = await import("../lib/admin-analysis.ts");
hooks.deregister();

const token = await issueAdminToken();
const ownerHash = createHash("sha256").update(token).digest("hex");
const redis = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const authKey = `shipshop:admin:auth:${hash(sessionKey(ownerHash))}`;
const lookup = async () => {
  const response = await fetch(redis, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(["EVAL", "return redis.call('GET', KEYS[1])", "1", authKey]),
    signal: AbortSignal.timeout(10_000),
  });
  return (await response.json()).result;
};
const data = await lookup();
assert.ok(data, "Isolated admin authentication fixture missing.");
const authId = JSON.parse(data).id;
const context = () => ({ id: randomUUID(), authId, ownerHash, assistantId: randomUUID(), messageId: randomUUID(), runId: randomUUID() });
const oidc = await getVercelOidcToken();
const claims = JSON.parse(Buffer.from(oidc.split(".")[1], "base64url"));
const ns = workspaceNamespace(claims.project_id);
const nativeFetch = globalThis.fetch;
const observations = [];
let lostStop = false;
let lostCreate = mode === "create-timeout";
let lostResume = false;
let createSends = 0;
let resumeSends = 0;
let lostIntentSends = 0;
let savedLoginRevoked = false;
let injectedStops = 0;
const seenSessions = new Set();
globalThis.fetch = async (request, init) => {
  const url = new URL(request instanceof Request ? request.url : request);
  const response = await nativeFetch(request, init);
  if (url.hostname === "api.vercel.com" && /\/sandboxes/.test(url.pathname)) {
    const session = /\/sessions\/([^/]+)/.exec(url.pathname)?.[1];
    if (session) seenSessions.add(session);
    const create = url.pathname === "/v3/sandboxes" && init?.method === "POST";
    const resume = url.searchParams.get("resume") === "true";
    if (create) createSends++;
    if (resume) resumeSends++;
    if ((lostCreate && create || lostResume && resume) && response.ok) {
      lostIntentSends++;
      lostCreate = false;
      lostResume = false;
      await response.body?.cancel();
      throw new Error("Injected loss after accepted name-based effect.");
    }
    if (lostStop && /\/stop$/.test(url.pathname) && init?.method === "POST" && response.ok) {
      injectedStops++;
      lostStop = false;
      await response.body?.cancel();
      throw new Error("Injected loss after accepted stop.");
    }
    observations.push(`${init?.method ?? "GET"} ${url.pathname.replace(/\/sessions\/[^/]+/, "/sessions/:id").replace(/\/cmd\/[^/]+/, "/cmd/:id")}: ${response.status}`);
  }
  return response;
};

const range = { from: "2026-12-01", to: "2026-12-15" };
const fixtureProduct = { id: "mug-a", name: "Mug A", slug: "mug-a", category: "fixtures" };
const analysisFixtures = [
  { sourceKind: "sales", requestedFilters: range, result: {
    data: [{ productId: "mug-a", product: { ...fixtureProduct, price: 1000 }, unitsSold: 20, ordersCount: 3, revenue: 20000, currency: "USD" }],
    meta: { ...range, count: 1, days: 15, currency: "USD", totals: { unitsSold: 20, ordersCount: 3, revenue: 20000 } },
  } },
  { sourceKind: "returns", requestedFilters: { ...range, status: "completed", decision: "approved" }, result: {
    data: [{ id: "return-a", orderId: "fixture", items: [{ productId: "mug-a", quantity: 2 }],
      status: "completed", decision: "approved", refundAmount: null, callback: "", reason: "", notes: null,
      scheduledFireAt: "2026-12-03T00:00:00Z", createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-03T00:00:00Z",
      processedAt: "2026-12-03T00:00:00Z" }],
    meta: { ...range, count: 1 },
  } },
  { sourceKind: "inventory", requestedFilters: { page: 1, limit: 50 }, result: {
    data: [{ productId: "mug-a", product: fixtureProduct, stock: 3, inStock: true, lowStock: true, updatedAt: "2026-12-16T00:00:00Z" }],
    meta: { pagination: { page: 1, limit: 50, total: 1, totalPages: 1, hasNextPage: false, hasPreviousPage: false } },
  } },
];

async function smokeReports(turn) {
  const handles = {};
  for (const input of analysisFixtures) {
    const toolCallId = `fixture-${input.sourceKind}`;
    const prepared = prepareAdminAnalysisArtifact({ conversationId: turn.id, runId: turn.runId,
      toolCallId, fetchedAt: "2026-12-16T00:00:00Z" }, input);
    assert.ok(prepared, `Prepare ${input.sourceKind} fixture`);
    const staged = await stageAdminArtifact(turn, toolCallId, prepared.artifact);
    assert.ok(staged.artifactId, staged.error);
    handles[input.sourceKind] = staged.artifactId;
  }
  assert.equal((await getAdminArtifactHandles(turn, [handles.sales]))[0].artifactId, handles.sales);
  await assert.rejects(getAdminArtifactHandles(context(), [handles.sales]), /unavailable in this turn/);
  const rate = await executeAdminBash(turn, "rate", {
    mode: "report", description: "Calculate the fixture return rate", reportKind: "return-rate",
    artifactIds: [handles.sales, handles.returns],
  });
  assert.equal(rate.status, "completed", rate.message ?? rate.stderr);
  assert.equal(rate.verified, true);
  assert.equal(rate.report.rows[0].percent, 10);
  const stock = await executeAdminBash(turn, "stock", {
    mode: "report", description: "Find top selling fixture products with low stock", reportKind: "low-stock-top-sellers",
    artifactIds: [handles.sales, handles.inventory],
  });
  assert.equal(stock.status, "completed", stock.message ?? stock.stderr);
  assert.equal(stock.report.rows[0].stock, 3);
  const historical = await getAnalysisResult(turn, { assistantId: turn.assistantId, toolCallId: "rate", productId: "mug-a" });
  assert.equal(historical.status, "historical");
  assert.equal(historical.report.rows[0].percent, 10);
  const selected = await executeAdminBash(turn, "selected", {
    mode: "script", description: "Verify the scoped, read-only inputs", artifactIds: [handles.sales],
    script: `test "$(ls -1 /inputs)" = '${handles.sales}.json' && test ! -w /inputs && test -z "$(ls -A /work)"`,
  });
  assert.equal(selected.status, "completed", selected.message ?? selected.stderr);
  const foreign = await executeAdminBash(context(), "foreign", {
    mode: "script", description: "Verify a foreign run cannot see the artifact", artifactIds: [handles.sales], script: "exit 0",
  });
  assert.equal(foreign.status, "failed");
  assert.match(foreign.message, /unavailable in this turn/);
  console.log(JSON.stringify({ verifiedReturnRate: rate.report.rows[0].percent, verifiedLowStock: stock.report.rows[0].stock,
    historical: true, selectedScope: true, foreignRunDenied: true }));
}

function parallelChild(key) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "parallel-child", fixture, key],
      { stdio: ["ignore", "pipe", "pipe"], timeout: 150_000 });
    let output = "";
    let error = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { error += chunk; });
    child.on("error", reject);
    child.on("close", status => {
      if (status !== 0) reject(new Error(error));
      else resolve(JSON.parse(output.trim()));
    });
  });
}

function fresh(kind = "recall") {
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), kind, fixture], { encoding: "utf8", timeout: 120_000 });
  assert.equal(result.status, 0, result.stderr);
  process.stdout.write(result.stdout);
}
try {
  if (mode === "parallel-processes") {
    const results = await Promise.all(["alpha", "beta"].map(parallelChild));
    assert.equal(results.reduce((total, result) => total + result.createSends, 0), 1);
    assert.deepEqual(results.map(result => result.revision).sort(), [1, 2]);
    const recall = await loadAdminMemory(context());
    assert.equal(recall.status, "loaded", recall.notice);
    assert.match(recall.context, /two processes alpha/);
    assert.match(recall.context, /two processes beta/);
    console.log(JSON.stringify({ parallelProcesses: 2, firstCreates: 1, recalledRevision: recall.revision, workspace: ns.name }));
  } else if (mode === "parallel-child") {
    const key = process.argv[4];
    assert.ok(key === "alpha" || key === "beta");
    const result = await saveAdminMemory(context(), "parallel-save", { key, text: `two processes ${key}`, kind: "context" });
    assert.equal(result.status, "saved", result.message);
    console.log(JSON.stringify({ createSends, revision: result.revision }));
  } else if (child) {
    const recall = await loadAdminMemory(context());
    if (mode === "recover-empty") {
      assert.equal(recall.status, "empty", recall.notice);
      assert.equal(createSends, 0);
      const saved = await saveAdminMemory(context(), "first-save", { key: "Reporting", kind: "preference", text: "use ISO weeks" });
      assert.equal(saved.status, "saved", saved.message);
      assert.equal(saved.revision, 1);
      console.log(JSON.stringify({ recoveredFirstCreate: true, secondCreate: false, savedRevision: saved.revision, workspace: ns.name }));
    } else {
      assert.equal(recall.status, "loaded", recall.notice);
      assert.match(recall.context, /use ISO weeks/);
      if (mode === "recover-resume") {
        assert.equal(createSends, 0);
        assert.equal(resumeSends, 2, "Recovery verification and subsequent preload have distinct new intents.");
      }
      console.log(JSON.stringify({ freshProcess: true, revision: recall.revision, resumeSends, workspace: ns.name }));
    }
  } else if (mode === "create-timeout") {
    const lost = await loadAdminMemory(context());
    assert.equal(lost.status, "unavailable");
    assert.equal(lostIntentSends, 1);
    assert.equal(createSends, 1);
    await revokeAdminToken(token);
    savedLoginRevoked = true;
    console.log(JSON.stringify({ acceptedCreateLost: true, createSends, workspace: ns.name }));
    await new Promise(resolve => setTimeout(resolve, 310_000));
    fresh("recover-empty");
  } else {
    const turn = context();
    const empty = await loadAdminMemory(turn);
    assert.equal(empty.status, "empty", empty.notice);
    console.log(JSON.stringify({ initialized: true, workspace: ns.name }));
    const saveInput = { key: "Reporting", kind: "preference", text: "use ISO weeks" };
    const saved = await saveAdminMemory(turn, "save-1", saveInput);
    assert.equal(saved.status, "saved", saved.message);
    assert.ok(saved.revision === 1);
    const replay = await saveAdminMemory(turn, "save-1", saveInput);
    assert.deepEqual(replay, saved);
    console.log(JSON.stringify({ savedRevision: saved.revision, durableReplay: true }));
    if (mode === "command-limits") {
      const nonzero = await executeAdminBash(turn, "nonzero", { mode: "script", description: "Exercise a nonzero exit", artifactIds: [],
        script: "printf expected >&2; exit 17" });
      assert.equal(nonzero.status, "failed");
      assert.equal(nonzero.exitCode, 17);
      assert.equal(nonzero.stderr, "expected");
      const oversized = await executeAdminBash(turn, "oversized", { mode: "script", description: "Exercise the raw log limit", artifactIds: [],
        script: "node -e \"process.stdout.write('x'.repeat(150000))\"" });
      assert.equal(oversized.status, "failed", oversized.message);
      assert.equal(oversized.truncated, true);
      const details = await getAdminOperation(turn, turn.assistantId, "oversized");
      assert.ok(Buffer.byteLength(details.stdout) <= 16 * 1024);
      const timeout = await executeAdminBash(turn, "timeout", { mode: "script", description: "Exercise the remote command deadline", artifactIds: [],
        script: "sleep 60" });
      assert.equal(timeout.status, "failed", timeout.message);
      assert.notEqual(timeout.exitCode, null);
      assert.ok(timeout.durationMs >= 27000 && timeout.durationMs < 45000);
      console.log(JSON.stringify({ nonzero: nonzero.exitCode, oversizedTruncated: true, remoteDeadline: timeout.durationMs,
        timeoutExit: timeout.exitCode, workspace: ns.name }));
    } else if (mode === "resume-timeout") {
      const sentBefore = resumeSends;
      lostResume = true;
      const interrupted = context();
      const lost = await loadAdminMemory(interrupted);
      assert.equal(lost.status, "unavailable");
      assert.equal(lostIntentSends, 1);
      await revokeAdminToken(token);
      savedLoginRevoked = true;
      await assert.rejects(loadAdminMemory(interrupted), /sign-in/);
      assert.equal(resumeSends, sentBefore + 1);
      console.log(JSON.stringify({ acceptedResumeLost: true, revokedLoginDenied: true, workspace: ns.name }));
      await new Promise(resolve => setTimeout(resolve, 310_000));
      fresh("recover-resume");
    } else {
      lostStop = true;
      const done = await executeAdminBash(turn, "bash-1", { mode: "script", description: "Isolated Node calculation", artifactIds: [],
        script: "test ! -e /var/lib/shipshop-admin/memory.json && test ! -e /proc/1 && test $(id -u) -ne 0 && test -z \"${VERCEL_OIDC_TOKEN:-}\" && node -p '6 * 7'" });
      assert.equal(done.status, "completed", done.message ?? done.stderr);
      assert.equal(done.stdout.trim(), "42");
      assert.equal(done.verified, false);
      assert.equal(injectedStops, 1);
      const status = await getAdminOperation(turn, turn.assistantId, "bash-1");
      assert.equal(status?.stdout.trim(), "42");
      assert.equal(await getAdminOperation({ ...turn, id: randomUUID() }, turn.assistantId, "bash-1"), undefined);
      console.log(JSON.stringify({ isolatedNode: true, oneLostStop: true, sessionCount: seenSessions.size }));
      await smokeReports(turn);
      const prefs = await Promise.all(["first", "second"].map(key => saveAdminMemory(context(), "parallel-save", {
        key, text: `Parallel ${key}`, kind: "context",
      })));
      assert.deepEqual(prefs.map(result => result.revision).sort(), [2, 3]);
      console.log(JSON.stringify({ parallelSaveRevisions: [2, 3] }));
      fresh();
    }
  }
} catch (error) {
  console.error(JSON.stringify({ workspace: ns.name, requests: observations.slice(-20) }));
  throw error;
} finally {
  globalThis.fetch = nativeFetch;
  if (!savedLoginRevoked) await revokeAdminToken(token);
}
