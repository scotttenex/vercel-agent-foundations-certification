import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { operationIdFor } from "../lib/admin-workspace-store.ts";

const lib = new URL("../lib/", import.meta.url);
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(lib.href) && specifier.startsWith(".")) {
    return { url: new URL(specifier + ".ts", context.parentURL).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const {
  AdminSessionError, adminSessionKey, adminSessionScript, createAdminConversation, readAdminSession, publicAdminSession,
  reserveAdminTurn, attachAdminRun, finishAdminTurn, failUnadmittedAdminTurn, claimAdminWake, releaseAdminWake, repairAdminAssistantParts,
  readAdminConversationMemory, checkpointAdminConversationMemory, updateAdminConversationMemory,
  readAdminRunMemory, recordAdminMemorySave,
  ADMIN_ANALYSIS_MESSAGE_BYTES, markAdminStepLimit,
} = await import("../lib/admin-session.ts");
hooks.deregister();

const records = new Map();
const unavailable = "internal storage failure";
let lostWrite;
let beforeCompare;
let owner;
beforeEach(() => {
  records.clear();
  lostWrite = false;
  beforeCompare = undefined;
  owner = { id: crypto.randomUUID(), ownerHash: "d".repeat(64), expiresAt: Date.now() + 60000 };
  process.env.KV_REST_API_URL = "https://redis.invalid";
  process.env.KV_REST_API_TOKEN = "offline";
});

// Only stub Redis' atomic compare-and-set. Run all state transitions and
// serialization against the actual adapter, including conflicting snapshots.
globalThis.fetch = async (url, init) => {
  const [command, script, count, key, previous, next, expiresAt] = JSON.parse(init.body);
  assert.deepEqual([url, init.method, init.cache, command, script, count],
    [process.env.KV_REST_API_URL, "POST", "no-store", "EVAL", adminSessionScript, "1"]);
  assert.match(key, /^shipshop:admin:chat:[a-f0-9]{64}$/);
  if (next && beforeCompare) await beforeCompare(JSON.parse(next));
  if (next && (records.get(key) ?? "") === previous) {
    assert.equal(Number(expiresAt), JSON.parse(next).expiresAt);
    records.set(key, next);
    if (lostWrite) { lostWrite = false; throw new Error(unavailable); }
  }
  return Response.json({ result: records.get(key) ?? "" });
};

const status = code => error => error instanceof AdminSessionError && error.status === code && !error.message.includes(unavailable);
const user = (id = "request", text = "Show sales") => ({ role: "user", id, parts: [{ type: "text", text }] });
const answer = (id, text = "Sales data") => ({ role: "assistant", id, parts: [{ type: "text", text }] });
function context(session) {
  const { id, authId, ownerHash, activeMessageId: messageId } = session;
  return { id, authId, ownerHash, messageId, assistantId: session.turns[messageId].assistantId, runId: "run-" + session.revision };
}

test("each conversation is bound to the login and secret hash with a fixed expiry and a minimal projection", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const a = await createAdminConversation(owner);
  const b = await createAdminConversation(owner);
  assert.notEqual(a.id, b.id);
  assert.deepEqual(publicAdminSession(a), {
    id: a.id, revision: 0, messages: [], expiresAt: owner.expiresAt,
    interruptedAssistantIds: [], activeTurn: undefined, lastTurnState: undefined,
  });
  for (const forged of [{ ...a, authId: b.id }, { ...a, ownerHash: "b".repeat(64) }]) {
    await assert.rejects(readAdminSession(forged), status(404));
    records.set(adminSessionKey(forged), records.get(adminSessionKey(a)));
    await assert.rejects(readAdminSession(forged), status(404));
    await assert.rejects(reserveAdminTurn(forged, 0, user()), status(404));
  }
  t.mock.timers.tick(100);
  const reserved = await reserveAdminTurn(a, 0, user());
  assert.equal(reserved.expiresAt, owner.expiresAt);
  assert.equal((await readAdminSession(b)).revision, 0);
  t.mock.timers.tick(60000);
  await assert.rejects(readAdminSession(a), status(404));
  await assert.rejects(finishAdminTurn(context(reserved), undefined, "failed"), status(404));
  await assert.rejects(createAdminConversation(owner), status(401));
});

test("competing tabs and duplicate retries reserve one message, run and assistant across lost write replies", async () => {
  const conversation = await createAdminConversation(owner);
  lostWrite = true;
  await assert.rejects(reserveAdminTurn(conversation, 0, user()), status(503));
  const retries = await Promise.all(Array.from({ length: 8 }, () => reserveAdminTurn(conversation, 0, user())));
  assert.equal(new Set(retries.map(s => s.turns.request.assistantId)).size, 1);
  assert.deepEqual(retries[0].messages, [user()]);
  assert.equal(retries[0].revision, 1);
  const turn = context(retries[0]);
  await assert.rejects(reserveAdminTurn(conversation, 0, user("request", "changed")), status(409));
  await assert.rejects(reserveAdminTurn(conversation, 1, user("busy")), status(409));
  const bindings = await Promise.allSettled(["run-1", "run-2"].map(id => attachAdminRun(turn, id)));
  assert.equal(bindings.filter(b => b.status === "fulfilled").length, 1);
  turn.runId = (await readAdminSession(turn)).turns.request.runId;
  await assert.rejects(failUnadmittedAdminTurn(turn), status(409));
  await assert.rejects(finishAdminTurn({ ...turn, runId: "foreign" }, undefined, "completed"), status(409));
  await assert.rejects(finishAdminTurn({ ...turn, assistantId: "foreign" }, undefined, "failed"), status(409));
  await assert.rejects(finishAdminTurn(turn, answer("foreign"), "completed"), status(409));
  const wakes = await Promise.all(Array.from({ length: 8 }, () => claimAdminWake(turn, turn.runId)));
  assert.equal(wakes.filter(Boolean).length, 1);
  const message = answer(turn.assistantId);
  message.parts.push({ type: "tool-getAllCategories", state: "output-available", input: {}, output: { categories: [] } });
  lostWrite = true;
  await assert.rejects(finishAdminTurn(turn, message, "completed"), status(503));
  const saved = await finishAdminTurn(turn, answer(turn.assistantId, "rewrite"), "failed");
  assert.deepEqual(saved.messages, [user(), message]);
  assert.equal(saved.lastTurnState, "completed");
  assert.equal(saved.revision, 2);
  assert.equal(saved.activeMessageId, undefined);
  assert.equal(await claimAdminWake(turn, turn.runId), false);
  assert.deepEqual(await reserveAdminTurn(conversation, 0, user()), saved);
  await assert.rejects(attachAdminRun(turn, "new-run"), status(409));
  await assert.rejects(reserveAdminTurn(saved, 0, user("stale")), status(409));
  await assert.rejects(reserveAdminTurn(saved, 2, user(turn.assistantId)), status(409));
  const tabs = await Promise.allSettled(["first", "second"].map(id => reserveAdminTurn(saved, 2, user(id))));
  assert.equal(tabs.filter(t => t.status === "fulfilled").length, 1);
  assert.equal(tabs.find(t => t.status === "rejected").reason.status, 409);
});

test("finalization before attachment is immutable, even with a prototype-shaped message ID", async () => {
  const session = await createAdminConversation(owner);
  const turn = context(await reserveAdminTurn(session, 0, user("__proto__")));
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    finishAdminTurn(turn, answer(turn.assistantId, String(i)), "completed")));
  assert.equal(new Set(results.map(r => r.messages[1].parts[0].text)).size, 1);
  const attached = await attachAdminRun(turn, turn.runId);
  assert.equal(attached.revision, 2);
  assert.equal(attached.turns.__proto__.state, "completed");
  await assert.rejects(attachAdminRun(turn, "replacement"), status(409));
  const stranded = context(await reserveAdminTurn(session, 2, user("constructor")));
  await assert.rejects(attachAdminRun(stranded, turn.runId), status(409));
  await failUnadmittedAdminTurn(stranded);
  await assert.rejects(attachAdminRun(stranded, "late"), status(409));
  await assert.rejects(finishAdminTurn(stranded, undefined, "failed"), status(409));
});

