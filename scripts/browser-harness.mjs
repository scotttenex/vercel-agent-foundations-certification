import assert from "node:assert/strict";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export async function waitFor(read, description) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

export async function connectChrome(profile) {
  const port = await waitFor(async () => {
    try {
      return (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0];
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }, "Chrome's DevTools port");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })).json();
  const socket = new WebSocket(targets.find(target => target.type === "page").webSocketDebuggerUrl);
  const pending = new Map();
  const browserErrors = [];
  let id = 0;
  let originHeaders;
  socket.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.exceptionThrown") {
      browserErrors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    }
    if (message.method === "Fetch.requestPaused" && originHeaders) {
      const { requestId, request } = message.params;
      const headers = new URL(request.url).origin === originHeaders.origin
        ? Object.entries({ ...request.headers, ...originHeaders.headers }).map(([name, value]) => ({ name, value }))
        : undefined;
      void send("Fetch.continueRequest", { requestId, headers }).catch(() => browserErrors.push("Could not continue an authenticated app request."));
    }
    const complete = pending.get(message.id);
    if (complete) complete(message);
  });
  await waitFor(() => {
    assert.ok(socket.readyState < WebSocket.CLOSING, "Chrome closed the DevTools connection");
    return socket.readyState === WebSocket.OPEN;
  }, "the DevTools connection");

  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const next = ++id;
      const timeout = setTimeout(() => {
        pending.delete(next);
        reject(new Error(`DevTools command timed out: ${method}`));
      }, 5000);
      pending.set(next, message => {
        clearTimeout(timeout);
        pending.delete(next);
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result);
      });
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  }

  const evaluate = async expression => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  return {
    send, evaluate, browserErrors,
    async setOriginHeaders(origin, headers) {
      originHeaders = { origin, headers };
      // Pause only the owned app origin; never attach tokens to product images
      // or other third-party requests. Header values are never logged.
      await send("Fetch.enable", { patterns: [{ urlPattern: origin + "/*" }] });
    },
    close: () => socket.close(),
    until: (expression, description) => waitFor(() => evaluate(`Boolean(${expression})`), description ?? expression),
    async key(key, shift = false) {
      const params = { key, code: key, windowsVirtualKeyCode: key === "Tab" ? 9 : 13, modifiers: shift ? 8 : 0 };
      await send("Input.dispatchKeyEvent", key === "Enter"
        ? { ...params, type: "keyDown", text: "\r" }
        : { ...params, type: "rawKeyDown" });
      await send("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
    },
  };
}

