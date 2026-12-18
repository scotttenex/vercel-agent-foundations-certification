import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { setImmediate } from "node:timers/promises";

const lib = new URL("../lib/", import.meta.url).href;
const authModule = "export async function readAdminIdentity(id){if(globalThis.revokedSandboxLogins.has(id)) throw new Error('sign-in');}";
const oidcModule = "export function getContext(){return {}} export async function getVercelOidcToken(){throw new Error('offline fixture');}";
const hook = registerHooks({ resolve(specifier, context, next) {
  if (!context.parentURL?.startsWith(lib)) return next(specifier, context);
  if (specifier === "./admin-auth") return { url: `data:text/javascript,${authModule}`, shortCircuit: true };
  if (specifier === "@vercel/oidc") return { url: `data:text/javascript,${oidcModule}`, shortCircuit: true };
  if (specifier.startsWith("./") && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context);
  return next(specifier, context);
} });
const { loadAdminMemory, saveAdminMemory, executeAdminBash, getAdminOperation, getAdminOperationRead, listAdminOperationReceipts } =
  await import("../lib/admin-sandbox.ts");
const { operationIdFor, workspaceNamespace } = await import("../lib/admin-workspace-store.ts");
hook.deregister();

const records = new Map();
const providerCounts = {};
let provider;
let fail;
let hideNewest;
let loseGrant;
let refundGrantReadback;
let pauseNamed;
let pausePinned;
let onMutation;
let onRead;
let failAfterCommand;
let failUnsentEvidence;
let throttle;
let failRateEvidence;
let loseRateEvidence;
let onRateResponse;
let failRetryGrant;
let loseRetryGrant;
let successCas;
let beforeCas;
let logMode;
let commandMode;
let reportLog;
const now = () => Date.now();
const identity = (authId = randomUUID()) => ({
  id: randomUUID(), authId, ownerHash: (authId[0] ?? "a").repeat(64), assistantId: randomUUID(),
  messageId: randomUUID(), runId: randomUUID(),
});
const preference = (key, text) => ({ kind: "preference", key, text });
const calculation = { mode: "script", description: "Isolated calculation", artifactIds: [], script: "echo 42" };
const ns = () => workspaceNamespace(process.env.VERCEL_PROJECT_ID);
const workspace = () => JSON.parse(records.get(ns().key));
const current = () => provider.sessions.at(-1);

beforeEach(() => {
  records.clear();
  for (const key of Object.keys(providerCounts)) delete providerCounts[key];
  provider = undefined;
  fail = {};
  hideNewest = false;
  loseGrant = false;
  refundGrantReadback = false;
  pauseNamed = undefined;
  pausePinned = undefined;
  onMutation = undefined;
  onRead = undefined;
  failAfterCommand = false;
  failUnsentEvidence = false;
  throttle = { create: 0, resume: 0, verify: 0, retryAfter: "0.001" };
  failRateEvidence = false;
  loseRateEvidence = false;
  onRateResponse = undefined;
  failRetryGrant = false;
  loseRetryGrant = false;
  successCas = undefined;
  beforeCas = undefined;
  logMode = "healthy";
  commandMode = "terminal";
  reportLog = undefined;
  // Both the implementation and the installed SDK use their public fetch hook.
  globalThis.revokedSandboxLogins = new Set();
  process.env.KV_REST_API_URL = "https://redis.invalid";
  process.env.KV_REST_API_TOKEN = "redis-offline";
  process.env.VERCEL_TOKEN = "provider-offline";
  process.env.VERCEL_PROJECT_ID = "prj_offline";
  process.env.VERCEL_TEAM_ID = "team_offline";
  process.env.VERCEL_ENV = "development";
  process.env.SHOPPING_REDIS_NAMESPACE = randomUUID();
});

function begin(parent) {
  const previous = provider.snapshots.find(snapshot => snapshot.id === parent);
  provider.file = previous?.file ?? null;
  const session = {
    id: `session-${provider.sessions.length + 1}`, status: "running", sourceSnapshotId: parent, region: "iad1",
    memory: 2048, vcpus: 1, timeout: 300000, cwd: "/vercel/sandbox", requestedAt: now(), createdAt: now(),
    startedAt: now(), updatedAt: now(), networkPolicy: { mode: "deny-all" },
  };
  provider.sessions.push(session);
  return session;
}

function end() {
  const session = current();
  session.status = "stopped";
  const snapshot = {
    id: `snap-${session.id}`, sourceSessionId: session.id, region: "iad1", status: "created",
    sizeBytes: 10, createdAt: now(), updatedAt: now(), file: provider.file,
  };
  provider.snapshots.push(snapshot);
  if (provider.snapshots.length > 2) provider.snapshots.shift();
  return snapshot;
}

function box() {
  return {
    name: provider.name, persistent: true, networkPolicy: { mode: "deny-all" }, timeout: 300000,
    tags: provider.tags, createdAt: now(), updatedAt: now(), currentSessionId: current().id, status: current().status,
    currentSnapshotId: provider.snapshots.at(-1)?.id, snapshotExpiration: 0, keepLastSnapshots: { count: 2, expiration: 0 },
  };
}

function receiptBook() {
  return [...records.values()].map(value => JSON.parse(value)).filter(value => Array.isArray(value.receipts)).flatMap(book => book.receipts);
}

function answer(effect, result) {
  providerCounts[effect] = (providerCounts[effect] ?? 0) + 1;
  if (fail[effect] === providerCounts[effect]) throw new Error("Accepted upstream, response lost");
  return Response.json(result);
}

function items(name, rows) {
  return Response.json({ [name]: rows, pagination: { count: rows.length, next: null } });
}

function commandState(session, body, id, exitCode) {
  return { sessionId: session.id, id, exitCode, name: body.command, args: body.args, cwd: body.cwd, startedAt: now() };
}

function rateResponse() {
  onRateResponse?.();
  const options = { status: 429, headers: { "Retry-After": throttle.retryAfter } };
  if (throttle.truncated) {
    return new Response(new ReadableStream({
      pull(controller) { controller.error(new Error("429 body interrupted")); },
    }), options);
  }
  return Response.json({ error: { code: "rate_limited" } }, options);
}

globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  if (url.hostname === "redis.invalid") {
    const [command, script, count, key, bookKey, previous, previousBook, next, nextBook] = JSON.parse(init.body);
    assert.equal(command, "EVAL");
    if (count === "1") {
      if (refundGrantReadback && key === ns().key) {
        refundGrantReadback = false;
        throw new Error("Coordination temporarily offline");
      }
      await onRead?.(key);
      return Response.json({ result: records.get(key) ?? "" });
    }
    assert.match(script, /redis.call\('SET', KEYS\[1\], ARGV\[3\]\)/);
    await beforeCas?.({ key, bookKey, previous, previousBook, next, nextBook });
    if ((records.get(key) ?? "") !== previous || (records.get(bookKey) ?? "") !== previousBook) return Response.json({ result: 0 });
    const effectsBefore = previous && JSON.parse(previous)?.active?.effects;
    const effectsAfter = next && JSON.parse(next)?.active?.effects;
    const nextRetry = next && JSON.parse(next).active?.checkpoint.intent?.retry;
    const retryGrant = nextRetry && !nextRetry.status && effectsAfter?.[nextRetry.attemptId] && !effectsBefore?.[nextRetry.attemptId];
    if (failRetryGrant && retryGrant) {
      failRetryGrant = false;
      throw Error("Retry grant CAS unavailable before commit");
    }
    if (failUnsentEvidence && next && JSON.parse(next).active?.unsentEffects) throw Error("unsent evidence CAS unavailable");
    const rateEvidence = next && JSON.parse(next).active?.checkpoint.intent?.retry?.status === "rate-limited";
    if (failRateEvidence && rateEvidence) throw Error("429 observation CAS unavailable");
    const proof = next && JSON.parse(next).active?.checkpoint.nameAcknowledgment;
    const priorProof = previous && JSON.parse(previous).active?.checkpoint.nameAcknowledgment;
    const proofFault = !priorProof && proof && successCas?.(JSON.parse(next));
    if (proofFault === "before") throw Error("Success observation CAS unavailable");
    records.set(key, next);
    if (nextBook) records.set(bookKey, nextBook);
    onMutation?.(JSON.parse(next));
    if (proofFault === "after") throw Error("Success observation stored, reply lost");
    if (loseRetryGrant && retryGrant) {
      loseRetryGrant = false;
      refundGrantReadback = true;
      throw Error("Retry grant stored, acknowledgement lost");
    }
    if (loseRateEvidence && rateEvidence) { loseRateEvidence = false; throw Error("429 observation stored, reply lost"); }
    if (loseGrant && effectsAfter && Object.keys(effectsAfter).length > Object.keys(effectsBefore || {}).length) {
      loseGrant = false;
      refundGrantReadback = true;
      throw new Error("Redis applied CAS but lost its reply");
    }
    return Response.json({ result: 1 });
  }
  assert.equal(url.hostname, "api.vercel.com");
  const path = url.pathname;
  if (path === "/v3/sandboxes") {
    providerCounts.createWire = (providerCounts.createWire ?? 0) + 1;
    if (throttle.create-- > 0) return rateResponse();
    const body = JSON.parse(init.body);
    assert.equal(body.persistent, true);
    assert.deepEqual(body.networkPolicy, { mode: "deny-all" });
    assert.equal(body.env, undefined);
    assert.deepEqual(body.ports, []);
    if (pauseNamed) await pauseNamed();
    assert.equal(provider, undefined, "A second create must not be sent");
    provider = { name: body.name, tags: body.tags, sessions: [], snapshots: [], commands: new Map() };
    begin();
    return answer("create", { sandbox: box(), session: current(), routes: [] });
  }
  if (path === "/v2/sandboxes/sessions") {
    providerCounts.sessionLists = (providerCounts.sessionLists ?? 0) + 1;
    const rows = hideNewest ? provider.sessions.slice(0, -1) : provider.sessions;
    const ordered = url.searchParams.get("sortOrder") === "desc" ? [...rows].reverse() : rows;
    const start = Number(url.searchParams.get("cursor") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const page = ordered.slice(start, start + limit);
    return Response.json({ sessions: page, pagination: {
      count: page.length, next: start + limit < ordered.length ? String(start + limit) : null,
    } });
  }
  if (path === "/v2/sandboxes/snapshots") return items("snapshots", provider.snapshots);
  if (path.startsWith("/v2/sandboxes/snapshots/")) {
    return Response.json({ snapshot: provider.snapshots.find(snapshot => snapshot.id === path.split("/").at(-1)) });
  }
  if (path === `/v2/sandboxes/${ns().name}`) {
    if (!provider) return Response.json({ error: { message: "missing" } }, { status: 404 });
    if (url.searchParams.get("resume") === "true") {
      providerCounts.resumeWire = (providerCounts.resumeWire ?? 0) + 1;
      const phase = workspace().active.checkpoint.phase;
      if (throttle[phase === "verify" ? "verify" : "resume"]-- > 0) return rateResponse();
      assert.equal(current().status, "stopped");
      const parent = provider.snapshots.at(-1).id;
      if (pauseNamed) await pauseNamed();
      begin(parent);
      return answer("resume", { sandbox: box(), session: current(), routes: [], resumed: true });
    }
    return Response.json({ sandbox: box(), session: current(), routes: [] });
  }
  const [, sessionId, action, cmdId, sub] = /^\/v2\/sandboxes\/sessions\/([^/]+)\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(path) ?? [];
  assert.ok(sessionId, path);
  if (action === "cmd" && init.method === "POST" && !cmdId && pausePinned) await pausePinned();
  assert.equal(sessionId, current().id, "A provider effect must be pinned to the current bound session here");
  if (action === "stop") {
    providerCounts.stopWire = (providerCounts.stopWire ?? 0) + 1;
    assert.equal(current().status, "running");
    const snapshot = end();
    return answer("stop", { sandbox: box(), session: current(), snapshot });
  }
  if (action === "cmd" && init.method === "POST" && !cmdId) {
    const body = JSON.parse(init.body);
    assert.equal(current().status, "running");
    if (!body.wait) {
      const exitCode = commandMode === "terminal" || commandMode === "foreign-terminal" ? 0 : null;
      const command = commandState(current(), body, "detached", exitCode);
      provider.commands.set(command.id, command);
      return answer("launch", { command: { ...command, exitCode: null } });
    }
    let stdout = "";
    const script = body.args[3];
    if (script.startsWith('rm -rf -- "$1"')) providerCounts.cleanup = (providerCounts.cleanup ?? 0) + 1;
    if (failAfterCommand && script.includes("printf 'present:") && workspace().active?.effects["command-cleanup"]) {
      failAfterCommand = false;
      throw new Error("Transient protected read failure");
    }
    if (script.includes("printf 'present:'")) stdout = provider.file === null ? "absent" : `present:${provider.file}`;
    if (script.includes('temp=$(mktemp')) {
      provider.file = body.args.at(-1);
      providerCounts.write = (providerCounts.write ?? 0) + 1;
    }
    const command = commandState(current(), body, "trusted", 0);
    return new Response([
      JSON.stringify({ command: { ...command, exitCode: null } }), JSON.stringify({ stream: "stdout", data: stdout }),
      JSON.stringify({ command }), "",
    ].join("\n"), { headers: { "content-type": "application/x-ndjson" } });
  }
  if (sub === "logs") {
    if (logMode === "outage") return new Response("Unavailable", { status: 503 });
    if (logMode === "large-outage") return new Response("x".repeat(300 * 1024), { status: 503 });
    const headers = { "content-type": "application/x-ndjson" };
    if (logMode === "raw-limit") return new Response("x".repeat(66 * 1024), { headers });
    if (logMode === "retained-limit") return new Response(JSON.stringify({ stream: "stdout", data: "x".repeat(17 * 1024) }) + "\n", { headers });
    if (reportLog) {
      const lines = [{ stream: "stdout", data: reportLog }];
      if (logMode === "interrupted") lines.push({ stream: "error", data: { code: "interrupted", message: "Log stream failed" } });
      return new Response(lines.map(line => JSON.stringify(line)).join("\n") + "\n", { headers });
    }
    return new Response('{"stream":"stdout","data":"42\\n"}\n', { headers });
  }
  if (sub === "kill") {
    assert.ok(providerCounts.commandReads > 0, "Kill requires a fresh pinned command read");
    providerCounts.kill = (providerCounts.kill ?? 0) + 1;
    provider.commands.get(cmdId).exitCode = 137;
    return Response.json({ command: provider.commands.get(cmdId) });
  }
  providerCounts.commandReads = (providerCounts.commandReads ?? 0) + 1;
  if (commandMode === "unknown") return new Response("Unavailable", { status: 503 });
  const command = { ...provider.commands.get(cmdId) };
  if (commandMode === "mismatched") command.id = "other";
  if (commandMode === "foreign-live" || commandMode === "foreign-terminal") command.sessionId = "other-session";
  if (url.searchParams.get("wait") === "true") {
    providerCounts.commandWaits = (providerCounts.commandWaits ?? 0) + 1;
    if (commandMode === "foreign-wait") command.sessionId = "other-session";
    if (logMode === "healthy" && (commandMode === "live" || commandMode === "foreign-wait")) command.exitCode = 0;
  }
  return Response.json({ command });
};

