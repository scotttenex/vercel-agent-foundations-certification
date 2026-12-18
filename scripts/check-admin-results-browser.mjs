// Run with Node 24 and installed repo dependencies:
//   node scripts/check-admin-results-browser.mjs
// Set CHROME_BIN to a Chrome/Chromium executable if it isn't in a default location.
// The fixture uses a temporary bundle and browser profile, loopback HTTP, and real 3 s polling.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const statusPath = "/api/admin/chat/operations";
const pollInterval = 3000;
const scope = {
  conversationId: "10000000-0000-4000-8000-000000000001",
  assistantId: "10000000-0000-4000-8000-000000000002",
  toolCallId: "browser-fixture",
  access: true,
  reconnecting: false,
};
const { assistantId, toolCallId } = scope;
const reference = { operationId: "browser-operation", assistantId, toolCallId };
const operation = { ...reference, status: "completed", exitCode: 0, stdout: "", stderr: "", truncated: false };
const artifactIds = ["a", "b"].map(character => `analysis_${character.repeat(64)}`);
const input = { mode: "report", reportKind: "return-rate", description: "Browser fixture", artifactIds };

function historicalPage(version, page) {
  const start = (page - 1) * 3;
  const rows = Array.from({ length: Math.min(3, 7 - start) }, (_, index) => {
    const row = start + index + 1;
    return {
      productId: `p${row}`, productName: `Café ${row}`, status: "ranked",
      returnedUnits: 8 - row, soldUnits: 10, percent: (8 - row) * 10, salesCurrency: "EUR",
    };
  });
  const coverage = { state: "complete", reasons: [] };
  const analysis = {
    ...reference, status: "historical", page, ...(page < 3 && { nextPage: page + 1 }),
    report: {
      schemaVersion: 1, helperVersion: `return-rate@${version}`, request: { kind: "return-rate" },
      measure: "Return units per unit sold in the reporting window",
      selection: { status: "completed", decision: "approved", timestamp: "createdAt" },
      outcome: "calculated", counts: { ranked: 7 }, sourceCurrency: "EUR", coverage,
      sources: ["sales", "returns"].map((sourceKind, index) => ({
        sourceKind, artifactId: artifactIds[index], digest: (index === 0 ? "c" : "d").repeat(64),
        responseWindow: { from: "2026-12-01", to: "2026-12-15" },
        coverage: { ...coverage, fetchedCount: 7 },
        ...(version === 2 && { fetchedAt: "2026-12-16T08:31:00Z" }),
      })),
      rows, totalRowCount: 7, availableRowCount: 7, shownRowCount: rows.length,
    },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(analysis)) <= 3072, "Historical page exceeds the UTF-8 budget");
  return { operation, analysis };
}

async function compileFixture(directory) {
  const entry = join(directory, "entry.js");
  const loader = join(directory, "swc-loader.cjs");
  await Promise.all([
    writeFile(loader, `
      const { transformSync } = require(${JSON.stringify(require.resolve("next/dist/build/swc"))});
      module.exports = function (source) {
        const filename = this.resourcePath;
        return transformSync(source, {
          filename,
          jsc: {
            parser: { syntax: "typescript", tsx: filename.endsWith(".tsx") },
            transform: { react: { runtime: "automatic" } },
          },
          module: { type: "es6" },
        }).code;
      };
    `),
    writeFile(entry, `
      import { createElement } from "react";
      import { createRoot } from "react-dom/client";
      import { AdminCommandResult } from "@/components/admin-command-result";
      import { bashOutputSchema, getAnalysisResultOutputSchema } from "@/lib/admin-sandbox-contract";
      const root = createRoot(document.getElementById("root"));
      let key = 0;
      window.fixture = {
        accessLosses: 0,
        mount(part, active) {
          const scope = {
            ...${JSON.stringify(scope)},
            onAccessLost: () => { this.accessLosses++; },
          };
          root.render(createElement(AdminCommandResult, { key: ++key, kind: "bash", part, active, scope }));
        },
        validate(receipt, pages) {
          bashOutputSchema.parse(receipt);
          for (const page of pages) getAnalysisResultOutputSchema.parse(page);
        },
      };
    `),
  ]);
  const { webpack } = require("next/dist/compiled/webpack/webpack");
  await new Promise((resolve, reject) => webpack({
    context: root,
    mode: "production",
    entry,
    output: { path: directory, filename: "fixture.js" },
    module: { rules: [{ test: /\.tsx?$/, exclude: /node_modules/, use: loader }] },
    resolve: {
      alias: { "@": root },
      extensions: [".tsx", ".ts", ".js", ".mjs", ".json"],
      modules: [join(root, "node_modules"), "node_modules"],
    },
    optimization: { minimize: false },
  }, (error, stats) => {
    if (error) reject(error);
    else if (stats.hasErrors()) reject(new Error(stats.toString({ all: false, errors: true, errorDetails: true })));
    else resolve();
  }));
  return readFile(join(directory, "fixture.js"));
}

