import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import test, { beforeEach } from 'node:test';
import { APICallError, createGateway, isStepCount, jsonSchema, readUIMessageStream, tool } from 'ai';
import { RetryableError } from 'workflow';

const fixture = globalThis.streamRetryFixture = {};
const sdkURL = import.meta.resolve('@ai-sdk/workflow');
const workflowURL = JSON.stringify(import.meta.resolve('workflow'));
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'workflow' && context.parentURL === sdkURL) return {
      url: 'data:text/javascript,' + encodeURIComponent(`
        export * from ${workflowURL};
        export const getStepMetadata = () => {
          if (!globalThis.streamRetryFixture.metadata) throw Error('outside step');
          return globalThis.streamRetryFixture.metadata;
        };
        export const getWorkflowMetadata = () => ({ workflowRunId: 'same-run' });
      `), shortCircuit: true,
    };
    if (context.parentURL?.endsWith('/lib/admin-model.ts') || context.parentURL?.endsWith('/lib/model-stream.ts')) {
      if (specifier === './admin-auth') return { url: 'data:text/javascript,' + encodeURIComponent(`
        export class AdminAuthError extends Error {};
        export async function readAdminIdentity() {
          globalThis.streamRetryFixture.authReads++;
          if (globalThis.streamRetryFixture.revoked) throw Error('Admin access expired.');
        }
      `), shortCircuit: true };
      if (specifier === 'ai') return { url: 'data:text/javascript,' + encodeURIComponent(`
        export { APICallError } from ${JSON.stringify(import.meta.resolve("ai"))};
        export const gateway = () => globalThis.streamRetryFixture.model;
      `), shortCircuit: true };
    }
    if (specifier === './model-stream') return { url: new URL('../lib/model-stream.ts', import.meta.url).href, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url !== sdkURL) return next(url, context);
    // Simulate only durable step scheduling. The installed SDK/model loop,
    // attempt framing, actual tool execution and UI stream consumer stay real.
    let source = readFileSync(new URL(url), 'utf8').replace('async function doStreamStep(', 'async function runModelStep(');
    source += `
      async function doStreamStep(...args) {
        const f = globalThis.streamRetryFixture;
        const stepId = 'step-' + (++f.steps);
        for (let attempt = 1; attempt <= 3; attempt++) {
          f.metadata = { attempt, maxAttempts: 3, stepId };
          try { return await runModelStep(...args); }
          catch (error) {
            if (!(error instanceof RetryableError)) throw error;
            f.delays.push(Math.round((error.retryAfter.getTime() - Date.now()) / 1000) * 1000);
          } finally { f.metadata = undefined; }
        }
        throw Error('unbounded retry');
      }
      doStreamStep.maxRetries = runModelStep.maxRetries;
    `;
    return { format: 'module', source, shortCircuit: true };
  },
});
const { WorkflowAgent, createModelCallToUIChunkTransform } = await import('@ai-sdk/workflow');
const { AdminModel } = await import('../lib/admin-model.ts');
const usage = { inputTokens: { total: 1 }, outputTokens: { total: 1 } };
const failure = (status = 503) => new APICallError({ message: 'private provider body', url: 'https://offline.invalid',
  requestBodyValues: {}, statusCode: status, isRetryable: true });
