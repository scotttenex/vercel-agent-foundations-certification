import { createHash } from "node:crypto";
import type { AdminAnalysisSourceKind } from "./admin-analysis-contract";
import type { AdminOperationStatus, BashInput, BashOutput, SaveMemoryInput, SaveMemoryOutput } from "./admin-sandbox-contract";
import type { MemoryState, MemoryLoad, MemoryEntry } from "./admin-memory";

export type AdminWorkspaceContext = {
  id: string;
  authId: string;
  ownerHash: string;
  messageId: string;
  assistantId: string;
  runId: string;
};

export type AdminWorkspaceOwner = Pick<AdminWorkspaceContext, "id" | "authId" | "ownerHash">;
type WorkspaceIdentity = { projectId: string; environment: string; previewBranch: string | null; fixtureOverride: string | null };
export type WorkspaceNamespace = { identity: WorkspaceIdentity; key: string; name: string };

export const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

export function workspaceNamespace(projectId: string, env: NodeJS.ProcessEnv = process.env): WorkspaceNamespace {
  const environment = env.VERCEL_ENV ?? "development";
  const previewBranch = environment === "preview" ? env.VERCEL_GIT_COMMIT_REF : null;
  if (!/^prj_[A-Za-z0-9]+$/.test(projectId) || environment === "preview" && !previewBranch?.trim()) {
    throw new WorkspaceError("Sandbox setup requires a linked project and the actual Preview branch.");
  }
  const identity = { projectId, environment, previewBranch: previewBranch ?? null, fixtureOverride: env.SHOPPING_REDIS_NAMESPACE ?? null };
  const hash = digest(JSON.stringify(["shipshop-admin-workspace-v1", identity]));
  return { identity, key: `shipshop:admin:workspace:{${hash}}`, name: `shipshop-admin-${hash.slice(0, 40)}` };
}

export class WorkspaceError extends Error {}
export class WorkspaceCorruptionError extends WorkspaceError {}

export type ArtifactRecord = { artifactId: string; sourceKind: AdminAnalysisSourceKind; digest: string; bytes: number; expiresAt: number };
export type ReceiptInput =
  | { kind: "load"; input: null }
  | { kind: "stage"; input: ArtifactRecord }
  | { kind: "bash"; input: BashInput }
  | { kind: "save"; input: SaveMemoryInput };
export type WorkspaceOutcome =
  | { kind: "load"; output: MemoryLoad }
  | { kind: "stage"; output: { artifactId: string } | { error: string } }
  | { kind: "bash"; output: BashOutput; detail: AdminOperationStatus }
  | { kind: "save"; output: SaveMemoryOutput };
export type Receipt = ReceiptInput & {
  owner: AdminWorkspaceContext; operationId: string; toolCallId: string; inputDigest: string;
  state: "queued" | "running" | "terminal" | "uncertain"; createdAt: number; outcome?: WorkspaceOutcome;
  admission?: "waiting" | "claimed";
  evidence?: CheckpointEvidence;
  providerCommandId?: string;
};
export type ReceiptBook = { schemaVersion: 1; receipts: Receipt[] };

export type NameRetry = {
  batchId: string; attemptId: string; token: string; generation: number; ordinal: number;
  status?: "rate-limited"; retryAt?: number;
  prior?: Omit<NameRetry, "prior">;
};
export type NameIntent = (
  | { kind: "create"; effect: string }
  | { kind: "resume"; effect: string; parent: string; previousSessionId?: string; baseline?: string[] }
) & { retry?: NameRetry };
type CheckpointEvidence = {
  snapshotId: string; sessionId: string; parentSnapshotId?: string;
  writeSnapshotId?: string; writeSessionId?: string; memory: MemoryState;
};
export type NameAcknowledgment = {
  attemptId: string; token: string; generation: number; session: { id: string; parent?: string };
};
export type Checkpoint = {
  phase: "bootstrap" | "work" | "verify";
  intent?: NameIntent;
  session?: { id: string; parent?: string };
  nameAcknowledgment?: NameAcknowledgment;
  stopEffect?: string;
  witness?: MemoryState;
  startedFrom?: string;
  startedFromSession?: string;
};
export type Claim = {
  op: Receipt; token: string; generation: number; usableUntil: number; yielded?: boolean; blocked?: string;
  effects: Record<string, string>; unsentEffects?: Record<string, string>; checkpoint: Checkpoint; receiver?: AdminWorkspaceContext;
  commandId?: string;
  commandOutputFailure?: "limit" | "logs";
  expectedSave?: { state: MemoryState; entry: MemoryEntry };
  outcome?: WorkspaceOutcome;
};
export type Workspace = {
  schemaVersion: 1; identity: WorkspaceIdentity; name: string; creationMarker: string;
  generation: number; initialized: boolean;
  committed?: { snapshotId: string; memory: MemoryState };
  active?: Claim;
};