test("accepted create with a lost response and a timed-out initial VM is adopted only once through its exact tagged lineage", async () => {
  const first = identity();
  fail.create = 1;
  assert.equal((await loadAdminMemory(first)).status, "unavailable");
  assert.equal(workspace().initialized, false);
  assert.equal(providerCounts.create, 1);
  const legacy = workspace();
  delete legacy.active.checkpoint.intent.retry;
  records.set(ns().key, JSON.stringify(legacy));
  globalThis.revokedSandboxLogins.add(first.authId);
  end();
  const fresh = identity();
  assert.equal((await loadAdminMemory(fresh)).status, "empty");
  assert.equal(workspace().initialized, true);
  assert.equal(providerCounts.create, 1);
  assert.equal((await saveAdminMemory(fresh, "save", preference("Time", "ISO weeks"))).revision, 1);
});

test("lost resume does not retry across Workflow deliveries and fresh authorized recovery recalls the timed-out successor", async () => {
  const first = identity();
  assert.equal((await saveAdminMemory(first, "save", preference("Time", "ISO weeks"))).status, "saved");
  const next = identity(first.authId);
  fail.resume = providerCounts.resume + 1;
  assert.equal((await loadAdminMemory(next)).status, "unavailable");
  const sent = providerCounts.resume;
  hideNewest = true;
  assert.equal((await loadAdminMemory(next)).status, "unavailable");
  assert.equal(providerCounts.resume, sent);
  hideNewest = false;
  // Earlier intent records omitted this denormalized ID. The application must
  // verify the same predecessor through the retained parent snapshot.
  const older = workspace();
  delete older.active.checkpoint.intent.retry;
  older.active.checkpoint.intent.baseline = provider.sessions.slice(0, -1).map(session => session.id);
  delete older.active.checkpoint.intent.previousSessionId;
  records.set(ns().key, JSON.stringify(older));
  globalThis.revokedSandboxLogins.add(first.authId);
  end();
  const recalled = await loadAdminMemory(identity());
  assert.equal(recalled.status, "loaded");
  assert.match(recalled.context, /ISO weeks/);
  assert.equal(recalled.revision, 1);
  assert.equal(providerCounts.resume, sent + 2, "recovery verification and later preload each have their own intent");
  await assert.rejects(loadAdminMemory(next), /sign-in/);
});

test("a lost verification stop commits the exact successor and the same durable save receipt", async () => {
  const owner = identity();
  await loadAdminMemory(owner);
  fail.stop = providerCounts.stop + 2;
  const result = await saveAdminMemory(owner, "save", preference("Time", "ISO weeks"));
  assert.equal(result.status, "saved");
  const expected = providerCounts.stop;
  assert.deepEqual(await saveAdminMemory(owner, "save", preference("Time", "ISO weeks")), result);
  assert.equal(providerCounts.stop, expected);
  assert.equal(providerCounts.stopWire, expected);
  assert.equal(providerCounts.write, 1);
  const receipt = receiptBook().find(row => row.toolCallId === "save");
  assert.notEqual(receipt.evidence.writeSessionId, receipt.evidence.sessionId);
  assert.equal(receipt.evidence.writeSnapshotId, receipt.evidence.parentSnapshotId);
  assert.equal(receipt.evidence.snapshotId, box().currentSnapshotId);
  assert.deepEqual((await listAdminOperationReceipts(owner, owner.assistantId))[0].output, result);
});

test("a consumed dispatch grant that cannot be read back never sends or becomes retryable", async () => {
  const first = identity();
  loseGrant = true;
  assert.equal((await loadAdminMemory(first)).status, "unavailable");
  assert.equal(providerCounts.create, undefined);
  assert.ok(workspace().active.effects["bootstrap-create"]);
  assert.equal((await loadAdminMemory(first)).status, "unavailable");
  assert.equal(providerCounts.create, undefined);
  assert.equal(workspace().initialized, false);
});

test("detached launch loss is never replayed and status reads do not touch the provider", async () => {
  const owner = identity();
  await loadAdminMemory(owner);
  fail.launch = 1;
  const input = { mode: "script", description: "Isolated calculation", artifactIds: [], script: "echo 42" };
  const first = await executeAdminBash(owner, "bash", input);
  assert.equal(first.status, "uncertain");
  const before = { ...providerCounts };
  assert.equal((await getAdminOperation(owner, owner.assistantId, "bash")).status, "uncertain");
  assert.equal((await getAdminOperationRead(owner, owner.assistantId, "bash")).terminal, false);
  assert.deepEqual(providerCounts, before);
  assert.equal((await executeAdminBash(owner, "bash", input)).status, "uncertain");
  assert.equal(providerCounts.launch, 1);
  await loadAdminMemory(identity());
  const settled = await getAdminOperationRead(owner, owner.assistantId, "bash");
  assert.equal(settled.terminal, true);
  assert.equal(settled.operation.status, "uncertain");
  assert.equal(providerCounts.launch, 1);
});

test("parallel saves preserve two revisions and a missing known workspace is never replaced", async () => {
  const results = await Promise.all([
    saveAdminMemory(identity(), "save", preference("One", "first value")),
    saveAdminMemory(identity(), "save", preference("Two", "second value")),
  ]);
  assert.deepEqual(results.map(result => result.revision).sort(), [1, 2]);
  const remembered = await loadAdminMemory(identity());
  assert.match(remembered.context, /first value/);
  assert.match(remembered.context, /second value/);
  assert.equal(providerCounts.create, 1);
  provider = undefined;
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(providerCounts.create, 1);
  assert.equal(workspace().initialized, true);
});

function pausedAtWire(setPause) {
  let signalReached;
  let release;
  const reached = new Promise(resolve => { signalReached = resolve; });
  const released = new Promise(resolve => { release = resolve; });
  setPause(async () => {
    setPause(undefined);
    signalReached();
    await released;
  });
  return { reached, release };
}

function expireClaim() {
  const stale = workspace();
  stale.active.usableUntil = Date.now() - 1;
  records.set(ns().key, JSON.stringify(stale));
}

test("a delayed create with consumed permission cannot be taken over after claim expiry", async () => {
  const gate = pausedAtWire(value => { pauseNamed = value; });
  const first = loadAdminMemory(identity());
  await gate.reached;
  expireClaim();
  try {
    assert.equal((await loadAdminMemory(identity())).status, "unavailable");
    assert.equal(providerCounts.createWire, 1);
  } finally {
    gate.release();
  }
  assert.equal((await first).status, "empty");
  assert.equal(providerCounts.createWire, 1);
});

test("an expired worker in a pinned operation cannot affect the recovery session after provider timeout", async () => {
  const original = identity();
  await saveAdminMemory(original, "first-save", preference("Preference", "use month end"));
  const gate = pausedAtWire(value => { pausePinned = value; });
  const slow = loadAdminMemory(identity(original.authId));
  await gate.reached;
  assert.equal(workspace().active.checkpoint.stopEffect, undefined);
  const stopped = current().id;
  expireClaim();
  end();
  globalThis.revokedSandboxLogins.add(original.authId);
  try {
    const fresh = await loadAdminMemory(identity());
    assert.equal(fresh.status, "loaded");
    assert.match(fresh.context, /use month end/);
    assert.notEqual(current().id, stopped);
    assert.equal(current().status, "stopped");
  } finally {
    gate.release();
  }
  await assert.rejects(slow, /sign-in/);
  assert.equal(workspace().committed.memory.revision, 1);
});