const finish = reason => ({ type: 'finish', finishReason: { unified: reason, raw: reason }, usage });
const text = value => [{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: value }, { type: 'text-end', id: 't' }];
function model(reply) {
  return { specificationVersion: 'v4', provider: 'test', modelId: 'offline', supportedUrls: {},
    async doStream(options) {
      fixture.calls++;
      const parts = reply(options);
      if (parts instanceof Error) throw parts;
      return { stream: new ReadableStream({ start(c) {
        for (const part of [{ type: 'stream-start', warnings: [] }, ...parts]) c.enqueue(part);
        c.close();
      } }) };
    },
  };
}
beforeEach(() => Object.assign(fixture, { calls: 0, steps: 0, delays: [], metadata: undefined, toolCalls: 0, authReads: 0, revoked: false }));
async function run(reply, { admin = false, signal, tools = {} } = {}) {
  fixture.model = model(reply);
  const raw = [];
  const chunks = [];
  const channel = new TransformStream();
  const reading = (async () => {
    for await (const chunk of channel.readable.pipeThrough(createModelCallToUIChunkTransform({ onError: () => 'Response interrupted.' }))) chunks.push(chunk);
  })();
  const writer = channel.writable.getWriter();
  const writable = new WritableStream({ write(part) { raw.push(part); return writer.write(part); }, close() { return writer.close(); } });
  const agent = new WorkflowAgent({ model: admin ? new AdminModel({ id: 'admin', ownerHash: 'owner' }) : fixture.model,
    tools, stopWhen: isStepCount(5) });
  let result, error;
  try { result = await agent.stream({ messages: [{ role: 'user', content: 'Look up records' }], writable, abortSignal: signal }); }
  catch (e) { error = e; }
  await reading;
  const messages = [];
  for await (const message of readUIMessageStream({ stream: ReadableStream.from(chunks) })) messages.push(message);
  return { raw, chunks, result, error, message: messages.at(-1) };
}
for (const admin of [false, true]) for (const partial of [false, true]) {
  test(`${admin ? 'admin' : 'shopping'} replaces ${partial ? 'partial' : 'empty'} failed output in the same assistant`, async () => {
    const out = await run(() => fixture.calls === 1
      ? [...(partial ? text('Discard this prefix') : []), { type: 'error', error: failure() }]
      : [...text('Recovered answer'), finish('stop')], { admin });
    assert.equal(out.error, undefined);
    assert.ok(!('error' in out.result));
    assert.equal(fixture.calls, 2);
    assert.deepEqual(fixture.delays, [1000]);
    assert.equal(out.chunks.filter(c => c.type === 'start').length, 1);
    assert.equal(out.chunks.filter(c => c.type === 'error').length, 0);
    assert.equal(out.message.parts.filter(p => p.type === 'text').map(p => p.text).join(''), 'Recovered answer');
    assert.equal(new Set(out.raw.filter(p => p.type === 'reset-step').map(p => p.attemptId)).size, 2);
    if (admin) assert.equal(fixture.authReads, 2);
  });
}
test('completed actions remain single-execution when a later model step retries', async () => {
  const tools = Object.fromEntries(['returnOrder', 'bash', 'saveMemory'].map(name => [name, tool({
    inputSchema: jsonSchema({ type: 'object', properties: {}, additionalProperties: false }),
    execute: async () => { fixture.toolCalls++; return { status: 'completed', receipt: name }; },
  })]));
  const out = await run(() => fixture.calls === 1
    ? [...Object.keys(tools).map((toolName, index) => ({ type: 'tool-call', toolCallId: 'call-' + index, toolName, input: '{}' })), finish('tool-calls')]
    : fixture.calls === 2 ? [...text('Wrong partial'), { type: 'error', error: failure() }]
    : [...text('Actions complete'), finish('stop')], { tools });
  assert.equal(out.error, undefined);
  assert.equal(fixture.calls, 3);
  assert.equal(fixture.toolCalls, 3);
  assert.equal(out.message.parts.filter(p => p.type.startsWith('tool-') && p.state === 'output-available').length, 3);
  assert.equal(out.message.parts.filter(p => p.type === 'text').map(p => p.text).join(''), 'Actions complete');
});
test('exhaustion has three dispatches and one sanitized terminal error', async () => {
  const out = await run(() => [...text('Interrupted'), { type: 'error', error: failure() }]);
  assert.equal(fixture.calls, 3);
  assert.deepEqual(fixture.delays, [1000, 2000]);
  assert.ok('error' in out.result);
  assert.equal(out.chunks.filter(c => c.type === 'error').length, 1);
  assert.doesNotMatch(JSON.stringify(out.chunks), /private provider body|offline.invalid/);
});
for (const error of [failure(401), failure(400), Error('unknown'), undefined]) {
  test(`non-retryable streamed error ${error?.message ?? 'undefined'} is terminal`, async () => {
    const out = await run(() => [{ type: 'error', error }]);
    assert.equal(fixture.calls, 1);
    assert.deepEqual(fixture.delays, []);
    assert.ok('error' in out.result);
  });
}
test('transient dispatch failures use durable attempts without nested request retries', async () => {
  const out = await run(() => fixture.calls < 3 ? failure() : [...text('Recovered'), finish('stop')]);
  assert.equal(out.error, undefined);
  assert.equal(fixture.calls, 3);
  assert.deepEqual(fixture.delays, [1000, 2000]);
});
test('logout between durable attempts prevents another provider dispatch', async () => {
  const out = await run(() => { fixture.revoked = true; return [{ type: 'error', error: failure() }]; }, { admin: true });
  assert.match(out.error?.message, /access could not be verified/i);
  assert.equal(fixture.calls, 1);
  assert.equal(fixture.authReads, 2);
});
test('cancellation never dispatches an automatic retry', async () => {
  const controller = new AbortController();
  await run(() => { controller.abort(); return [{ type: 'error', error: failure() }]; }, { signal: controller.signal });
  assert.equal(fixture.calls, 1);
  assert.deepEqual(fixture.delays, []);
});

// Gateway transports JSON error payloads; the real AI SDK turns these into
// StreamProviderError, rather than APICallError. Exercise that exact boundary.
for (const admin of [false, true]) for (const partial of [false, true]) {
  test(`${admin ? 'admin' : 'shopping'} retries a normalized Gateway wire error with ${partial ? 'partial' : 'no'} text`, async () => {
    const out = await run(() => fixture.calls === 1
      ? [...(partial ? text('Discard wire draft') : []), { type: 'error', error: {
        message: 'server_is_overloaded', statusCode: 503, isRetryable: true,
      } }]
      : [...text('Recovered wire answer'), finish('stop')], { admin });
    assert.equal(fixture.calls, 2);
    assert.equal(out.error, undefined);
    assert.ok(!('error' in out.result));
    assert.equal(out.chunks.filter(c => c.type === 'error').length, 0);
    assert.equal(out.message.parts.filter(p => p.type === 'text').map(p => p.text).join(''), 'Recovered wire answer');
  });
}
for (const status of [503, 401]) {
  test(`real Gateway HTTP ${status} dispatch error ${status === 503 ? 'retries' : 'remains terminal'}`, async () => {
    const provider = createGateway({ apiKey: 'offline-fixture', baseURL: 'https://gateway.invalid', fetch: async () =>
      Response.json({ error: { message: 'Controlled provider failure', type: status === 503 ? 'internal_server_error' : 'authentication_error' } }, { status }) });
    let error;
    try { await provider('openai/gpt-5.4-mini').doStream({ prompt: [] }); } catch (failure) { error = failure; }
    assert.equal(error.statusCode, status);
    const out = await run(() => fixture.calls === 1 ? error : [...text('Gateway recovered'), finish('stop')]);
    assert.equal(fixture.calls, status === 503 ? 2 : 1);
    if (status === 503) {
      assert.equal(out.error, undefined);
      assert.ok(!('error' in out.result));
    } else assert.ok(out.error || 'error' in out.result);
  });
}
