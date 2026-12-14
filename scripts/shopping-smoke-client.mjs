import assert from "node:assert/strict";
import { Chat } from "@ai-sdk/react";
import { WorkflowChatTransport } from "@ai-sdk/workflow/client";

const jsonHeaders = { "Content-Type": "application/json" };
const chatPath = "/api/chat";
const sessionPath = `${chatPath}/session`;

// Assertion values, upstream response bodies and cookies can contain secrets.
// Keep failures actionable without dumping those values or the child logs.
export async function runSmoke(name, check) {
  // WorkflowChatTransport logs parsing errors (including raw SSE) before retrying.
  const report = console.error;
  console.error = () => report(`${name} encountered a stream error.`);
  try {
    await check();
  } catch (error) {
    const location = error?.stack?.match(/scripts\/[\w-]+\.mjs:\d+:\d+/)?.[0];
    const status = error instanceof HttpError ? ` HTTP ${error.status}` : "";
    report(`${name} failed${status}${location ? ` at ${location}` : ""}`);
    process.exitCode = 1;
  } finally {
    console.error = report;
  }
}

class HttpError extends Error {
  constructor(status) {
    super(`Shopping HTTP ${status}`);
    this.status = status;
  }
}

export function checkStream(response) {
  if (response.status !== 200) throw new HttpError(response.status);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const runId = response.headers.get("x-workflow-run-id");
  assert.ok(runId, "Missing workflow run ID");
  return runId;
}

export async function createShoppingSmokeClient({
  base = process.env.SHOPPING_SMOKE_URL ?? "http://127.0.0.1:3000",
  fetchImpl = fetch,
  onResponse,
} = {}) {
  const { origin } = new URL(base);
  let cookie;
  async function request(path, init = {}) {
    const url = new URL(path, origin);
    assert.equal(url.origin, origin);
    const headers = new Headers(init.headers);
    if (!headers.has("origin")) headers.set("origin", origin);
    if (cookie && init.credentials !== "omit") headers.set("cookie", cookie);
    const timeout = AbortSignal.timeout(90_000);
    const response = await fetchImpl(url.href, {
      ...init, headers, redirect: "error", cache: "no-store",
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
    for (const value of response.headers.getSetCookie()) {
      if (value.startsWith("shopping_session=")) {
        assert.ok(/;\s*HttpOnly(?:;|$)/i.test(value), "Missing HttpOnly flag");
        cookie = value.split(";")[0];
      }
    }
    return response;
  }

  async function readSession(path, init) {
    const response = await request(path, init);
    if (response.status !== 200) throw new HttpError(response.status);
    assert.match(response.headers.get("cache-control"), /no-store/);
    const session = await response.json();
    assert.ok(session.id && Number.isSafeInteger(session.revision) && Array.isArray(session.messages));
    assert.ok(!("ownerHash" in session || "turns" in session));
    return session;
  }
  const initial = await readSession(sessionPath, { method: "POST", headers: jsonHeaders, body: "{}" });
  assert.ok(cookie, "Session creation must set the shopping cookie");
  assert.equal(initial.revision, 0);
  assert.deepEqual(initial.messages, []);
  const load = () => readSession(`${sessionPath}?id=${encodeURIComponent(initial.id)}`);
  const post = (body, signal) => request(chatPath, { method: "POST", headers: jsonHeaders, body: JSON.stringify(body), signal });
  const runs = [];
  const resumes = [];

  function createChat(session) {
    assert.equal(session.id, initial.id);
    let revision = session.revision;
    let runId = session.activeTurn?.runId;
    const transport = new WorkflowChatTransport({
      api: chatPath,
      prepareSendMessagesRequest: ({ id, messages }) => ({
        headers: jsonHeaders,
        body: { id, expectedRevision: revision, message: messages.at(-1) },
      }),
      prepareReconnectToStreamRequest: () => {
        assert.ok(runId, "No run to resume");
        return { api: `${chatPath}/${encodeURIComponent(runId)}/stream` };
      },
      async fetch(path, init) {
        const url = new URL(path, origin);
        const sending = init.method === "POST";
        // WorkflowChatTransport appends ?startIndex= itself. Add id afterwards.
        if (!sending) url.searchParams.set("id", session.id);
        const response = await request(url, init);
        const received = checkStream(response);
        if (sending) {
          assert.equal(response.headers.get("x-shopping-revision"), String(revision + 1));
          runId = received;
          runs.push(runId);
        } else {
          assert.equal(received, runId);
          resumes.push({ runId, startIndex: url.searchParams.get("startIndex") });
        }
        onResponse?.(response);
        return response;
      },
    });
    transport.resumeStreamIsReplay = true;
    const chat = new Chat({ id: session.id, messages: session.messages, transport });

    async function send(text) {
      const before = runs.length;
      await chat.sendMessage({ text });
      if (chat.error) throw chat.error;
      assert.equal(runs.length, before + 1, "One submission must send one POST");
      const saved = await load();
      assert.equal(saved.id, session.id);
      assert.equal(saved.revision, revision + 2);
      assert.ok(!saved.activeTurn);
      assert.equal(saved.lastTurnState, "completed");
      assert.deepEqual(saved.messages.map(m => m.id), chat.messages.map(m => m.id));
      const answer = chat.messages.at(-1);
      assert.equal(answer.role, "assistant");
      revision = saved.revision;
      chat.messages = saved.messages;
      return answer;
    }
    return { chat, send };
  }

  return { initial, request, load, post, runs, resumes, createChat, ...createChat(initial) };
}