test("a missing committed memory file quarantines the lineage and repeated requests cannot evict its earlier checkpoints", async () => {
  const owner = identity();
  const result = await saveAdminMemory(owner, "record", preference("Week", "Use ISO weeks"));
  assert.equal(result.status, "saved", result.message);
  provider.snapshots.at(-1).file = null;
  const load = await loadAdminMemory(identity());
  assert.equal(load.status, "unavailable");
  assert.match(load.notice, /differs from the committed/);
  const before = { ...providerCounts };
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal((await saveAdminMemory(identity(), "new", preference("Week", "another value"))).status, "failed");
  assert.deepEqual(providerCounts, before);
  assert.equal(workspace().committed.memory.revision, 1);
  assert.match(workspace().active.blocked, /differs from the committed/);
});

test("a named memory-refresh receipt sees the committed revision without replaying the original preload", async () => {
  const owner = identity();
  assert.equal((await loadAdminMemory(owner)).status, "empty");
  const toolCallId = "c".repeat(256);
  assert.equal((await saveAdminMemory(owner, toolCallId, preference("Week", "Use calendar weeks"))).status, "saved");
  assert.equal((await loadAdminMemory(owner)).status, "empty");
  const loaded = await loadAdminMemory(owner, `$memory-refresh:${toolCallId}`);
  assert.equal(loaded.status, "loaded");
  assert.match(loaded.context, /Use calendar weeks/);
  const priorResumes = providerCounts.resume;
  assert.deepEqual(await loadAdminMemory(owner, `$memory-refresh:${toolCallId}`), loaded);
  assert.equal(providerCounts.resume, priorResumes);
});


test("revocation before verification dispatch preserves the exact pending write checkpoint",async()=>{
  const owner=identity();
  onMutation=record=>{
    const active=record.active;
    if(active?.checkpoint.phase==="verify" && active.checkpoint.intent && !active.effects[active.checkpoint.intent.effect]){
      onMutation=undefined;
      globalThis.revokedSandboxLogins.add(owner.authId);
    }
  };
  await assert.rejects(saveAdminMemory(owner,"save",preference("Reporting","Use ISO weeks")),/sign-in/);
  assert.equal(providerCounts.write,1);
  assert.equal(workspace().committed.memory.revision,0);
  const recovered=await loadAdminMemory(identity());
  assert.equal(recovered.status,"loaded",recovered.notice);
  assert.equal(recovered.revision,1);
  assert.match(recovered.context,/Use ISO weeks/);
  assert.equal(providerCounts.write,1);
});

test("a transient post-command memory read preserves the known exit and output through recovery",async()=>{
  const owner=identity();
  await loadAdminMemory(owner);
  failAfterCommand=true;
  const result=await executeAdminBash(owner,"command",{mode:"script",description:"Known calculation",artifactIds:[],script:"printf 42"});
  assert.equal(result.status,"uncertain");
  assert.equal(workspace().active.outcome.detail.exitCode,0);
  await loadAdminMemory(identity());
  const recovered=await getAdminOperation(owner,owner.assistantId,"command");
  assert.equal(recovered.status,"completed");
  assert.equal(recovered.exitCode,0);
  assert.equal(recovered.stdout.trim(),"42");
  assert.equal(providerCounts.launch,1);
});


test("a waiting duplicate reauthorizes after a racing terminal receipt and logout",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const owner=identity();
  const gate=pausedAtWire(value=>{pauseNamed=value;});
  const input={mode:"script",description:"Private calculation",artifactIds:[],script:"printf 42"};
  const first=executeAdminBash(owner,"command",input);
  await gate.reached;
  let reads=0;
  onRead=async key=>{
    if(!key.includes(":turn:"))return;
    reads++;
    if(reads===1)t.mock.timers.tick(60001);
    if(reads===2){
      onRead=undefined;
      gate.release();
      assert.equal((await first).status,"completed");
      globalThis.revokedSandboxLogins.add(owner.authId);
    }
  };
  try{await assert.rejects(executeAdminBash(owner,"command",input),/sign-in/);}
  finally{onRead=undefined;gate.release();}
  assert.equal(reads,2);
  assert.equal(providerCounts.launch,1);
});

for (const phase of ["work", "verify"]) {
  test(`logout after a ${phase} resume grant but before send does not strand the workspace`, async () => {
    const owner = identity();
    await saveAdminMemory(owner, "initial", preference("Week", "ISO weeks"));
    const resumes = providerCounts.resume;
    onMutation = record => {
      const active = record.active;
      const intent = active?.checkpoint.intent;
      if (active?.checkpoint.phase === phase && intent?.kind === "resume" && active.effects[intent.effect]) {
        onMutation = undefined;
        globalThis.revokedSandboxLogins.add(owner.authId);
      }
    };
    if (phase === "work") await assert.rejects(loadAdminMemory(identity(owner.authId)), /sign-in/);
    else await assert.rejects(saveAdminMemory(owner, "correction", preference("Week", "Calendar weeks")), /sign-in/);
    assert.equal(providerCounts.resume, resumes + (phase === "verify" ? 1 : 0), "the revoked resume never reached the provider");
    const recalled = await loadAdminMemory(identity());
    assert.equal(recalled.status, "loaded", recalled.notice);
    assert.equal(recalled.revision, phase === "verify" ? 2 : 1);
    assert.match(recalled.context, phase === "verify" ? /Calendar weeks/ : /ISO weeks/);
  });
}

test("healthy resumes and ambiguous resume recovery ignore old session and snapshot history", async () => {
  const owner = identity();
  await saveAdminMemory(owner, "initial", preference("Week", "ISO weeks"));
  const oldest = provider.sessions[0];
  provider.sessions.unshift(...Array.from({length: 1100}, (_, i) => ({...oldest, id: `old-session-${i}`})));
  const snapshot = provider.snapshots[0];
  provider.snapshots.unshift(...Array.from({length: 1100}, (_, i) => ({...snapshot, id: `old-snapshot-${i}`, sourceSessionId: `old-session-${i}`, status: "deleted"})));
  const lists = providerCounts.sessionLists ?? 0;
  const healthy = await loadAdminMemory(identity());
  assert.equal(healthy.status, "loaded", healthy.notice);
  assert.equal(providerCounts.sessionLists ?? 0, lists, "normal resume must not list session history");
  fail.resume = providerCounts.resume + 1;
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  end();
  const recovered = await loadAdminMemory(identity());
  assert.equal(recovered.status, "loaded", recovered.notice);
  assert.match(recovered.context, /ISO weeks/);
});


test("failed persistence of unsent evidence keeps the grant uncertain", async () => {
  const owner = identity();
  await saveAdminMemory(owner, "initial", preference("Week", "ISO weeks"));
  const resumes = providerCounts.resume;
  onMutation = record => {
    const intent = record.active?.checkpoint.intent;
    if (intent?.kind === "resume" && record.active.effects[intent.effect]) {
      onMutation = undefined;
      failUnsentEvidence = true;
      globalThis.revokedSandboxLogins.add(owner.authId);
    }
  };
  await assert.rejects(loadAdminMemory(identity(owner.authId)), /sign-in/);
  assert.equal(workspace().active.unsentEffects, undefined);
  failUnsentEvidence = false;
  const fresh = await loadAdminMemory(identity());
  assert.equal(fresh.status, "unavailable");
  assert.equal(providerCounts.resume, resumes);
});


test("a stale claim cannot certify its grant as unsent", async () => {
  const owner = identity();
  onMutation = record => {
    if (record.active?.effects["bootstrap-create"]) {
      onMutation = undefined;
      record.generation++;
      record.active.generation = record.generation;
      record.active.token = randomUUID();
      record.active.yielded = true;
      records.set(ns().key, JSON.stringify(record));
    }
  };
  assert.equal((await loadAdminMemory(owner)).status, "unavailable");
  assert.equal(workspace().active.unsentEffects, undefined);
  assert.equal(providerCounts.create, undefined);
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(providerCounts.create, undefined);
});