test("oversized responses release the turn with a bounded interrupted assistant and preserve admission limits", async () => {
  const session = await createAdminConversation(owner);
  for (const parts of [[{ type: "text", text: "a".repeat(262145) }], Array(101).fill({ type: "text", text: "part" })]) {
    const { revision } = await readAdminSession(session);
    const turn = context(await reserveAdminTurn(session, revision, user("msg" + revision)));
    const saved = await finishAdminTurn(turn, { ...answer(turn.assistantId), parts }, "completed");
    assert.equal(saved.lastTurnState, "failed");
    assert.equal(saved.activeMessageId, undefined);
    assert.equal(saved.messages.at(-1).parts.length, 1);
    assert.ok(saved.messages.at(-1).parts[0].text.length < 100);
    assert.ok(publicAdminSession(saved).interruptedAssistantIds.includes(turn.assistantId));
  }
  const large = context(await reserveAdminTurn(session, 4, user("large")));
  await finishAdminTurn(large, answer(large.assistantId, "a".repeat(131072)), "completed");
  await assert.rejects(reserveAdminTurn(session, 6, user("extra")), status(413));
  assert.equal((await readAdminSession(session)).revision, 6);
});

test("a lost step-limit acknowledgement can retry and preserve one notice beside bounded lookup results", async () => {
  const session = await createAdminConversation(owner);
  const turn = context(await reserveAdminTurn(session, 0, user()));
  await attachAdminRun(turn, turn.runId);
  lostWrite = true;
  await assert.rejects(markAdminStepLimit(turn), status(503));
  await markAdminStepLimit(turn);
  const marked = await readAdminSession(turn);
  assert.equal(marked.turns.request.incompleteReason, "step-limit");
  assert.equal(marked.revision, 1);
  assert.doesNotMatch(JSON.stringify(publicAdminSession(marked)), /incompleteReason/);
  const lookup = { type: "tool-getAllCategories", toolCallId: "read", state: "output-available", input: {}, output: { categories: [] } };
  const reply = answer(turn.assistantId, "p".repeat(262145));
  reply.parts.push(lookup);
  const saved = await finishAdminTurn(turn, reply, "completed");
  assert.equal(saved.lastTurnState, "failed");
  assert.deepEqual(saved.messages.at(-1).parts[0], lookup);
  assert.deepEqual(saved.messages.at(-1).parts.slice(1).map(part => [part.type, part.state]), [["text", "streaming"]]);
  assert.match(saved.messages.at(-1).parts[1].text, /step limit/i);
  assert.deepEqual(await finishAdminTurn(turn, reply, "completed"), saved);
});

