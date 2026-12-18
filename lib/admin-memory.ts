import { z } from "zod";
import { digest, WorkspaceCorruptionError, WorkspaceError } from "./admin-workspace-store";
import { saveMemoryInputSchema, type SaveMemoryInput } from "./admin-sandbox-contract";

export const memoryFileLimit = 32 * 1024;
const contextLimit = 8 * 1024;
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const entrySchema = saveMemoryInputSchema.safeExtend({ updatedAt: z.iso.datetime() });
const fileReceiptSchema = z.strictObject({
  operationId: digestSchema, inputDigest: digestSchema, committedRevision: z.int().positive(),
});
const memorySchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision: z.int().positive().max(64),
  entries: z.array(entrySchema).min(1).max(20),
  appliedOperations: z.array(fileReceiptSchema).min(1).max(64),
}).refine(file => file.revision === file.appliedOperations.length &&
  file.appliedOperations.every((receipt, index) => receipt.committedRevision === index + 1) &&
  new Set(file.appliedOperations.map(receipt => receipt.operationId)).size === file.revision &&
  new Set(file.entries.map(entry => normalizeKey(entry.key))).size === file.entries.length &&
  file.entries.every(entry => normalizeKey(entry.key) === entry.key));

export type MemoryEntry = z.infer<typeof entrySchema>;
export type MemoryFile = z.infer<typeof memorySchema>;
export type MemoryState = { revision: 0; digest: null } | { revision: number; digest: string };
export type MemoryLoad = { status: "empty" | "loaded" | "unavailable"; context: string; revision?: number; notice?: string };
export const neverWritten: MemoryState = { revision: 0, digest: null };

const normalizeKey = (key: string) => key.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

export function normalizedMemoryInput(input: unknown): SaveMemoryInput {
  const value = saveMemoryInputSchema.parse(input);
  const normalized = saveMemoryInputSchema.safeParse({ ...value, key: normalizeKey(value.key) });
  if (!normalized.success) throw new WorkspaceError("Use a shorter memory key after normalization.");
  return normalized.data;
}

export function inspectMemory(bytes: Buffer | null) {
  if (bytes === null) return { file: null, state: neverWritten };
  if (bytes.byteLength > memoryFileLimit) throw new WorkspaceCorruptionError("Saved memory exceeds its file limit.");
  try {
    const file = memorySchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    return { file, state: { revision: file.revision, digest: digest(bytes) } satisfies MemoryState };
  } catch {
    throw new WorkspaceCorruptionError("Saved memory could not be validated.");
  }
}

export function sameMemory(a: MemoryState, b: MemoryState) {
  return a.revision === b.revision && a.digest === b.digest;
}

export function renderMemory(file: MemoryFile | null): MemoryLoad {
  if (!file) return { status: "empty", context: "" };
  const context = JSON.stringify(file.entries.map(({ key, kind, text }) => ({ key, kind, text })));
  if (Buffer.byteLength(context) > contextLimit) throw new WorkspaceError("Saved memory exceeds its context limit.");
  return { status: "loaded", context, revision: file.revision };
}

export function planMemorySave(previous: MemoryFile | null, input: SaveMemoryInput, operationId: string, inputDigest: string) {
  const applied = previous?.appliedOperations ?? [];
  const existing = applied.find(receipt => receipt.operationId === operationId);
  if (existing) {
    if (existing.inputDigest !== inputDigest) throw new WorkspaceError("This save was already registered with different input.");
    return { revision: existing.committedRevision, update: undefined };
  }
  if (applied.length >= 64) throw new WorkspaceError("Saved memory has reached its 64-save receipt limit.");
  const entry = { ...input, updatedAt: new Date().toISOString() };
  const entries = [...(previous?.entries ?? [])];
  const existingIndex = entries.findIndex(item => item.key === entry.key);
  if (existingIndex === -1) {
    if (entries.length >= 20) throw new WorkspaceError("Saved memory has reached 20 entries. Update an existing key.");
    entries.push(entry);
  } else entries[existingIndex] = entry;
  const revision = applied.length + 1;
  const file = memorySchema.parse({ schemaVersion: 1, revision, entries,
    appliedOperations: [...applied, { operationId, inputDigest, committedRevision: revision }],
  });
  renderMemory(file);
  const content = Buffer.from(JSON.stringify(file));
  if (content.byteLength > memoryFileLimit) throw new WorkspaceError("Saved memory would exceed its file limit.");
  return { revision, update: { content, state: { revision, digest: digest(content) }, entry } };
}