test("logout after a create grant before send permits a fresh owner to initialize once", async () => {
  const owner = identity();
  onMutation = record => {
    if (record.active?.effects["bootstrap-create"]) {
      onMutation = undefined;
      globalThis.revokedSandboxLogins.add(owner.authId);
    }
  };
  await assert.rejects(loadAdminMemory(owner), /sign-in/);
  assert.equal(providerCounts.create, undefined);
  assert.equal((await loadAdminMemory(identity())).status, "empty");
  assert.equal(providerCounts.create, 1);
});

test("named create and work resume retry only recorded 429 responses", async () => {
  throttle.create = 2;
  assert.equal((await loadAdminMemory(identity())).status, "empty");
  assert.equal(providerCounts.createWire, 3);
  throttle.resume = 2;
  const sent = providerCounts.resumeWire;
  assert.equal((await saveAdminMemory(identity(), "save", preference("Week", "ISO weeks"))).status, "saved");
  assert.equal(providerCounts.resumeWire, sent + 4, "three work attempts and one verification");
  assert.equal(providerCounts.write, 1);
});

test("exhausted 429 batch retains its exact intent and later recovery resets only after cooldown", async () => {
  throttle.create = 3;
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(providerCounts.createWire, 3);
  assert.equal(workspace().active.checkpoint.intent.retry.ordinal, 3);
  assert.equal(workspace().active.yielded, true);
  assert.equal((await loadAdminMemory(identity())).status, "empty");
  assert.equal(providerCounts.createWire, 4);
});

test("verification rate limits preserve the written file and never repeat the save", async () => {
  const owner = identity();
  throttle.verify = 3;
  assert.equal((await saveAdminMemory(owner, "save", preference("Week", "ISO weeks"))).status, "uncertain");
  assert.equal(providerCounts.write, 1);
  assert.equal(workspace().active.checkpoint.phase, "verify");
  const recalled = await loadAdminMemory(identity());
  assert.equal(recalled.status, "loaded", recalled.notice);
  assert.equal(recalled.revision, 1);
  assert.equal(providerCounts.write, 1);
  assert.equal((await saveAdminMemory(owner, "save", preference("Week", "ISO weeks"))).status, "saved");
});

test("a late successor after the third 429 is adopted without another name dispatch", async () => {
  throttle.create = 3;
  const owner = identity();
  assert.equal((await loadAdminMemory(owner)).status, "unavailable");
  const w = workspace();
  provider = { name: w.name, tags: { "shipshop-creation": w.creationMarker }, sessions: [], snapshots: [], commands: new Map() };
  begin();
  end();
  assert.equal((await loadAdminMemory(owner)).status, "empty");
  assert.equal(providerCounts.createWire, 3);
});

test("conflicting late successors after 429 never authorize another named dispatch", async () => {
  throttle.create = 3;
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  const w = workspace();
  provider = { name: w.name, tags: { "shipshop-creation": w.creationMarker }, sessions: [], snapshots: [], commands: new Map() };
  begin(); end(); begin(); end();
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(providerCounts.createWire, 3);
  assert.equal(providerCounts.resumeWire, undefined);
});

test("long Retry-After yields without dispatch and preserves the batch across recovery", async () => {
  throttle.create = 1;
  throttle.retryAfter = "21";
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(providerCounts.createWire, 1);
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(providerCounts.createWire, 1);
  const w = workspace();
  assert.equal(w.active.checkpoint.intent.retry.ordinal, 1);
  w.active.checkpoint.intent.retry.retryAt = Date.now() - 1;
  records.set(ns().key, JSON.stringify(w));
  assert.equal((await loadAdminMemory(identity())).status, "empty");
  assert.equal(providerCounts.createWire, 2);
});

test("a lost 429 CAS acknowledgement is read back, but missing evidence never allows resend", async () => {
  throttle.create = 1;
  loseRateEvidence = true;
  assert.equal((await loadAdminMemory(identity())).status, "empty");
  assert.equal(providerCounts.createWire, 2);
  throttle.resume = 1;
  failRateEvidence = true;
  const sent = providerCounts.resumeWire;
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  failRateEvidence = false;
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(providerCounts.resumeWire, sent + 1);
});

test("a late 429 response cannot grant retry eligibility after ownership changes", async () => {
  throttle.create = 1;
  onRateResponse = () => {
    onRateResponse = undefined;
    const w = workspace();
    w.generation++;
    w.active.generation = w.generation;
    w.active.token = randomUUID();
    w.active.yielded = true;
    records.set(ns().key, JSON.stringify(w));
  };
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(workspace().active.checkpoint.intent.retry.status, undefined);
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(providerCounts.createWire, 1);
});

test("a failed retry grant retains the previous 429 record and original operation", async () => {
  const owner = identity();
  throttle.create = 1;
  onRateResponse = () => { onRateResponse = undefined; failRetryGrant = true; };
  assert.equal((await loadAdminMemory(owner)).status, "unavailable");
  const w = workspace();
  const retry = w.active.checkpoint.intent.retry;
  assert.equal(retry.ordinal, 1);
  assert.equal(retry.status, "rate-limited");
  const original = w.active.op.operationId;
  assert.equal((await loadAdminMemory(owner)).status, "empty");
  assert.equal(providerCounts.createWire, 2);
  assert.equal(receiptBook().find(receipt => receipt.operationId === original).outcome.output.status, "empty");
});

test("an unsent retry restores prior 429 evidence and adopts its late session", async () => {
  const owner = identity();
  throttle.create = 1;
  onMutation = w => {
    const intent = w.active?.checkpoint.intent;
    if (intent?.retry?.ordinal === 2 && w.active.effects[intent.effect]) {
      onMutation = undefined;
      globalThis.revokedSandboxLogins.add(owner.authId);
    }
  };
  await assert.rejects(loadAdminMemory(owner), /sign-in/);
  const w = workspace();
  assert.equal(w.active.checkpoint.intent.retry.prior.status, "rate-limited");
  assert.equal(w.active.unsentEffects[w.active.checkpoint.intent.effect], w.active.effects[w.active.checkpoint.intent.effect]);
  provider = { name: w.name, tags: { "shipshop-creation": w.creationMarker }, sessions: [], snapshots: [], commands: new Map() };
  begin(); end();
  assert.equal((await loadAdminMemory(identity())).status, "empty");
  assert.equal(providerCounts.createWire, 1);
});

test("a lost retry-grant acknowledgement without readback or unsent proof holds even with a late session", async () => {
  const owner = identity();
  throttle.create = 1;
  onRateResponse = () => { onRateResponse = undefined; loseRetryGrant = true; };
  assert.equal((await loadAdminMemory(owner)).status, "unavailable");
  const w = workspace();
  const original = w.active.op.operationId;
  assert.equal(w.active.checkpoint.intent.retry.prior.status, "rate-limited");
  provider = { name: w.name, tags: { "shipshop-creation": w.creationMarker }, sessions: [], snapshots: [], commands: new Map() };
  begin(); end();
  assert.equal((await loadAdminMemory(owner)).status, "unavailable");
  assert.equal(providerCounts.createWire, 1);
  assert.equal(receiptBook().find(receipt => receipt.operationId === original).state, "queued");
  assert.deepEqual(workspace(), w);
});

test("the workflow owns a 20-second 429 cooldown without duplicate SDK waits", { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  throttle.create = 1;
  throttle.retryAfter = "20";
  const loading = loadAdminMemory(identity());
  await setImmediate();
  await setImmediate();
  assert.equal(workspace().active.checkpoint.intent.retry.status, "rate-limited");
  t.mock.timers.tick(19999);
  await setImmediate();
  assert.equal(providerCounts.createWire, 1);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal((await loading).status, "empty");
  assert.equal(providerCounts.createWire, 2);
});