test("admission reserves a complete analysis reply within the history limit", async () => {
  const session = await createAdminConversation(owner);
  const limit = 128 * 1024 - ADMIN_ANALYSIS_MESSAGE_BYTES - 1;
  const exactly = user("maximum", "a".repeat(limit - Buffer.byteLength(JSON.stringify([user("maximum", "")]))));
  await assert.rejects(reserveAdminTurn(session, 0, user("maximum", exactly.parts[0].text + "a")), status(413));
  const pending = await reserveAdminTurn(session, 0, exactly);
  assert.deepEqual(pending.pendingAdmissionHistory, [exactly]);
  assert.ok(!Object.hasOwn(publicAdminSession(pending), "pendingAdmissionHistory"));

  // Leave room for the follow-up when an analysis turn reaches its own limit.
  const smaller = await createAdminConversation(owner);
  const turn = context(await reserveAdminTurn(smaller, 0, user("analysis", "a".repeat(70 * 1024))));
  const emptyReplyBytes = Buffer.byteLength(JSON.stringify(answer(turn.assistantId, "")));
  const maximumReply = answer(turn.assistantId, "a".repeat(ADMIN_ANALYSIS_MESSAGE_BYTES - emptyReplyBytes));
  assert.equal(Buffer.byteLength(JSON.stringify(maximumReply)), ADMIN_ANALYSIS_MESSAGE_BYTES);
  await finishAdminTurn(turn, maximumReply, "completed");
  assert.equal((await reserveAdminTurn(smaller, 2, user("follow"))).messages.length, 3);
});