export const operationIdFor = (context: AdminWorkspaceContext, toolCallId: string) =>
  digest(JSON.stringify([context.id, context.authId, context.ownerHash, context.messageId, context.assistantId, context.runId, toolCallId]));

export function receiptMatches(ref: AdminWorkspaceOwner, receipt: Receipt, assistantId: string) {
  const owner = receipt.owner;
  return owner.id === ref.id && owner.authId === ref.authId && owner.ownerHash === ref.ownerHash && owner.assistantId === assistantId;
}

const bookKey = (ns: WorkspaceNamespace, owner: AdminWorkspaceOwner, assistantId: string) =>
  `${ns.key}:turn:${digest(JSON.stringify([owner.id, owner.authId, owner.ownerHash, assistantId]))}`;

const readScript = "return redis.call('GET', KEYS[1]) or ''";
export const workspaceCasScript = `
local workspace = redis.call('GET', KEYS[1]) or ''
local book = redis.call('GET', KEYS[2]) or ''
if workspace ~= ARGV[1] or book ~= ARGV[2] then return 0 end
if ARGV[3] ~= '' then redis.call('SET', KEYS[1], ARGV[3]) end
if ARGV[4] ~= '' then redis.call('SET', KEYS[2], ARGV[4], 'PXAT', ARGV[5]) end
return 1
`;

async function redis(command: unknown[], signal: AbortSignal): Promise<unknown> {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new WorkspaceError("Sandbox coordination storage is unavailable.");
  try {
    const response = await fetch(url, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(command), cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) throw new Error();
    const body = await response.json();
    if (body.error || !("result" in body)) throw new Error();
    return body.result;
  } catch { throw new WorkspaceError("Sandbox coordination storage is unavailable."); }
}

async function read(key: string, signal: AbortSignal) {
  const raw = await redis(["EVAL", readScript, "1", key], signal);
  if (typeof raw !== "string") throw new WorkspaceError("Invalid Sandbox coordination record.");
  return raw;
}

function decode<T>(raw: string): T {
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.schemaVersion === 1) return parsed;
  } catch { /* reject malformed metadata */ }
  throw new WorkspaceError("Invalid Sandbox coordination record.");
}

export function readWorkspace(ns: WorkspaceNamespace, signal: AbortSignal) {
  return read(ns.key, signal).then(raw => {
    if (!raw) return { raw, workspace: undefined };
    const workspace = decode<Workspace>(raw);
    if (workspace.name !== ns.name || JSON.stringify(workspace.identity) !== JSON.stringify(ns.identity) ||
        workspace.initialized !== !!workspace.committed || !/^[a-f0-9]{32}$/.test(workspace.creationMarker) ||
        !Number.isSafeInteger(workspace.generation) || workspace.generation < 0 ||
        workspace.active && workspace.active.generation !== workspace.generation) {
      throw new WorkspaceError("Sandbox workspace lineage is invalid.");
    }
    return { raw, workspace };
  });
}

export async function readReceiptBook(ns: WorkspaceNamespace, owner: AdminWorkspaceOwner, assistantId: string, signal: AbortSignal) {
  const raw = await read(bookKey(ns, owner, assistantId), signal);
  const book = raw ? decode<ReceiptBook>(raw) : { schemaVersion: 1 as const, receipts: [] };
  if (!Array.isArray(book.receipts) || book.receipts.length > 100 ||
      book.receipts.some(receipt => !receiptMatches(owner, receipt, assistantId))) {
    throw new WorkspaceError("Invalid Sandbox receipt ownership.");
  }
  return { raw, book };
}

export function setReceipt(book: ReceiptBook, receipt: Receipt) {
  const index = book.receipts.findIndex(row => row.operationId === receipt.operationId);
  if (index !== -1) book.receipts[index] = receipt;
  else {
    if (book.receipts.length === 100) throw new WorkspaceError("This turn reached its Sandbox operation limit.");
    book.receipts.push(receipt);
  }
}

export async function workspaceCas(
  ns: WorkspaceNamespace, before: string, workspace: Workspace, signal: AbortSignal,
  receipts?: { before: string; book: ReceiptBook; owner: AdminWorkspaceContext },
) {
  const next = JSON.stringify(workspace);
  const nextBook = receipts ? JSON.stringify(receipts.book) : "";
  // Workspace state is permanent. An unresolved operation's complete receipt is
  // also in its active claim, including after the owning conversation expires.
  const result = await redis(["EVAL", workspaceCasScript, "2", ns.key,
    receipts ? bookKey(ns, receipts.owner, receipts.owner.assistantId) : `${ns.key}:unused`,
    before, receipts?.before ?? "", next, nextBook, String(Date.now() + 86_400_000),
  ], signal);
  return result === 1;
}