test("an early timer wake rechecks the persisted cooldown instead of abandoning the retry", { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  throttle.create = 1;
  let complete = false;
  const loading = loadAdminMemory(identity()).then(value => { complete = true; return value; });
  await setImmediate(); await setImmediate();
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(providerCounts.createWire, 1);
  assert.equal(complete, false);
  clock++;
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal((await loading).status, "empty");
  assert.equal(providerCounts.createWire, 2);
});

test("success is recorded under the exact grant before binding, including a lost CAS reply", async () => {
  throttle.create = 1;
  throttle.resume = 1;
  const seen = [];
  successCas = ({ active }) => {
    const { intent, nameAcknowledgment, session } = active.checkpoint;
    assert.equal(session, undefined);
    assert.equal(nameAcknowledgment.attemptId, intent.effect);
    assert.equal(nameAcknowledgment.token, active.effects[intent.effect]);
    assert.equal(nameAcknowledgment.generation, active.generation);
    assert.equal(nameAcknowledgment.session.id, current().id);
    assert.equal(nameAcknowledgment.session.parent, current().sourceSnapshotId);
    seen.push(intent.kind);
    return "after";
  };
  onMutation = ({ active }) => {
    if (active?.checkpoint.session && active.checkpoint.intent) {
      assert.deepEqual(active.checkpoint.nameAcknowledgment?.session, active.checkpoint.session);
    }
  };
  assert.equal((await loadAdminMemory(identity())).status, "empty");
  assert.deepEqual(seen, ["create", "resume"]);
  assert.equal(providerCounts.createWire, 2);
  assert.equal(providerCounts.resumeWire, 2);
});

test("a successful replacement with no durable success acknowledgment cannot bind or recover", async () => {
  throttle.create = 1;
  successCas = () => "before";
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  const retained = workspace();
  assert.equal(retained.active.checkpoint.nameAcknowledgment, undefined);
  assert.equal(retained.active.checkpoint.session, undefined);
  assert.equal(current().status, "running");
  successCas = undefined;
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(providerCounts.createWire, 2);
  assert.equal(providerCounts.stopWire, undefined);
  assert.deepEqual(workspace(), retained);
});

for (const provenance of ["stored-session", "missing-prior", "missing-retry", "wrong-attempt", "wrong-grant", "wrong-generation", "wrong-session"]) {
  test(`recovery holds a replacement with ${provenance} provenance`, async () => {
    throttle.create = 1;
    successCas = () => "before";
    assert.equal((await loadAdminMemory(identity())).status, "unavailable");
    const retained = workspace();
    const checkpoint = retained.active.checkpoint;
    const { intent } = checkpoint;
    checkpoint.session = { id: current().id };
    if (provenance === "missing-prior") delete intent.retry.prior;
    if (provenance === "missing-retry") delete intent.retry;
    if (provenance.startsWith("wrong-")) {
      checkpoint.nameAcknowledgment = {
        attemptId: provenance === "wrong-attempt" ? "bootstrap-create" : intent.effect,
        token: provenance === "wrong-grant" ? randomUUID() : retained.active.token,
        generation: provenance === "wrong-generation" ? retained.generation - 1 : retained.generation,
        session: { id: provenance === "wrong-session" ? "other-session" : current().id },
      };
    }
    records.set(ns().key, JSON.stringify(retained));
    assert.equal((await loadAdminMemory(identity())).status, "unavailable");
    assert.equal(providerCounts.createWire, 2);
    assert.equal(providerCounts.stopWire, undefined);
    assert.deepEqual(workspace(), retained);
  });
}

test("two delayed verification successors cannot release the pending write across rollover", async () => {
  const owner = identity();
  throttle.verify = 3;
  assert.equal((await saveAdminMemory(owner, "save", preference("Week", "ISO weeks"))).status, "uncertain");
  const original = workspace().active;
  const parent = original.checkpoint.intent.parent;
  const gate = pausedAtWire(value => { pauseNamed = value; });
  const replacement = loadAdminMemory(identity());
  await gate.reached;
  const retry = workspace().active.checkpoint.intent.retry;
  assert.equal(retry.ordinal, 1);
  assert.equal(retry.prior.ordinal, 3);
  assert.notEqual(retry.batchId, retry.prior.batchId);
  begin(parent);
  end();
  expireClaim();
  const retained = workspace();
  const counts = { ...providerCounts };
  fail.resume = providerCounts.resume + 1;
  try {
    assert.equal((await executeAdminBash(identity(), "other", calculation)).status, "failed");
    assert.deepEqual(providerCounts, counts);
    assert.deepEqual(workspace(), retained);
  } finally { gate.release(); }
  assert.equal((await replacement).status, "unavailable");
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(workspace().generation, retained.generation);
  assert.deepEqual(workspace().active.expectedSave, original.expectedSave);
  assert.deepEqual(workspace().active.checkpoint, retained.active.checkpoint);
  assert.equal(receiptBook().find(receipt => receipt.toolCallId === "save").state, "queued");
  assert.equal(providerCounts.resumeWire, counts.resumeWire);
  assert.equal(providerCounts.write, 1);
});

test("a proven-unsent replacement restores the prior absolute 429 deadline", async () => {
  const owner = identity();
  throttle.create = 1;
  let prior;
  onMutation = ({ active }) => {
    const retry = active?.checkpoint.intent?.retry;
    if (retry?.prior && !retry.status) {
      onMutation = undefined;
      prior = retry.prior;
      globalThis.revokedSandboxLogins.add(owner.authId);
    }
  };
  await assert.rejects(loadAdminMemory(owner), /sign-in/);
  const original = workspace();
  const laterDeadline = Date.now() + 21_000;
  original.active.checkpoint.intent.retry.prior.retryAt = laterDeadline;
  records.set(ns().key, JSON.stringify(original));
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.deepEqual(workspace().active.checkpoint.intent.retry, { ...prior, retryAt: laterDeadline });
  assert.equal(providerCounts.createWire, 1);
});

test("quarantine records a failed caller receipt while retaining the original claim", async () => {
  await saveAdminMemory(identity(), "save", preference("Week", "ISO weeks"));
  provider.snapshots.at(-1).file = null;
  await loadAdminMemory(identity());
  const retained = workspace();
  const owner = identity();
  assert.equal((await executeAdminBash(owner, "blocked", calculation)).status, "failed");
  const read = await getAdminOperationRead(owner, owner.assistantId, "blocked");
  assert.equal(read.operation.status, "failed");
  assert.equal(read.terminal, true);
  assert.equal(read.activeClaim, false);
  assert.deepEqual(workspace(), retained);
  assert.equal(providerCounts.launch, undefined);
});

test("legacy queued status projects only with a terminal hint and no matching claim", async () => {
  const owner = identity();
  fail.create = 1;
  assert.equal((await executeAdminBash(owner, "old", calculation)).status, "uncertain");
  const matching = await getAdminOperationRead(owner, owner.assistantId, "old", true);
  assert.equal(matching.terminal, false);
  assert.equal(matching.activeClaim, true);
  assert.equal(matching.operation.status, "uncertain");
  const stored = workspace();
  delete stored.active;
  records.set(ns().key, JSON.stringify(stored));
  const bookKey = [...records.keys()].find(key => key.includes(":turn:"));
  const legacy = JSON.parse(records.get(bookKey));
  delete legacy.receipts[0].admission;
  records.set(bookKey, JSON.stringify(legacy));
  const before = records.get(bookKey);
  assert.equal((await getAdminOperationRead(owner, owner.assistantId, "old")).operation.status, "queued");
  const orphaned = await getAdminOperationRead(owner, owner.assistantId, "old", true);
  assert.equal(orphaned.terminal, true);
  assert.equal(orphaned.activeClaim, false);
  assert.equal(orphaned.operation.status, "uncertain");
  assert.equal(records.get(bookKey), before);
  assert.equal(await getAdminOperationRead(owner, owner.assistantId, "missing", true), undefined);
});