test("concurrent preloads keep the first checkpoint while corrections refresh the private cache", async () => {
  const session = await createAdminConversation(owner);
  const turn = context(await reserveAdminTurn(session, 0, user()));
  assert.equal(await readAdminConversationMemory(turn), undefined);
  const empty = { status: "empty", context: "" };
  const unavailable = { status: "unavailable", context: "", notice: "Memory could not be loaded." };
  const writes = await Promise.all([checkpointAdminConversationMemory(turn, unavailable), checkpointAdminConversationMemory(turn, empty)]);
  assert.deepEqual(writes, [unavailable, unavailable]);
  const correction = { status: "loaded", context: "Calendar weeks", revision: 2 };
  assert.deepEqual(await updateAdminConversationMemory(turn, correction), correction);
  assert.deepEqual(await updateAdminConversationMemory(turn, { ...correction, revision: 1, context: "Old preference" }), correction);
  assert.deepEqual(await checkpointAdminConversationMemory(turn, unavailable), unavailable);
  assert.deepEqual(await readAdminConversationMemory(turn), correction);
  await assert.rejects(readAdminConversationMemory({ ...turn, assistantId: "other" }), status(409));
  assert.ok(!JSON.stringify(publicAdminSession(await readAdminSession(turn))).includes("Calendar weeks"));
  assert.equal((await readAdminSession(turn)).revision, 1);
});

test("a lost preload CAS reply preserves the selection for the owned run", async () => {
  const session = await createAdminConversation(owner);
  const turn = context(await reserveAdminTurn(session, 0, user()));
  const unavailable = { status: "unavailable", context: "", notice: "Saved context could not be loaded." };
  await attachAdminRun(turn, turn.runId);
  lostWrite = true;
  await assert.rejects(checkpointAdminConversationMemory(turn, unavailable), status(503));
  assert.deepEqual(await checkpointAdminConversationMemory(turn), unavailable);
  assert.deepEqual(await checkpointAdminConversationMemory(turn, { status: "empty", context: "" }), unavailable);
  for (const invalid of [{ ...turn, runId: "other-run" }, { ...turn, assistantId: "other-assistant" }]) {
    await assert.rejects(checkpointAdminConversationMemory(invalid), status(409));
    await assert.rejects(checkpointAdminConversationMemory(invalid, unavailable), status(409));
  }
  const snapshot = await readAdminSession(turn);
  assert.deepEqual(snapshot.memory, unavailable);
  assert.doesNotMatch(JSON.stringify(publicAdminSession(snapshot)), /Saved context could not be loaded|preloadMemory/);
});

for (const refreshed of [{ status: "empty", context: "" }, { status: "loaded", context: "Calendar weeks", revision: 2 }]) {
  test(`the next preload retries unversioned unavailable memory and caches ${refreshed.status}`, async () => {
    const session = await createAdminConversation(owner);
    const turn = context(await reserveAdminTurn(session, 0, user()));
    const unavailable = { status: "unavailable", context: "", notice: "Saved context could not be loaded." };
    assert.deepEqual(await checkpointAdminConversationMemory(turn, unavailable), unavailable);
    assert.deepEqual(await readAdminConversationMemory(turn), unavailable);
    assert.deepEqual(await checkpointAdminConversationMemory(turn), unavailable);
    const saved = await finishAdminTurn(turn, undefined, "completed");
    const follow = context(await reserveAdminTurn(saved, saved.revision, user("follow")));
    assert.equal(await checkpointAdminConversationMemory(follow), undefined);
    assert.deepEqual(await checkpointAdminConversationMemory(follow, refreshed), refreshed);
    assert.deepEqual(await checkpointAdminConversationMemory(follow), refreshed);
    assert.deepEqual(await checkpointAdminConversationMemory(turn), unavailable);
  });
}

