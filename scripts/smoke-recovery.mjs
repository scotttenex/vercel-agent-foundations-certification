import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { parseJsonEventStream, uiMessageChunkSchema } from "ai";
import { checkStream, createShoppingSmokeClient, runSmoke } from "./shopping-smoke-client.mjs";

const user = text => ({ id: randomUUID(), role: "user", parts: [{ type: "text", text }] });

async function interrupt(response, kind) {
  let assistantId;
  const stream = parseJsonEventStream({ stream: response.body, schema: uiMessageChunkSchema });
  for await (const part of stream) {
    assert.ok(part.success);
    const chunk = part.value;
    if (chunk.type === "start") assistantId = chunk.messageId;
    const reached = kind === "text" ? chunk.type === "text-delta" && chunk.delta
      : chunk.type === "tool-input-start" || chunk.type === "tool-input-available";
    if (reached) {
      assert.ok(assistantId);
      // Exiting the iterator cancels the first connection without stopping the run.
      return { assistantId, toolCallId: chunk.toolCallId, prefix: chunk.delta };
    }
  }
  assert.fail(`Stream ended before the ${kind} interruption`);
}

async function checkDuplicate(client, body, runId, assistantId) {
  const response = await client.post(body);
  assert.equal(checkStream(response), runId);
  for await (const part of parseJsonEventStream({ stream: response.body, schema: uiMessageChunkSchema })) {
    assert.ok(part.success);
    assert.equal(part.value.type, "start");
    assert.equal(part.value.messageId, assistantId);
    return;
  }
  assert.fail("Duplicate POST must replay the original assistant");
}

async function checkAccess(client, other, body, runId) {
  for (const [tab, credentials] of [[client, "omit"], [other, "same-origin"]]) {
    const session = await tab.request(`/api/chat/session?id=${body.id}`, { credentials });
    assert.equal(session.status, 404);
    const stream = await tab.request(`/api/chat/${encodeURIComponent(runId)}/stream?id=${body.id}&startIndex=0`, { credentials });
    assert.equal(stream.status, 404);
    const post = await tab.request("/api/chat", {
      method: "POST", credentials, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(post.status, 404);
  }
}

export async function checkRecovery(kind, options) {
  const client = await createShoppingSmokeClient(options);
  const other = await createShoppingSmokeClient(options);
  const secondTab = await client.load();
  const { id, revision } = client.initial;
  const message = user(kind === "text"
    ? "In three short paragraphs, explain how you can help me compare store products and check availability. Do not look up products or use tools yet."
    : "Call searchProducts exactly once with limit 2 and no category filter. List the two matching products with their prices. Do not call other tools.");
  const body = { id, expectedRevision: revision, message };
  const connection = new AbortController();
  const response = await client.post(body, connection.signal);
  const runId = checkStream(response);
  assert.equal(response.headers.get("x-shopping-revision"), "1");
  const cut = await interrupt(response, kind);
  connection.abort();

  const active = await client.load();
  assert.equal(active.activeTurn?.runId, runId, "Refresh must find the interrupted run still active");
  assert.equal(active.activeTurn.messageId, message.id);
  assert.equal(active.activeTurn.assistantId, cut.assistantId);
  assert.deepEqual(active.messages, [message]);
  const { chat } = client.createChat(active);
  const competing = { id: secondTab.id, expectedRevision: secondTab.revision, message: user("Find hats instead") };
  const changed = { ...body, message: { ...user("Different content"), id: message.id } };
  await Promise.all([
    chat.resumeStream(),
    checkDuplicate(client, body, runId, cut.assistantId),
    client.post(competing).then(result => assert.equal(result.status, 409)),
    client.post(changed).then(result => assert.equal(result.status, 409)),
    checkAccess(client, other, body, runId),
  ]);
  if (chat.error) throw chat.error;
  assert.deepEqual(client.resumes[0], { runId, startIndex: "0" });
  assert.ok(client.resumes.every(request => request.runId === runId));
  assert.equal(client.runs.length, 0, "Refreshing must not submit a new message");

  function verify(messages) {
    assert.equal(messages.length, 2);
    assert.deepEqual(messages[0], message);
    const answer = messages[1];
    assert.equal(answer.role, "assistant");
    assert.equal(answer.id, cut.assistantId);
    const text = answer.parts.filter(p => p.type === "text").map(p => p.text).join("");
    assert.ok(text.trim());
    const lookups = answer.parts.filter(p => p.type.startsWith("tool-") || p.type === "dynamic-tool");
    if (kind === "text") {
      assert.ok(text.startsWith(cut.prefix));
      assert.equal(lookups.length, 0);
    } else {
      assert.equal(lookups.length, 1);
      assert.equal(lookups[0].type, "tool-searchProducts");
      assert.equal(lookups[0].toolCallId, cut.toolCallId);
      assert.equal(lookups[0].state, "output-available");
      assert.equal(lookups[0].output.error, undefined);
      assert.equal(lookups[0].output.products.length, 2);
    }
    return text;
  }

  const text = verify(chat.messages);
  const saved = await client.load();
  assert.equal(saved.revision, 2);
  assert.ok(!saved.activeTurn);
  assert.equal(saved.lastTurnState, "completed");
  assert.equal(verify(client.createChat(saved).chat.messages), text);
  assert.equal((await client.post(competing)).status, 409);
  await checkDuplicate(client, body, runId, cut.assistantId);
  assert.deepEqual(await client.load(), saved);
}

if (import.meta.main) {
  await runSmoke("Shopping recovery", async () => {
    for (const kind of ["tool", "text"]) {
      await checkRecovery(kind);
      console.log(`Passed ${kind} disconnect, authenticated replay, duplicate and stale submissions, and reload.`);
    }
  });
}