for (const [logs, state, status, kills, cleanups] of [
  ["healthy", "terminal", "completed", 0, 1],
  ["healthy", "live", "completed", 0, 1],
  ["outage", "terminal", "failed", 0, 1],
  ["large-outage", "terminal", "failed", 0, 1],
  ["raw-limit", "terminal", "failed", 0, 1],
  ["retained-limit", "terminal", "failed", 0, 1],
  ["outage", "live", "failed", 1, 1],
  ["raw-limit", "live", "failed", 1, 1],
  ["outage", "unknown", "uncertain", 0, 0],
  ["raw-limit", "unknown", "uncertain", 0, 0],
  ["outage", "mismatched", "uncertain", 0, 0],
  ["outage", "foreign-live", "uncertain", 0, 0],
  ["healthy", "foreign-terminal", "uncertain", 0, 0],
  ["healthy", "foreign-wait", "uncertain", 0, 0],
]) {
  test(`command log collection handles ${logs} with a ${state} pinned command`, async () => {
    const owner = identity();
    await loadAdminMemory(owner);
    const stops = providerCounts.stopWire;
    commandMode = state;
    logMode = logs;
    const result = await executeAdminBash(owner, "command", calculation);
    assert.equal(providerCounts.kill ?? 0, kills);
    assert.equal(providerCounts.cleanup ?? 0, cleanups);
    if (state.startsWith("foreign")) {
      assert.equal(providerCounts.commandWaits ?? 0, state === "foreign-wait" ? 1 : 0);
    }
    assert.equal(result.status, status, result.message);
    assert.equal(result.verified, false);
    assert.ok(providerCounts.commandReads > 0);
    const read = await getAdminOperationRead(owner, owner.assistantId, "command");
    assert.equal(read.terminal, status !== "uncertain");
    assert.equal(read.operation.truncated, logs.endsWith("-limit"));
    if (logs.endsWith("outage")) assert.match(result.message, /logs could not be collected/i);
    if (logs === "large-outage") {
      assert.equal(result.truncated, false);
      assert.equal(read.operation.stdout, "");
      assert.equal(read.operation.stderr, "");
      assert.equal(read.operation.report, undefined);
    }
    if (logs.endsWith("-limit")) assert.match(result.message, /collection limit/i);
    if (state === "terminal") assert.equal(read.operation.exitCode, 0);
    if (status === "uncertain") {
      assert.equal(read.operation.exitCode, null);
      assert.equal(providerCounts.stopWire, stops);
    }
    assert.ok(Buffer.byteLength(read.operation.stdout) <= 16 * 1024);
  });
}

test("a durable replacement acknowledgment survives missing immediate readback and enables exact takeover", async () => {
  throttle.create = 1;
  successCas = ({ active }) => {
    assert.equal(active.checkpoint.session, undefined);
    refundGrantReadback = true;
    return "after";
  };
  const owner = identity();
  assert.equal((await loadAdminMemory(owner)).status, "unavailable");
  const retained = workspace().active;
  assert.equal(retained.checkpoint.session, undefined);
  assert.equal(retained.checkpoint.nameAcknowledgment.session.id, current().id);
  assert.equal(providerCounts.createWire, 2);
  successCas = undefined;
  // Even a well-formed proof cannot bind a different current session.
  const acknowledged = current();
  end();
  begin();
  const count = providerCounts.stopWire;
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(workspace().active.generation, retained.generation);
  assert.equal(providerCounts.stopWire, count);
  provider.sessions.pop();
  assert.equal(current(), acknowledged);
  assert.equal((await loadAdminMemory(identity())).status, "empty");
  assert.equal(providerCounts.createWire, 2);
});

for (const race of ["admission", "input", "operation-id", "lost-ack"]) {
  test(`caller settlement rereads a concurrent ${race} at the receipt CAS`, async () => {
    throttle.create = 1;
    onRateResponse = () => { onRateResponse = undefined; loseRetryGrant = true; };
    await loadAdminMemory(identity());
    const retained = workspace();
    const owner = identity();
    let attempts = 0;
    beforeCas = ({ key, bookKey, previous, previousBook, nextBook }) => {
      if (!nextBook || !JSON.parse(nextBook).receipts.some(receipt => receipt.state === "terminal")) return;
      const waiting = JSON.parse(previousBook);
      const op = waiting.receipts[0];
      assert.equal(op.owner.id, owner.id);
      assert.equal(op.admission, "waiting");
      attempts++;
      if (race === "lost-ack") {
        records.set(bookKey, nextBook);
        throw Error("Receipt CAS stored but its reply was lost");
      }
      if (race === "admission") {
        const admitted = JSON.parse(previous);
        op.admission = "claimed";
        admitted.active = { ...admitted.active, op, token: randomUUID(), generation: ++admitted.generation,
          yielded: false, effects: {}, checkpoint: { phase: "bootstrap" } };
        records.set(key, JSON.stringify(admitted));
      } else if (race === "input") {
        op.inputDigest = "f".repeat(64);
      } else {
        op.operationId = "f".repeat(64);
      }
      records.set(bookKey, JSON.stringify(waiting));
    };
    const result = await executeAdminBash(owner, "waiting", calculation);
    assert.equal(result.status, race === "lost-ack" ? "failed" : "uncertain");
    assert.equal(attempts, 1);
    const receipt = receiptBook().find(row => row.toolCallId === "waiting");
    assert.equal(receipt.state, race === "lost-ack" ? "terminal" : "queued");
    if (race === "admission") {
      const read = await getAdminOperationRead(owner, owner.assistantId, "waiting", true);
      assert.equal(read.activeClaim, true);
      assert.equal(read.terminal, false);
      assert.equal(read.operation.status, "running");
    } else {
      assert.deepEqual(workspace(), retained);
    }
    assert.equal(providerCounts.launch, undefined);
  });
}

test("wait expiry terminally fails only the positively unadmitted caller", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const gate = pausedAtWire(value => { pauseNamed = value; });
  const first = loadAdminMemory(identity());
  await gate.reached;
  const retained = workspace();
  const owner = identity();
  onRead = key => {
    if (key.includes(":turn:")) {
      onRead = undefined;
      t.mock.timers.tick(60_001);
    }
  };
  try {
    const result = await executeAdminBash(owner, "waiting", calculation);
    assert.equal(result.status, "failed");
    assert.match(result.message, /busy/);
    assert.equal((await getAdminOperationRead(owner, owner.assistantId, "waiting")).terminal, true);
    assert.equal(providerCounts.launch, undefined);
    assert.deepEqual(workspace(), retained);
  } finally { gate.release(); }
  assert.equal((await first).status, "empty");
});

test("a legacy queued receipt without non-admission proof is left intact on exit", async () => {
  throttle.create = 1;
  onRateResponse = () => { onRateResponse = undefined; loseRetryGrant = true; };
  await loadAdminMemory(identity());
  const owner = identity();
  onMutation = () => {
    const found = [...records.entries()].find(([, value]) =>
      JSON.parse(value).receipts?.some(receipt => receipt.toolCallId === "legacy"));
    if (found) {
      onMutation = undefined;
      const [key, raw] = found;
      const book = JSON.parse(raw);
      delete book.receipts[0].admission;
      records.set(key, JSON.stringify(book));
    }
  };
  assert.equal((await executeAdminBash(owner, "legacy", calculation)).status, "uncertain");
  const legacy = receiptBook().find(receipt => receipt.toolCallId === "legacy");
  assert.equal(legacy.state, "queued");
  assert.equal(legacy.outcome, undefined);
  assert.equal((await getAdminOperationRead(owner, owner.assistantId, "legacy", true)).terminal, true);
});