test("an attached turn without a preload checkpoint pins a shared cache hit", async () => {
  const session = await createAdminConversation(owner);
  const turn = context(await reserveAdminTurn(session, 0, user()));
  const cached = { status: "loaded", context: "Fiscal weeks", revision: 1 };
  await attachAdminRun(turn, turn.runId);
  await updateAdminConversationMemory(turn, cached);
  assert.deepEqual(await checkpointAdminConversationMemory(turn), cached);
  const correction = { status: "loaded", context: "Calendar weeks", revision: 2 };
  await updateAdminConversationMemory(turn, correction);
  assert.deepEqual(await checkpointAdminConversationMemory(turn), cached);
  const snapshot = await readAdminSession(turn);
  assert.deepEqual(snapshot.memory, correction);
  assert.doesNotMatch(JSON.stringify(publicAdminSession(snapshot)), /Fiscal weeks|Calendar weeks|preloadMemory/);
});

test("a preload CAS returns a racing higher unavailable save result and respects the frozen floor", async () => {
  const session = await createAdminConversation(owner);
  const turn = context(await reserveAdminTurn(session, 0, user()));
  const saved = await finishAdminTurn(turn, {
    id: turn.assistantId, role: "assistant", parts: [savedMemoryPart(turn, "save", 2)],
  }, "completed");
  const follow = context(await reserveAdminTurn(saved, saved.revision, user("follow")));
  const candidate = { status: "loaded", context: "Revision two", revision: 2 };
  const racing = { status: "unavailable", context: "", revision: 3, notice: "Revision three could not be loaded." };
  beforeCompare = async proposed => {
    assert.deepEqual(proposed.memory, candidate);
    beforeCompare = undefined;
    await updateAdminConversationMemory(follow, racing);
  };
  assert.deepEqual(await checkpointAdminConversationMemory(follow, candidate), racing);
  assert.deepEqual(await checkpointAdminConversationMemory(follow, { status: "empty", context: "" }), racing);
  assert.deepEqual(await readAdminConversationMemory(follow), racing);
  assert.deepEqual(await checkpointAdminConversationMemory(follow), racing);
});

function savedMemoryPart(turn, toolCallId, revision) {
  return {
    type: "tool-saveMemory", state: "output-available", toolCallId,
    input: { key: "period", kind: "preference", text: "Calendar weeks" },
    output: {
      operationId: operationIdFor(turn, toolCallId),
      assistantId: turn.assistantId, toolCallId, status: "saved", revision, key: "period",
    },
  };
}

test("redelivery after a lost save refresh CAS reply repairs the exact unavailable revision", async () => {
  const session = await createAdminConversation(owner);
  const turn = context(await reserveAdminTurn(session, 0, user()));
  const preload = { status: "loaded", context: "Fiscal weeks", revision: 1 };
  const correction = { status: "loaded", context: "Use ISO weeks.", revision: 2 };
  const unavailable = { status: "unavailable", context: "" };
  const foreign = { status: "loaded", context: "Other run's correction", revision: 3 };
  const receipt = savedMemoryPart(turn, "save", 2).output;
  await checkpointAdminConversationMemory(turn, preload);

  lostWrite = true;
  await assert.rejects(recordAdminMemorySave(turn, "save", receipt, unavailable), status(503));
  const pending = await readAdminRunMemory(turn);
  assert.equal(pending.status, "unavailable");
  assert.equal(pending.revision, receipt.revision);
  assert.equal(pending.context, "");

  await recordAdminMemorySave(turn, "save", receipt, foreign);
  assert.deepEqual(await readAdminConversationMemory(turn), foreign);
  assert.deepEqual(await readAdminRunMemory(turn), pending);
  await recordAdminMemorySave(turn, "save", receipt, correction);
  assert.deepEqual(await readAdminRunMemory(turn), correction);

  await recordAdminMemorySave(turn, "save", receipt, unavailable);
  await recordAdminMemorySave(turn, "save", receipt, { ...correction, context: "Duplicate revision text" });
  assert.deepEqual(await readAdminRunMemory(turn), correction);
  assert.deepEqual(await readAdminConversationMemory(turn), foreign);
  assert.deepEqual(await checkpointAdminConversationMemory(turn), preload);
});

