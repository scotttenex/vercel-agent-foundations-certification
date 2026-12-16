import assert from "node:assert/strict";
import test from "node:test";
import { createUIMessageStreamResponse } from "ai";
import { createAdminClient } from "../lib/admin-client.ts";

const id = "bb3d6af3-ae5e-4ce7-97c7-d3c678395beb";
const user = { id: "u1", role: "user", parts: [{ type: "text", text: "Low stock please" }] };
const assistant = { id: "a1", role: "assistant", parts: [{ type: "text", text: "Inventory loaded" }] };
const session = (changes = {}) => Response.json({ id, revision: 0, messages: [], ...changes });
const activeTurn = { messageId: user.id, assistantId: assistant.id, runId: "run/1", state: "running" };
function stream() {
  return createUIMessageStreamResponse({ headers: { "x-workflow-run-id": activeTurn.runId, "x-admin-revision": "1" }, stream: new ReadableStream({ start(controller) {
    for (const chunk of [{ type: "start", messageId: assistant.id }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Inventory loaded" }, { type: "text-end", id: "t" }, { type: "finish" }]) controller.enqueue(chunk);
    controller.close();
  } }) });
}
function fixture(t, replies, saved) {
  const storage = new Map(saved ? [["shipshop:admin:conversation", saved]] : []);
  globalThis.sessionStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url: String(url), ...init });
    assert.equal(init.cache, "no-store");
    const reply = replies.shift();
    assert.ok(reply, `Unexpected request ${url}`);
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply() : reply;
  });
  const views = [];
  const client = createAdminClient(view => views.push(view));
  t.after(() => { client.stop(); delete globalThis.sessionStorage; });
  return { client, requests, views, storage };
}

test("admin chat streams, restores canonical context and stores only the conversation ID", async t => {
  const { client, requests, views, storage } = fixture(t, [session(), stream(), () => session({ revision: 2, messages: [JSON.parse(requests[1].body).message, assistant], lastTurnState: "completed" })]);
  await client.restore();
  await client.send("Low stock please");
  assert.equal(views.at(-1).phase, "ready");
  assert.deepEqual(views.at(-1).chat.messages, [JSON.parse(requests[1].body).message, assistant]);
  const submission = JSON.parse(requests[1].body);
  assert.equal(submission.id, id);
  assert.equal(submission.expectedRevision, 0);
  assert.equal(submission.message.parts[0].text, "Low stock please");
  assert.deepEqual([...storage], [["shipshop:admin:conversation", id]]);
});

test("refresh reconnects the owned active run without another message submission", async t => {
  const { client, requests, views } = fixture(t, [session({ revision: 1, messages: [user], activeTurn }), stream(), session({ revision: 2, messages: [user, assistant], lastTurnState: "completed" })], id);
  await client.restore();
  assert.equal(views.at(-1).phase, "ready");
  assert.ok(requests.some(request => request.url.includes("run%2F1/stream?id=")));
  assert.equal(requests.filter(request => request.method === "POST").length, 0);
  assert.equal(views.at(-1).chat.messages.filter(message => message.id === assistant.id).length, 1);
});

test("authentication loss removes sensitive history and saved identity", async t => {
  const { client, views, storage } = fixture(t, [session({ messages: [user, assistant] }), new Response(null, { status: 401 })], id);
  await client.restore();
  await client.retry();
  assert.equal(views.at(-1).phase, "unauthorized");
  assert.equal(views.at(-1).chat, undefined);
  assert.equal(storage.size, 0);
});

test("an unavailable conversation is not silently replaced", async t => {
  const { client, requests, views } = fixture(t, [new Response(null, { status: 404 })], id);
  await client.restore();
  assert.equal(views.at(-1).phase, "expired");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, undefined);
});

test("retry after an interrupted initial restore retains the saved conversation", async t => {
  const { client, requests, views } = fixture(t, [new TypeError("offline"), session({ messages: [user, assistant] })], id);
  await client.restore();
  assert.equal(views.at(-1).phase, "disconnected");
  await client.retry();
  assert.equal(views.at(-1).phase, "ready");
  assert.ok(requests.every(request => request.url === `/api/admin/chat/session?id=${id}`));
});

test("ambiguous sends reconcile before retry and never resend an accepted user message", async t => {
  let submitted;
  const replies = [session(), () => { throw new TypeError("offline"); }, () => session({ revision: 2, messages: [{ ...user, id: submitted.id }, assistant], lastTurnState: "completed" })];
  const { client, requests, views } = fixture(t, replies);
  await client.restore();
  await client.send("Low stock please");
  submitted = JSON.parse(requests[1].body).message;
  assert.equal(views.at(-1).phase, "disconnected");
  await client.retry();
  assert.equal(views.at(-1).phase, "ready");
  assert.equal(requests.filter(request => request.url === "/api/admin/chat").length, 1);
});

test("an explicitly retried unaccepted message retains its original ID", async t => {
  const { client, requests, views } = fixture(t, [session(), new TypeError("offline"), session(), stream(), session({ revision: 2, messages: [assistant], lastTurnState: "completed" })]);
  await client.restore();
  await client.send("Low stock please");
  const first = JSON.parse(requests[1].body);
  await client.retry();
  assert.deepEqual(JSON.parse(requests[3].body), first);
  // Canonical fixture omitted the user: retain ambiguity rather than claim success.
  assert.equal(views.at(-1).phase, "disconnected");
});

test("rejected messages retire their pending ID and block further submissions until reset", async t => {
  const { client, requests, views } = fixture(t, [session(), new Response(null, { status: 413 })]);
  await client.restore();
  await client.send("Low stock please");
  assert.equal(views.at(-1).phase, "full");
  await client.send("Try again");
  assert.equal(requests.length, 2);
});

test("reset discards old pending work and creates an independent conversation", async t => {
  const next = "be6d249f-4f48-4072-8913-2b4eccf1f538";
  const { client, requests, views, storage } = fixture(t, [session(), new TypeError("offline"), session({ id: next })]);
  await client.restore();
  await client.send("Low stock please");
  await client.reset();
  assert.equal(views.at(-1).chat.id, next);
  assert.equal(views.at(-1).phase, "ready");
  assert.equal(requests[2].body, "{}");
  assert.deepEqual([...storage.values()], [next]);
});