test("a log outage retains uncertain evidence until the pinned command exit can be read", async () => {
  const owner = identity();
  await loadAdminMemory(owner);
  commandMode = "unknown";
  logMode = "outage";
  const result = await executeAdminBash(owner, "command", calculation);
  assert.equal(result.status, "uncertain");
  const before = providerCounts.stopWire;
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(providerCounts.stopWire, before);
  assert.equal(providerCounts.kill, undefined);
  commandMode = "foreign-live";
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(providerCounts.stopWire, before);
  assert.equal(providerCounts.kill, undefined);
  commandMode = "terminal";
  provider.commands.get("detached").exitCode = 0;
  assert.equal((await loadAdminMemory(identity())).status, "empty");
  const read = await getAdminOperationRead(owner, owner.assistantId, "command");
  assert.equal(read.terminal, true);
  assert.equal(read.operation.status, "failed");
  assert.equal(read.operation.exitCode, 0);
  assert.match(read.operation.message, /logs could not be collected/i);
  assert.equal(providerCounts.kill, undefined);
});

test("a stopped session still supplies the exact command exit after a log outage", async () => {
  const owner = identity();
  await loadAdminMemory(owner);
  commandMode = "unknown";
  logMode = "outage";
  assert.equal((await executeAdminBash(owner, "command", calculation)).status, "uncertain");
  end();
  commandMode = "terminal";
  provider.commands.get("detached").exitCode = 0;
  assert.equal((await loadAdminMemory(identity())).status, "empty");
  const read = await getAdminOperationRead(owner, owner.assistantId, "command");
  assert.equal(read.terminal, true);
  assert.equal(read.operation.status, "failed");
  assert.equal(read.operation.exitCode, 0);
  assert.match(read.operation.message, /logs could not be collected/i);
  assert.equal(providerCounts.kill, undefined);
});

test("healthy logs and a stopped session recover without an available command exit", async () => {
  const owner = identity();
  await loadAdminMemory(owner);
  commandMode = "unknown";
  assert.equal((await executeAdminBash(owner, "command", calculation)).status, "uncertain");
  end();
  assert.equal((await loadAdminMemory(identity())).status, "empty");
  assert.equal((await loadAdminMemory(identity())).status, "empty");
  const read = await getAdminOperationRead(owner, owner.assistantId, "command");
  assert.equal(read.terminal, true);
  assert.equal(read.operation.status, "uncertain");
  assert.equal(read.operation.exitCode, null);
  assert.equal(read.operation.stdout, "42\n");
  assert.equal(providerCounts.kill, undefined);
  assert.equal(workspace().active, undefined);
});

test("an interrupted stream retains bounded output and cannot verify a complete-looking report", async () => {
  const owner = identity();
  await loadAdminMemory(owner);
  const [key, raw] = [...records.entries()].find(([key]) => key.includes(":turn:"));
  const book = JSON.parse(raw);
  const artifacts = ["returns", "sales"].map((sourceKind, index) => ({
    sourceKind, artifactId: `analysis_${String(index).repeat(64)}`, digest: String(index).repeat(64),
  }));
  for (const artifact of artifacts) {
    const toolCallId = artifact.sourceKind;
    book.receipts.push({ kind: "stage", owner, toolCallId, operationId: operationIdFor(owner, toolCallId),
      inputDigest: artifact.digest, state: "terminal", createdAt: now(),
      input: { ...artifact, bytes: 1, expiresAt: now() + 60_000 },
      outcome: { kind: "stage", output: { artifactId: artifact.artifactId } },
    });
  }
  records.set(key, JSON.stringify(book));
  const request = { kind: "return-rate" };
  const report = {
    schemaVersion: 1, request, helperVersion: "return-rate@1", sourceCurrency: "USD", totalRowCount: 0,
    sources: artifacts.map(artifact => ({ ...artifact, responseWindow: null,
      coverage: { fetchedCount: 0, state: "complete", reasons: [] } })),
    coverage: { state: "complete", reasons: [] },
    selection: { status: "completed", decision: "approved", timestamp: "createdAt" },
    measure: "Return units per unit sold in the reporting window", outcome: "calculated", counts: {}, rows: [],
  };
  reportLog = JSON.stringify(report);
  const input = { mode: "report", reportKind: request.kind, description: "Return rate",
    artifactIds: artifacts.map(artifact => artifact.artifactId) };
  const complete = await executeAdminBash(owner, "complete-report", input);
  assert.equal(complete.status, "completed", complete.message);
  assert.equal(complete.verified, true);
  logMode = "interrupted";
  const failed = await executeAdminBash(owner, "interrupted-report", input);
  assert.equal(failed.status, "failed", failed.message);
  const read = await getAdminOperationRead(owner, owner.assistantId, "interrupted-report");
  assert.equal(read.terminal, true);
  assert.equal(read.operation.exitCode, 0);
  assert.equal(read.operation.report, undefined);
  assert.equal(read.operation.stdout, reportLog);
  assert.equal(read.operation.truncated, false);
  assert.match(read.operation.message, /logs could not be collected/i);
  assert.equal(providerCounts.kill, undefined);
});

test("an incomplete replacement 429 cannot authorize the third named dispatch", async () => {
  throttle.create = 2;
  onRateResponse = () => { throttle.truncated = providerCounts.createWire === 2; };
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  const retained = workspace();
  const retry = retained.active.checkpoint.intent.retry;
  assert.equal(retry.ordinal, 2);
  assert.equal(retry.status, undefined);
  assert.equal(retry.prior.status, "rate-limited");
  provider = { name: retained.name, tags: { "shipshop-creation": retained.creationMarker }, sessions: [], snapshots: [], commands: new Map() };
  begin();
  end();
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(providerCounts.createWire, 2);
  assert.deepEqual(workspace(), retained);
});

test("a durable 429 waits for a fresh operation budget before another dispatch", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  throttle.create = 1;
  onRateResponse = () => {
    onRateResponse = undefined;
    t.mock.timers.tick(175_500);
  };
  assert.equal((await loadAdminMemory(identity())).status, "unavailable");
  assert.equal(providerCounts.createWire, 1);
  const retry = workspace().active.checkpoint.intent.retry;
  assert.equal(retry.retryAt, Date.now() + 1);
  t.mock.timers.tick(1);
  assert.equal((await loadAdminMemory(identity())).status, "empty");
  assert.equal(providerCounts.createWire, 2);
});

test("a legacy receipt disappearing during quarantine does not become proof of non-admission", async () => {
  await saveAdminMemory(identity(), "save", preference("Week", "ISO weeks"));
  provider.snapshots.at(-1).file = null;
  await loadAdminMemory(identity());
  const owner = identity();
  assert.equal((await executeAdminBash(owner, "legacy", calculation)).status, "failed");
  const [key, raw] = [...records.entries()].find(([, value]) =>
    JSON.parse(value).receipts?.some(receipt => receipt.toolCallId === "legacy"));
  const book = JSON.parse(raw);
  book.receipts[0].state = "queued";
  delete book.receipts[0].admission;
  delete book.receipts[0].outcome;
  records.set(key, JSON.stringify(book));
  let reads = 0;
  onRead = reading => {
    if (reading === key && ++reads === 2) records.delete(key);
  };
  assert.equal((await executeAdminBash(owner, "legacy", calculation)).status, "uncertain");
  assert.equal(records.has(key), false);
  assert.equal(providerCounts.launch, undefined);
});
