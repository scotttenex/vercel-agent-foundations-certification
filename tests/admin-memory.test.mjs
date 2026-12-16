import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const lib = new URL("../lib/", import.meta.url).href;
const hook = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(lib) && specifier.startsWith("./") && !/\.[a-z]+$/.test(specifier)) {
    return next(`${specifier}.ts`, context);
  }
  return next(specifier, context);
} });
const { inspectMemory, normalizedMemoryInput, planMemorySave, renderMemory, sameMemory } = await import("../lib/admin-memory.ts");
const { digest, workspaceNamespace } = await import("../lib/admin-workspace-store.ts");
hook.deregister();

const input = (key, text) => normalizedMemoryInput({ key, kind: "preference", text });
const save = (file, number, change) => planMemorySave(file, change, digest(`op-${number}`), digest(JSON.stringify(change)));
const decode = update => inspectMemory(update.content).file;

test("normalization supersedes the same preference and a replay only acknowledges its historical revision", () => {
  const firstInput = input("  Ｒｅｐｏｒｔ  Format  ", "Use ISO weeks");
  const nextInput = input("report format", "Use calendar weeks");
  const first = save(null, 1, firstInput);
  const later = save(decode(first.update), 2, nextInput);
  const file = decode(later.update);
  assert.equal(file.entries.length, 1);
  assert.equal(file.entries[0].text, "Use calendar weeks");
  assert.equal(file.entries[0].key, "report format");
  assert.deepEqual(save(file, 1, firstInput), { revision: 1, update: undefined });
  assert.throws(() => save(file, 1, nextInput), /different input/);
  assert.equal(renderMemory(file).revision, 2);
  assert.ok(sameMemory(inspectMemory(later.update.content).state, later.update.state));
  assert.ok(!sameMemory(inspectMemory(null).state, later.update.state));
});

test("loss, excess bytes and malformed receipt order cannot turn known memory into an empty file", () => {
  const { update } = save(null, 1, input("key", "value"));
  const file = decode(update);
  assert.equal(renderMemory(null).status, "empty");
  for (const bytes of [Buffer.from([0xff]), Buffer.from("{}"), Buffer.alloc(32 * 1024 + 1),
    Buffer.from(JSON.stringify({ ...file, schemaVersion: 2 })),
    Buffer.from(JSON.stringify({ ...file, revision: 2 })),
    Buffer.from(JSON.stringify({ ...file, appliedOperations: [{ ...file.appliedOperations[0], committedRevision: 2 }] })),
  ]) assert.throws(() => inspectMemory(bytes));
});

test("capacity refuses an extra entry or receipt while preserving all committed rows", () => {
  let file = null;
  for (let i = 1; i <= 20; i++) file = decode(save(file, i, input(`key-${i}`, "one")).update);
  assert.throws(() => save(file, 21, input("overflow", "one")), /20 entries/);
  for (let i = 21; i <= 64; i++) file = decode(save(file, i, input("key-1", `version-${i}`)).update);
  assert.equal(file.entries.length, 20);
  assert.equal(file.appliedOperations.length, 64);
  assert.throws(() => save(file, 65, input("key-1", "overflow")), /64-save/);
  assert.equal(save(file, 1, input("key-1", "one")).revision, 1);
});

test("workspace namespaces include project, actual Preview branch and fixture independently", () => {
  const namespaces = [
    workspaceNamespace("prj_first", { VERCEL_ENV: "production", SHOPPING_REDIS_NAMESPACE: "same" }),
    workspaceNamespace("prj_first", { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "alpha", SHOPPING_REDIS_NAMESPACE: "same" }),
    workspaceNamespace("prj_first", { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "beta", SHOPPING_REDIS_NAMESPACE: "same" }),
    workspaceNamespace("prj_second", { VERCEL_ENV: "production", SHOPPING_REDIS_NAMESPACE: "same" }),
  ];
  assert.equal(new Set(namespaces.map(namespace => namespace.name)).size, 4);
  assert.equal(new Set(namespaces.map(namespace => namespace.key)).size, 4);
  assert.throws(() => workspaceNamespace("prj_first", { VERCEL_ENV: "preview" }), /actual Preview branch/);
});