async function waitFor(read, description) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

function serveFixture(bundle) {
  const pending = [];
  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'self'",
      }).end(`<!doctype html><meta charset="utf-8"><title>Admin results fixture</title>
        <button id="before">Before result</button><main id="root"></main><button id="after">After result</button>
        <script defer src="/fixture.js"></script>`);
    } else if (url.pathname === "/fixture.js") {
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(bundle);
    } else if (url.pathname === statusPath) {
      // Hold each fetch open until its test has observed the browser's intermediate state.
      requests.push(url.searchParams.get("page"));
      pending.push({ request, url, response, started: performance.now() });
    } else {
      response.writeHead(404).end();
    }
  });
  return {
    server,
    requests,
    async take(page) {
      const { request, url, response, started } = await waitFor(() => pending.shift(), `status request for page ${page}`);
      assert.equal(request.method, "GET");
      assert.deepEqual([...url.searchParams], [
        ["id", scope.conversationId], ["assistantId", assistantId], ["toolCallId", toolCallId],
        ...(page === null ? [] : [["page", String(page)]]),
      ]);
      return {
        started,
        reply({ status = 200, lifecycle = "terminal", body = { operation: null } } = {}) {
          response.writeHead(status, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "X-Admin-Operation-Lifecycle": lifecycle,
          }).end(JSON.stringify(body));
          return performance.now();
        },
      };
    },
  };
}