test("private memory keeps the highest confirmed correction across CAS races and redelivery", async () => {
  const session = await createAdminConversation(owner);
  const turn = context(await reserveAdminTurn(session, 0, user()));
  const preload = { status: "loaded", context: "Fiscal weeks", revision: 1 };
  const older = { status: "loaded", context: "Calendar weeks", revision: 2 };
  const newer = { status: "loaded", context: "ISO weeks", revision: 3 };
  const foreign = { status: "loaded", context: "Foreign correction", revision: 4 };
  await checkpointAdminConversationMemory(turn, preload);
  const first = savedMemoryPart(turn, "first", 2).output;
  const second = savedMemoryPart(turn, "second", 3).output;
  beforeCompare = async proposed => {
    assert.deepEqual(proposed.turns[turn.messageId].savedMemory, older);
    beforeCompare = undefined;
    await recordAdminMemorySave(turn, "second", second, newer);
  };
  await recordAdminMemorySave(turn, "first", first, older);
  await recordAdminMemorySave(turn, "first", first, foreign);
  assert.deepEqual(await readAdminRunMemory(turn), newer);
  assert.deepEqual(await readAdminConversationMemory(turn), foreign);
  assert.deepEqual(await checkpointAdminConversationMemory(turn), preload);
  await assert.rejects(recordAdminMemorySave(turn, "first", second, newer), status(409));
  await assert.rejects(readAdminRunMemory({ ...turn, runId: "foreign-run" }), status(409));
  const snapshot = await readAdminSession(turn);
  assert.doesNotMatch(JSON.stringify(publicAdminSession(snapshot)), /ISO weeks|Foreign correction|savedMemory/);
});

test("new turns recover the highest saved memory revision from legacy conversation history", async () => {
  const session = await createAdminConversation(owner);
  const request = user();
  const turn = context(await reserveAdminTurn(session, 0, request));
  await checkpointAdminConversationMemory(turn, { status: "loaded", context: "Fiscal weeks", revision: 1 });
  const legacy = await finishAdminTurn(turn, {
    id: turn.assistantId, role: "assistant",
    parts: [savedMemoryPart(turn, "save", 2), savedMemoryPart(turn, "older-save", 1)],
  }, "failed");
  assert.equal(legacy.memoryRequiredRevision, undefined);
  assert.deepEqual(await reserveAdminTurn(legacy, 0, request), legacy);

  const reserved = await reserveAdminTurn(legacy, legacy.revision, user("follow"));
  const follow = context(reserved);
  assert.equal(await checkpointAdminConversationMemory(follow), undefined);
  assert.equal(reserved.memoryRequiredRevision, 2);
  assert.equal(reserved.turns.follow.memoryRequiredRevision, 2);
  assert.equal(Object.hasOwn(publicAdminSession(reserved), "memoryRequiredRevision"), false);
  assert.equal(Object.hasOwn(publicAdminSession(reserved).activeTurn, "memoryRequiredRevision"), false);
  const refreshed = { status: "loaded", context: "Calendar weeks", revision: 2 };
  await checkpointAdminConversationMemory(follow, refreshed);
  assert.deepEqual(await checkpointAdminConversationMemory(follow), refreshed);
});

test("an older repair before admission cannot hide a newer canonical legacy save", async () => {
  const session = await createAdminConversation(owner);
  const turn = context(await reserveAdminTurn(session, 0, user()));
  await checkpointAdminConversationMemory(turn, { status: "loaded", context: "Fiscal weeks", revision: 1 });
  const older = savedMemoryPart(turn, "older-save", 1);
  const unresolved = { ...older, output: { ...older.output, status: "uncertain" } };
  const legacy = await finishAdminTurn(turn, {
    id: turn.assistantId, role: "assistant", parts: [unresolved, savedMemoryPart(turn, "newer-save", 2)],
  }, "failed");
  const repaired = await repairAdminAssistantParts(legacy, [{
    context: turn, replacements: [{ previous: unresolved, next: older }],
  }]);
  assert.equal(repaired.memoryRequiredRevision, 1);
  const reserved = await reserveAdminTurn(repaired, repaired.revision, user("follow"));
  assert.equal(reserved.memoryRequiredRevision, 2);
  assert.equal(reserved.turns.follow.memoryRequiredRevision, 2);
  assert.equal(await checkpointAdminConversationMemory(context(reserved)), undefined);
});

