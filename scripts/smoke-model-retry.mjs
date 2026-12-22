import assert from 'node:assert/strict';
import { parseJsonEventStream, readUIMessageStream, uiMessageChunkSchema } from 'ai';
import { createShoppingSmokeClient, checkStream, runSmoke } from './shopping-smoke-client.mjs';

const base = process.env.SHOPPING_SMOKE_URL ?? 'http://localhost:3112';
const admin = process.env.MODEL_RETRY_AGENT === 'admin';
const path = admin ? '/api/admin/chat' : '/api/chat';
const marker = 'This interrupted draft will be replaced.';
const expected = process.env.MODEL_RETRY_EXPECT ?? 'recovered';
const json = { 'content-type': 'application/json' };
const trustedFetch = (url, init = {}) => {
  assert.equal(new URL(url).origin, new URL(base).origin);
  const headers = new Headers(init.headers);
  if (process.env.MODEL_RETRY_TRUSTED_OIDC === '1') {
    assert.ok(process.env.VERCEL_OIDC_TOKEN);
    headers.set('x-vercel-trusted-oidc-idp-token', process.env.VERCEL_OIDC_TOKEN);
  }
  return fetch(url, { ...init, headers });
};

await runSmoke('Model retry', async () => {
  let request, session;
  if (!admin) {
    const client = await createShoppingSmokeClient({ base, fetchImpl: trustedFetch });
    request = client.request;
    session = client.initial;
  } else {
    assert.ok(process.env.ADMIN_PASSWORD);
    let cookie;
    request = async (route, init = {}) => {
      const response = await trustedFetch(new URL(route, base), { ...init, redirect: 'manual',
        headers: { origin: new URL(base).origin, ...(cookie && { cookie }), ...init.headers } });
      for (const item of response.headers.getSetCookie()) if (item.startsWith('admin_auth=') && !item.includes('Max-Age=0')) cookie = item.split(';')[0];
      return response;
    };
    const login = await request('/admin/login');
    const html = await login.text();
    const form = new FormData();
    for (const match of html.matchAll(/name="(\$ACTION_[^"]+)"/g)) form.set(match[1].replaceAll('&amp;', '&').replaceAll('&quot;', '"'), '');
    form.set('password', process.env.ADMIN_PASSWORD);
    assert.ok([303, 307].includes((await request('/admin/login', { method: 'POST', body: form })).status));
    const created = await request(path + '/session', { method: 'POST', headers: json, body: '{}' });
    assert.equal(created.status, 200);
    session = await created.json();
  }
  const message = { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text: admin
    ? 'Call getInventoryStock once with limit 2 page 1. Give the returned product names and stock without calculations. Do not use other tools.'
    : 'Call searchProducts once with limit 2 and no category. Then name those products and their prices. Do not use other tools.' }] };
  const body = { id: session.id, expectedRevision: session.revision, message };
  const response = await request(path, { method: 'POST', headers: json, body: JSON.stringify(body) });
  const runId = checkStream(response);
  const chunks = [];
  let reconnectCursor;
  async function collect(response, interrupt = false) {
    assert.equal(checkStream(response), runId);
    for await (const item of parseJsonEventStream({ stream: response.body, schema: uiMessageChunkSchema })) {
      assert.ok(item.success);
      chunks.push(item.value);
      if (interrupt && item.value.type === 'text-delta' && item.value.delta.includes(marker)) return true;
    }
    return false;
  }
  const interrupted = await collect(response, process.env.MODEL_RETRY_INTERRUPT === '1');
  if (process.env.MODEL_RETRY_INTERRUPT === '1') {
    assert.ok(interrupted, 'Controlled partial output must be observed before disconnect');
    reconnectCursor = chunks.length;
    const refreshed = await (await request(`${path}/session?id=${session.id}`)).json();
    assert.equal(refreshed.activeTurn?.runId, runId, 'Refresh reconnects to the existing active run');
    const resumed = await request(`${path}/${runId}/stream?id=${session.id}&startIndex=${reconnectCursor}`);
    await collect(resumed);
  }
  const starts = chunks.filter(part => part.type === 'start');
  assert.equal(starts.length, 1);
  const assistantId = starts[0].messageId;
  const resets = chunks.filter(part => part.type === 'reset-step').length;
  const errors = chunks.filter(part => part.type === 'error').length;
  const sawMarker = chunks.some(part => part.type === 'text-delta' && part.delta.includes(marker));
  const restored = await request(`${path}/session?id=${session.id}`);
  assert.equal(restored.status, 200);
  const saved = await restored.json();
  assert.ok(!saved.activeTurn);
  assert.equal(saved.messages.length, 2);
  assert.equal(saved.messages[1].id, assistantId);
  const answer = saved.messages[1];
  assert.equal(answer.parts.filter(p => p.type === (admin ? 'tool-getInventoryStock' : 'tool-searchProducts') && p.state === 'output-available').length, 1);
  if (expected === 'recovered') {
    assert.equal(saved.lastTurnState, 'completed');
    assert.equal(errors, 0);
    assert.ok(resets >= 3, 'Tool step and failed/recovered text steps must be visible');
    assert.ok(!JSON.stringify(answer).includes(marker));
  } else {
    assert.equal(saved.lastTurnState, 'failed');
    assert.equal(errors, 1);
  }
  // A new page consumes from zero; a connection continuation consumes exactly
  // its guarded UI cursor. Neither path starts a second agent/tool execution.
  const replay = await request(`${path}/${runId}/stream?id=${session.id}&startIndex=0`);
  assert.equal(checkStream(replay), runId);
  const replayChunks = [];
  for await (const item of parseJsonEventStream({ stream: replay.body, schema: uiMessageChunkSchema })) {
    assert.ok(item.success); replayChunks.push(item.value);
  }
  const cursor = reconnectCursor ?? Math.floor(replayChunks.length / 2);
  const suffix = await request(`${path}/${runId}/stream?id=${session.id}&startIndex=${cursor}`);
  const suffixChunks = [];
  for await (const item of parseJsonEventStream({ stream: suffix.body, schema: uiMessageChunkSchema })) {
    assert.ok(item.success); suffixChunks.push(item.value);
  }
  assert.deepEqual(suffixChunks, replayChunks.slice(cursor));
  if (expected === 'recovered') {
    for (const source of [chunks, replayChunks]) {
      let final;
      for await (const item of readUIMessageStream({ stream: ReadableStream.from(source) })) final = item;
      assert.equal(final.id, assistantId);
      assert.equal(final.parts.filter(p => p.type === 'text').map(p => p.text).join(''),
        answer.parts.filter(p => p.type === 'text').map(p => p.text).join(''));
      assert.ok(!JSON.stringify(final).includes(marker));
      assert.equal(final.parts.filter(p => p.type === (admin ? 'tool-getInventoryStock' : 'tool-searchProducts') && p.state === 'output-available').length, 1);
    }
  }
  const duplicate = await request(path, { method: 'POST', headers: json, body: JSON.stringify(body) });
  assert.equal(checkStream(duplicate), runId);
  await duplicate.body.cancel();
  console.log(JSON.stringify({ passed: true, agent: admin ? 'admin' : 'shopping', runId, assistantId,
    resets, sawMarker, expected, singleCompletedTool: true, duplicateUsesOriginalRun: true, reconnectCursor, cursorReplay: true }));
});