async function connectChrome(profile) {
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
  socket.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.exceptionThrown") {
      browserErrors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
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

const status = label => `[...document.querySelectorAll('[role="status"]')].some(node => node.textContent === ${JSON.stringify(label)})`;
const button = label => `[...document.querySelectorAll('#root button')].find(node => node.textContent === ${JSON.stringify(label)})`;
const prev = button("Previous rows");
const next = button("Next rows");
const heading = `document.querySelector('nav[aria-label="Report pages"] h4')`;
const details = "document.querySelector('details')";
const busy = `${details}.querySelector('[aria-busy]').getAttribute('aria-busy') === 'true'`;
const checkStatus = button("Check status");

async function assertFocus(browser, target, message) {
  assert.ok(await browser.evaluate(`document.activeElement === ${target}`), message);
}

async function assertButtons(browser, previousDisabled, nextDisabled) {
  assert.deepEqual(await browser.evaluate(`[${prev}, ${next}].map(node => [
    node.getAttribute('aria-disabled'), node.disabled
  ])`), [[String(previousDisabled), false], [String(nextDisabled), false]]);
}

async function checkPagination(browser, fixture, version) {
  const start = fixture.requests.length;
  const [first, middle, last] = [1, 2, 3].map(page => historicalPage(version, page));
  const receipt = { ...operation, verified: true, report: first.analysis.report };
  assert.ok(Buffer.byteLength(JSON.stringify(receipt)) <= 3072, "Receipt exceeds the UTF-8 budget");
  await browser.evaluate(`fixture.validate(${JSON.stringify(receipt)}, ${JSON.stringify([first, middle, last].map(page => page.analysis))})`);
  await browser.evaluate(`fixture.mount(${JSON.stringify({ state: "output-available", input, output: receipt })}, false)`);
  await browser.until(`${status("Calculation completed")} && ${details} && !${details}.open`);
  assert.equal(fixture.requests.length, start, "Closed disclosure must not fetch");

  await browser.evaluate("document.getElementById('before').focus()");
  await browser.key("Tab");
  await assertFocus(browser, `${details}.querySelector('summary')`, "Tab should reach View calculation");
  await browser.key("Enter");
  await browser.until(`${details}.open`, "Enter to open View calculation");
  (await fixture.take(1)).reply({ body: first });
  const showPage = async (page, row) => browser.until(
    `${heading}?.textContent === 'Page ${page}' &&
      ${details}.querySelector('[aria-label="Report rows"] h4')?.textContent === 'Café ${row}'`,
    `Page ${page} and its historical rows`,
  );
  await showPage(1, 1);
  await assertButtons(browser, true, false);
  await browser.evaluate(`fixture.previous = ${prev}; void (fixture.next = ${next})`);

  await browser.key("Tab");
  await assertFocus(browser, prev, "Previous stays in the tab order at the first page");
  await browser.key("Enter");
  assert.equal(fixture.requests.length, start + 1, "First-page Previous must be guarded");
  await browser.key("Tab");
  await assertFocus(browser, next, "Tab should reach Next");
  await browser.key("Enter");
  const pageTwo = await fixture.take(2);

  const assertBlocked = async label => {
    await assertFocus(browser, next, `Next must retain focus ${label}`);
    assert.ok(await browser.evaluate(`fixture.previous === ${prev} && fixture.next === ${next}`), `Buttons must stay mounted ${label}`);
    await assertButtons(browser, true, true);
    await browser.key("Enter");
    await browser.evaluate(`${prev}.click()`);
    assert.equal(await browser.evaluate(`${heading}.textContent`), "Page 2", `Both activation guards must hold ${label}`);
    assert.equal(fixture.requests.length, start + 2, `Disabled buttons must not fetch ${label}`);
  };

  await browser.until(busy, "the deferred page 2 read");
  await assertBlocked("during loading");
  pageTwo.reply({ status: 503 });
  await browser.until(status("Calculation details could not be loaded."));
  await assertBlocked("after a failed read");
  await browser.key("Tab", true);
  await assertFocus(browser, prev, "Shift+Tab from Next should reach Previous");
  await browser.key("Tab", true);
  await assertFocus(browser, button("Retry loading details"), "Retry should be reachable from the pager");
  await browser.key("Enter");
  (await fixture.take(2)).reply({ body: middle });
  await showPage(2, 4);
  await assertButtons(browser, false, false);

  await browser.key("Tab");
  await assertFocus(browser, prev, "Tab after a successful Retry should reach Previous");
  await browser.key("Tab");
  await assertFocus(browser, next, "Next should follow Previous on the middle page");
  await browser.key("Enter");
  const pageThree = await fixture.take(3);
  await browser.until(busy, "the deferred final page read");
  await assertFocus(browser, next, "Next must keep focus until the final page arrives");
  pageThree.reply({ body: last });
  await showPage(3, 7);
  await browser.until(`document.activeElement === ${heading}`, "focus on the final Page heading");
  await assertButtons(browser, false, true);
  assert.ok(await browser.evaluate(`fixture.previous === ${prev} && fixture.next === ${next}`), "Final page must reuse both buttons");

  await browser.key("Tab");
  await assertFocus(browser, next, "Tab from Page should reach Next");
  await browser.key("Enter");
  assert.equal(fixture.requests.length, start + 4, "Final-page Next must be guarded");
  await browser.key("Tab");
  await assertFocus(browser, "document.getElementById('after')", "Tab should leave the result");
  await browser.key("Tab", true);
  await assertFocus(browser, next, "Shift+Tab should reenter at Next");
  await browser.key("Tab", true);
  await assertFocus(browser, prev, "Reverse tab order should skip the programmatic Page heading");
  await browser.key("Enter");
  (await fixture.take(2)).reply({ body: middle });
  await showPage(2, 4);
  await assertFocus(browser, prev, "Successful backward navigation should keep focus on Previous");
  await browser.key("Tab");
  await assertFocus(browser, next, "Next is available again on the middle page");
  await browser.key("Enter");
  const delayedFinal = await fixture.take(3);
  await browser.until(busy, "a final page while the user moves away");
  await browser.key("Tab");
  await assertFocus(browser, "document.getElementById('after')", "The user can leave while the response is pending");
  delayedFinal.reply({ body: last });
  await showPage(3, 7);
  await assertFocus(browser, "document.getElementById('after')", "A late final page must not steal focus");
  assert.deepEqual(fixture.requests.slice(start), ["1", "2", "2", "3", "2", "3"]);
  console.log(`PASS return-rate@${version} disclosure, guarded pagination, retry, final-page focus, tab order and no delayed focus theft`);
}

async function checkExploratory(browser, fixture) {
  const part = { state: "output-available", input: { mode: "script", description: "Fixture script", artifactIds: [], script: "printf 42" },
    output: { ...operation, stdout: "42", verified: false } };
  await browser.evaluate(`fixture.mount(${JSON.stringify(part)}, false)`);
  await browser.until(`${details} && !${details}.open`);
  await browser.evaluate(`${details}.querySelector('summary').focus()`);
  await browser.key("Enter");
  const read = await fixture.take(1);
  assert.ok(await browser.evaluate(`!document.querySelector('nav[aria-label="Report pages"]')`), "Scripts must not mount report controls during loading");
  read.reply({ body: { operation: { ...operation, stdout: "42" }, analysis: { status: "unavailable", message: "This result has no report." } } });
  await browser.until(status("This result has no report."));
  assert.ok(await browser.evaluate(`!document.querySelector('nav[aria-label="Report pages"]')`), "Scripts must not add dead report controls");
  await browser.key("Tab");
  await assertFocus(browser, `${details}.querySelector('pre[aria-label="Standard output"]')`, "Script output stays keyboard readable");
  await browser.key("Tab");
  await assertFocus(browser, "document.getElementById('after')", "Tab should leave an exploratory disclosure without dead page controls");
  console.log("PASS exploratory output has no report pagination tab stops");
}

async function checkFailedReport(browser, fixture) {
  const failed = { ...operation, status: "failed", exitCode: 1 };
  const part = { state: "output-available", input, output: { ...failed, verified: false } };
  await browser.evaluate(`fixture.mount(${JSON.stringify(part)}, false)`);
  await browser.until(`${details} && !${details}.open`);
  await browser.evaluate(`${details}.querySelector('summary').focus()`);
  await browser.key("Enter");
  (await fixture.take(1)).reply({ body: { operation: failed,
    analysis: { status: "unavailable", message: "No verified historical report." } } });
  await browser.until(status("No verified historical report."));
  assert.ok(await browser.evaluate(`!document.querySelector('nav[aria-label="Report pages"]')`), "A failed report must not add dead page controls");
  await browser.key("Tab");
  await assertFocus(browser, "document.getElementById('after')", "Tab should leave a failed report without dead page controls");
  console.log("PASS failed reports without history have no pagination tab stops");
}

async function checkOversizedFirstPage(browser, fixture) {
  const first = historicalPage(2, 1);
  const receipt = { ...operation, verified: true, report: first.analysis.report };
  await browser.evaluate(`fixture.mount(${JSON.stringify({ state: "output-available", input, output: receipt })}, false)`);
  await browser.until(`${details} && !${details}.open`);
  await browser.evaluate(`${details}.querySelector('summary').focus()`);
  await browser.key("Enter");
  (await fixture.take(1)).reply({ body: { operation,
    analysis: { status: "unavailable", message: "A report row exceeds the size limit.", page: 1, nextPage: 2 } } });
  await browser.until(status("A report row exceeds the size limit."));
  await browser.until(`${next}`, "continuation after an oversized first row");
  await assertButtons(browser, true, false);
  await browser.evaluate(`${next}.focus()`);
  await browser.key("Enter");
  (await fixture.take(2)).reply({ body: historicalPage(2, 2) });
  await browser.until(`${heading}?.textContent === 'Page 2' && ${details}.querySelector('[aria-label="Report rows"] h4')?.textContent === 'Café 4'`);
  console.log("PASS oversized first historical page retains its continuation");
}

async function checkPolling(browser, fixture) {
  const part = JSON.stringify({ state: "input-available", input });
  const start = fixture.requests.length;
  const assertQuiet = async (count, reason) => {
    await delay(pollInterval + 250);
    assert.equal(fixture.requests.length, start + count, reason);
  };
  await browser.evaluate(`fixture.mount(${part}, true)`);
  (await fixture.take(null)).reply();
  await browser.until(`${status("Calculation outcome uncertain")} && ${checkStatus}`);
  await assertQuiet(1, "Terminal absence must stop polling");
  await browser.evaluate(`${checkStatus}.focus()`);
  await browser.key("Enter");
  (await fixture.take(null)).reply({ lifecycle: "pending" });
  await browser.until(checkStatus, "Check status after a one-shot pending response");
  await assertQuiet(2, "Manual Check status must not resume polling after a pending response");
  await browser.evaluate(`${checkStatus}.focus()`);
  await browser.key("Enter");
  (await fixture.take(null)).reply({ body: { operation } });
  await browser.until(status("Calculation completed"));
  console.log("PASS terminal receipt absence, one-shot Check status and late receipt recovery");

  await browser.evaluate(`fixture.mount(${part}, true)`);
  let replied = (await fixture.take(null)).reply({ lifecycle: "pending" });
  const intervals = [];
  for (let poll = 0; poll < 2; poll++) {
    const request = await fixture.take(null);
    const elapsed = Math.round(request.started - replied);
    assert.ok(elapsed >= pollInterval - 50 && elapsed <= pollInterval + 750,
      `Expected a three-second status interval, got ${elapsed} ms`);
    intervals.push(elapsed);
    assert.ok(await browser.evaluate(`${status("Preparing calculation")} && !${checkStatus}`),
      "Active absence should keep polling automatically without a Check status button");
    replied = request.reply(poll === 0 ? { lifecycle: "pending" } : { status: 401 });
  }
  await browser.until(`${status("Access to this operation has ended.")} && fixture.accessLosses === 1`);
  assert.ok(await browser.evaluate(`!${checkStatus} && !${button("Retry status check")}`), "Auth loss must remove manual status actions");
  await assertQuiet(6, "Auth loss must stop polling");
  console.log(`PASS active receipt absence polls at ${intervals.join(" ms and ")} ms, and 401 ends polling`);
}

const executable = process.env.CHROME_BIN ?? [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find(existsSync);
assert.ok(executable, "Set CHROME_BIN to the Chrome or Chromium executable");
const directory = await mkdtemp("/tmp/admin-results-browser-");
const profile = join(directory, "profile");
let server, chrome, chromeExit, browser;
try {
  const fixture = serveFixture(await compileFixture(directory));
  server = fixture.server.listen(0, "127.0.0.1");
  await once(server, "listening");
  chrome = spawn(executable, [
    "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-extensions", "--no-proxy-server", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, "about:blank",
  ], { stdio: "ignore" });
  chromeExit = once(chrome, "exit").catch(error => { throw new Error("Unable to launch Chrome", { cause: error }); });
  browser = await Promise.race([
    connectChrome(profile),
    chromeExit.then(([code, signal]) => { throw new Error(`Chrome exited before connecting (${code ?? signal})`); }),
  ]);
  await browser.send("Runtime.enable");
  await browser.send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/` });
  await browser.until("window.fixture", "the React fixture");
  await checkPagination(browser, fixture, 1);
  await checkPagination(browser, fixture, 2);
  await checkExploratory(browser, fixture);
  await checkFailedReport(browser, fixture);
  await checkOversizedFirstPage(browser, fixture);
  await checkPolling(browser, fixture);
  assert.deepEqual(browser.browserErrors, [], "The fixture should have no uncaught browser errors");
} finally {
  browser?.close();
  chrome?.kill("SIGTERM");
  await chromeExit?.catch(() => {});
  server?.closeAllConnections();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