test("invalid, preliminary, and foreign saved memory frames do not set a legacy floor", async () => {
  const session = await createAdminConversation(owner);
  const turn = context(await reserveAdminTurn(session, 0, user()));
  const cached = { status: "loaded", context: "Fiscal weeks", revision: 1 };
  await checkpointAdminConversationMemory(turn, cached);
  const invalid = savedMemoryPart(turn, "invalid", 10);
  delete invalid.output.key;
  const mismatched = savedMemoryPart(turn, "mismatched", 10);
  mismatched.output.toolCallId = "another-call";
  const legacy = await finishAdminTurn(turn, {
    id: turn.assistantId, role: "assistant",
    parts: [
      invalid, mismatched,
      { ...savedMemoryPart(turn, "preliminary", 10), preliminary: true },
      savedMemoryPart({ ...turn, id: "foreign-conversation" }, "foreign", 10),
    ],
  }, "completed");
  const orphan = { ...turn, assistantId: "unowned-assistant" };
  legacy.messages.push({ id: orphan.assistantId, role: "assistant", parts: [savedMemoryPart(orphan, "orphan", 10)] });
  legacy.messages[0].parts.push(savedMemoryPart(turn, "user-frame", 10));
  records.set(adminSessionKey(legacy), JSON.stringify(legacy));

  const reserved = await reserveAdminTurn(legacy, legacy.revision, user("follow"));
  assert.equal(reserved.memoryRequiredRevision, undefined);
  assert.equal(reserved.turns.follow.memoryRequiredRevision, undefined);
  assert.deepEqual(await checkpointAdminConversationMemory(context(reserved)), cached);
});

test("wake release requires the exact claim identity and cannot clear a later owner", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  owner.expiresAt = Date.now() + 120000;
  const session = await createAdminConversation(owner);
  const turn = context(await reserveAdminTurn(session, 0, user()));
  await attachAdminRun(turn, turn.runId);
  const first = await claimAdminWake(turn, turn.runId);
  assert.equal(typeof first, "string");
  await releaseAdminWake(turn, turn.runId, "wrong-claim");
  assert.equal(await claimAdminWake(turn, turn.runId), false);
  t.mock.timers.tick(60000);
  const second = await claimAdminWake(turn, turn.runId);
  assert.equal(typeof second, "string");
  assert.notEqual(first, second);
  await releaseAdminWake(turn, turn.runId, first);
  assert.equal(await claimAdminWake(turn, turn.runId), false);
  await releaseAdminWake(turn, turn.runId, second);
  assert.equal(typeof await claimAdminWake(turn, turn.runId), "string");
});


test("a verified saved revision invalidates stale private context when reload is unavailable",async()=>{
  const session=await createAdminConversation(owner);
  const turn=context(await reserveAdminTurn(session,0,user()));
  await attachAdminRun(turn,turn.runId);
  await checkpointAdminConversationMemory(turn,{status:"loaded",context:"old preference",revision:1});
  const unavailable={status:"unavailable",context:"",revision:2,notice:"Updated context unavailable."};
  assert.deepEqual(await updateAdminConversationMemory(turn,unavailable),unavailable);
  assert.deepEqual(await updateAdminConversationMemory(turn,{status:"loaded",context:"old preference",revision:1}),unavailable);
  const recovered={status:"loaded",context:"new preference",revision:2};
  assert.deepEqual(await updateAdminConversationMemory(turn,recovered),recovered);
  assert.deepEqual(await updateAdminConversationMemory(turn,unavailable),recovered);
});
