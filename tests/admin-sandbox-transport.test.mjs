import assert from "node:assert/strict";
import test from "node:test";
import { Sandbox } from "@vercel/sandbox";
import { createSandboxTransport, SandboxOutputLimit } from "../lib/admin-sandbox-transport.ts";

const credentials = { projectId: "prj_mock", teamId: "team_mock", token: "offline-test-token" };

test("installed SDK create and resume retries make a single wire send after ambiguous failures", async () => {
  const requests = [
    fetch => Sandbox.create({ ...credentials, name: "isolated-test", fetch }),
    fetch => Sandbox.get({ ...credentials, name: "isolated-test", resume: true, fetch }),
  ];
  for (const request of requests) {
    for (const failure of ["lost", 429, 500, 502, 503, 599]) {
      let attempts = 0;
      let sends = 0;
      const transport = createSandboxTransport(async () => {
        sends++;
        if (failure === "lost") throw new Error("Received upstream and lost response");
        return Response.json({ error: { code: "ambiguous", message: "Forced test response" } }, { status: failure });
      });
      const fetch = (...args) => { attempts++; return transport.fetch(...args); };
      await assert.rejects(transport.effect(() => request(fetch)));
      assert.equal(sends, 1);
      assert.equal(attempts, 3);
    }
  }
});

test("same request in two intentional effects sends twice; an unrecorded mutation and mismatching retries send nothing", async () => {
  const url = "https://api.vercel.com/v2/sandboxes/sessions/pinned/cmd";
  let sent = 0;
  const transport = createSandboxTransport(async () => { sent++; return Response.json({ ok: true }); });
  const send = body => transport.fetch(url, { method: "POST", body });
  await assert.rejects(send("first"), /lacks dispatch/);
  for (let attempt = 0; attempt < 2; attempt++) {
    await transport.effect(async () => {
      assert.deepEqual(await (await send("first")).json(), { ok: true });
      assert.deepEqual(await (await send("first")).json(), { ok: true });
      await assert.rejects(send("second"), /changed across retries/);
    });
  }
  assert.equal(sent, 2);
  await assert.rejects(transport.effect(() => send("first"), async () => { throw new Error("stale fence"); }), /stale fence/);
  assert.equal(sent, 2);
});

test("a single oversized unterminated log record is cut off before it reaches the SDK parser", async () => {
  let cancelled = false;
  const transport = createSandboxTransport(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(66 * 1024).fill(97)); },
    cancel() { cancelled = true; },
  }), { headers: { "content-type": "application/x-ndjson" } }));
  const response = await transport.fetch("https://api.vercel.com/v2/sandboxes/sessions/s1/cmd/c1/logs");
  await assert.rejects(response.text(), SandboxOutputLimit);
  assert.equal(cancelled, true);
  assert.equal(transport.limited, true);
});

test("raw log budget is shared between multiple reads within a command attempt", async () => {
  const transport = createSandboxTransport(async () => new Response("a".repeat(40 * 1024)));
  const url = "https://api.vercel.com/v2/sandboxes/sessions/s1/cmd/c1/logs";
  assert.equal((await (await transport.fetch(url)).arrayBuffer()).byteLength, 40 * 1024);
  await assert.rejects((await transport.fetch(url)).text(), SandboxOutputLimit);
});


test("unsent evidence is emitted once only when no request started", async () => {
  const url = "https://api.vercel.com/v2/sandboxes/example?resume=true";
  let sends = 0, unsent = 0, guards = 0;
  const transport = createSandboxTransport(async () => { sends++; throw Error("lost after send"); });
  await assert.rejects(transport.effect(async () => {
    for (let i = 0; i < 3; i++) await assert.rejects(transport.fetch(url), /signed out/);
    throw Error("SDK exhausted retries");
  }, async () => { guards++; throw Error("signed out"); }, async () => { unsent++; }));
  assert.equal(sends, 0);
  assert.equal(guards, 1);
  assert.equal(unsent, 1);
  await assert.rejects(transport.effect(() => transport.fetch(url), async () => {}, async () => { unsent++; }), /lost after send/);
  assert.equal(sends, 1);
  assert.equal(unsent, 1);
  await assert.rejects(transport.effect(() => transport.fetch(url), async () => { throw Error("revoked"); }, async () => { throw Error("CAS unavailable"); }), /revoked/);
  assert.equal(sends, 1);
});


test("an abandoned asynchronous guard cannot dispatch after unsent evidence", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let sends = 0, unsent = 0, pending;
  const transport = createSandboxTransport(async () => { sends++; return Response.json({ok: true}); });
  const url = "https://api.vercel.com/v2/sandboxes/example?resume=true";
  await assert.rejects(transport.effect(async () => {
    pending = transport.fetch(url).then(() => null, error => error);
    throw Error("abandoned SDK request");
  }, () => gate, async () => { unsent++; }));
  assert.equal(unsent, 1);
  await transport.effect(async () => {
    release();
    assert.ok(await pending instanceof Error);
    assert.equal(sends, 0);
    return transport.fetch(url);
  });
  assert.equal(sends, 1);
});

test("a complete named 429 records one observation across cached SDK retries", async () => {
  for (const url of ["https://api.vercel.com/v3/sandboxes", "https://api.vercel.com/v2/sandboxes/example?resume=true"]) {
    let sent = 0, observed = 0;
    const transport = createSandboxTransport(async () => {
      sent++;
      return Response.json({ error: { code: "rate_limited" } }, { status: 429, headers: { "Retry-After": "21" } });
    });
    await transport.effect(async () => {
      for (let i = 0; i < 3; i++) assert.equal((await transport.fetch(url, { method: url.includes("/v3/") ? "POST" : "GET" })).status, 429);
    }, undefined, undefined, async seconds => { observed++; assert.equal(seconds, 21); });
    assert.equal(sent, 1);
    assert.equal(observed, 1);
  }
});

test("other effects, incomplete bodies and other statuses cannot record a name retry", async () => {
  for (const [url, status, broken] of [
    ["https://api.vercel.com/v2/sandboxes/sessions/pinned/cmd", 429],
    ["https://api.vercel.com/v2/sandboxes/example?resume=true", 503],
    ["https://elsewhere.invalid/v3/sandboxes", 429],
    ["https://api.vercel.com/v3/sandboxes", 429, true],
  ]) {
    let observed = 0;
    const transport = createSandboxTransport(async () => new Response(broken ? new ReadableStream({ start(controller) { controller.error(Error("lost body")); } }) : "{}", { status }));
    const run = () => transport.effect(() => transport.fetch(url, { method: "POST" }), undefined, undefined, async () => { observed++; });
    if (broken) await assert.rejects(run()); else await run();
    assert.equal(observed, 0);
  }
});
