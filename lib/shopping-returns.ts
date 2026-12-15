import { randomUUID } from "node:crypto";
import { getHookByToken, getRun, resumeHook } from "workflow/api";
import { RunExpiredError, WorkflowRunNotFoundError } from "workflow/errors";
import { returnTaskSchema, type ReturnTask } from "./return-contract";
import { hash, recordReturnReference, sessionKey, ShoppingSessionError } from "./shopping-session";
import type { ShoppingTurnContext } from "./shopping-completion";

type SessionOwner = Pick<ShoppingTurnContext, "id" | "ownerHash">;
export type ReturnOwner = Pick<ShoppingTurnContext, "id" | "ownerHash" | "messageId">;
export type ReturnRequest = ReturnOwner & { actionId: string; reason: string };
export type ReturnRun = ReturnRequest & { runId: string };
export type Effect = "notifying" | "authorizing" | "filing";
export type ReturnAction = {
  sessionId: string;
  ownerHash: string;
  reasonHash: string;
  expiresAt: number;
  task: ReturnTask;
  runId?: string;
  items?: { productId: string; quantity: number }[];
  intent?: { effect: Effect; token: string };
  authorizationId?: string;
  filingAttempts?: number;
  retryableFilingAttempt?: number;
  writeId?: string;
  wake?: { id: string; at: number };
};

const notFound = () => new ShoppingSessionError(404, "Return request not found.");
const unavailable = () => new ShoppingSessionError(503, "Return tracking is temporarily unavailable.");

// One deterministic UUIDv8 per conversation/order lets reservations and status
// lookups share one Redis key, without a separately expiring order index.
function actionIdFor(id: string, orderId: string) {
  const hex = hash(JSON.stringify([sessionKey(id), "return", orderId]));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function admissionToken(id: string, actionId: string) {
  return `shopping-return:${hash(`${sessionKey(id)}:${actionId}`)}`;
}

// Compare the exact snapshot used to make the decision. Redis serializes
// competing writers and returns the winning snapshot, including on a race.
// Never decode user data in Lua or extend the original absolute expiration.
export const returnScript = `
local current = redis.call('GET', KEYS[1]) or ''
if ARGV[2] ~= '' and current == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'PXAT', ARGV[3])
  return ARGV[2]
end
return current
`;

type Reference = SessionOwner & { actionId: string };
async function exchange(ref: Reference, previous = "", next?: ReturnAction): Promise<string> {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw unavailable();
  const key = `${sessionKey(ref.id)}:return:${ref.actionId}`;
  try {
    const response = await fetch(url, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(["EVAL", returnScript, "1", key, previous, next ? JSON.stringify(next) : "", String(next?.expiresAt ?? 0)]),
      cache: "no-store", signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw unavailable();
    const payload = await response.json();
    if (payload.error || typeof payload.result !== "string") throw unavailable();
    return payload.result;
  } catch { throw unavailable(); }
}

function ownedAction(ref: Reference, raw: string): ReturnAction {
  if (!raw) throw notFound();
  const action: ReturnAction = JSON.parse(raw);
  if (action.sessionId !== ref.id || action.ownerHash !== ref.ownerHash ||
      action.task.actionId !== ref.actionId || !Number.isSafeInteger(action.expiresAt) ||
      action.expiresAt <= Date.now()) throw notFound();
  return action;
}

// GET and repeated admissions must see the same lifecycle. This projection
// never changes the ledger or resumes a hook.
async function projectReturn(ref: Reference, action: ReturnAction, confirmedRun?: ReturnType<typeof getRun>) {
  if (!action.runId) throw notFound();
  const task = returnTaskSchema.parse(action.task);
  if (["filed", "failed", "outcome_unknown"].includes(task.status)) return { task };
  const run = confirmedRun ?? getRun(action.runId);
  let status;
  try {
    const exists = confirmedRun !== undefined || await run.exists;
    status = exists ? await run.status : "missing";
  } catch (error) {
    if (!WorkflowRunNotFoundError.is(error) && !RunExpiredError.is(error)) throw error;
    status = "missing";
  }
  if (status === "pending") return { task, pending: run };
  if (status === "running") return { task };

  // Completion can race the first read. Preserve a subsequently confirmed
  // result even when Workflow no longer has its run.
  const latest = ownedAction(ref, await exchange(ref));
  if (latest.runId !== action.runId) throw unavailable();
  if (["filed", "failed", "outcome_unknown"].includes(latest.task.status)) {
    return { task: returnTaskSchema.parse(latest.task) };
  }
  return { task: returnTaskSchema.parse({
    ...latest.task,
    // Cancellation does not abort executing steps, even before their intent write.
    status: "outcome_unknown",
    message: status === "missing"
      ? "Return tracking is unavailable. Do not submit this request again until its outcome is checked."
      : "Return processing stopped. Check this request's outcome before submitting another.",
  }) };
}

export async function readReturnTask(owner: SessionOwner, actionId: string, referenced = false): Promise<ReturnTask> {
  if (!returnTaskSchema.shape.actionId.safeParse(actionId).success) throw notFound();
  const ref = { id: owner.id, ownerHash: owner.ownerHash, actionId };
  const raw = await exchange(ref);
  // The authenticated route establishes this pointer before any child starts.
  // An absent/unbound record may still appear; expired or foreign records must
  // retain the normal 404 and cannot be made retryable by a pointer alone.
  if (!raw && referenced) throw unavailable();
  const action = ownedAction(ref, raw);
  if (!action.runId && referenced) throw unavailable();
  return (await projectReturn(ref, action)).task;
}

export async function readReturnAction(run: ReturnRun): Promise<ReturnAction> {
  const action = ownedAction(run, await exchange(run));
  if (!run.runId || action.runId !== run.runId || action.reasonHash !== hash(run.reason)) throw notFound();
  return action;
}

// Only synchronous ledger edits belong in this retry loop. A child may start
// before the parent's attach step, so either can bind the same run first.
export async function updateReturn(run: ReturnRun, edit: (action: ReturnAction) => void) {
  let raw = await exchange(run);
  const reasonHash = hash(run.reason);
  for (let tries = 0; tries < 8; tries++) {
    const action = ownedAction(run, raw);
    if (!run.runId || action.reasonHash !== reasonHash ||
        (action.runId && action.runId !== run.runId)) throw notFound();
    const { expiresAt, task: { orderId } } = action;
    action.runId = run.runId;
    edit(action);
    if (action.runId !== run.runId || action.task.actionId !== run.actionId || action.task.orderId !== orderId ||
        action.sessionId !== run.id || action.ownerHash !== run.ownerHash ||
        action.reasonHash !== reasonHash || action.expiresAt !== expiresAt) throw notFound();
    if (JSON.stringify(action) === raw) return action;
    // Identical edits by competing writers must not mistake another writer's
    // snapshot for their own successful CAS (for example, two increments).
    action.writeId = randomUUID();
    const next = JSON.stringify(action);
    raw = await exchange(run, raw, action);
    if (raw === next) return action;
  }
  throw unavailable();
}

const wakeWindow = 60_000;

async function admittedTask(request: ReturnRequest, token: string, action: ReturnAction, confirmedRun?: ReturnType<typeof getRun>) {
  const { task, pending } = await projectReturn(request, action, confirmedRun);
  if (!pending || task.status !== "queued" || action.reasonHash !== hash(request.reason) ||
      (action.wake && Date.now() - action.wake.at < wakeWindow) ||
      Date.now() - (await pending.createdAt).getTime() < wakeWindow) return task;

  // Only a matching admission may wake the resolved original holder. The
  // atomic claim covers concurrent retries across processes and deployments.
  const hook = await getHookByToken(token);
  if (hook.runId !== action.runId) throw unavailable();
  const wake = { id: randomUUID(), at: Date.now() };
  const latest = await updateReturn({ ...request, runId: hook.runId }, current => {
    if (current.task.status !== "queued" || (current.wake && wake.at - current.wake.at < wakeWindow)) return;
    current.wake = wake;
  });
  if (latest.wake?.id === wake.id) await resumeHook(hook, { type: "return-admission-recovery" });
  return returnTaskSchema.parse(latest.task);
}

export async function reserveReturnStep(owner: ReturnOwner, orderId: string, reason: string) {
  "use step";
  if (!owner.messageId) throw notFound();
  const actionId = actionIdFor(owner.id, orderId);
  // Check the active, owned turn and save its recovery pointer before start.
  // The pointer is not a receipt: GET still requires a bound child run.
  await recordReturnReference(owner.id, owner.ownerHash, owner.messageId, { actionId, orderId });
  const ref = { ...owner, actionId };
  const fresh: ReturnAction = {
    sessionId: owner.id, ownerHash: owner.ownerHash, reasonHash: hash(reason),
    expiresAt: Date.now() + 2 * 86_400_000,
    task: { actionId, orderId, status: "queued", message: "Return request started for processing. You can keep shopping." },
  };
  const action = ownedAction(ref, await exchange(ref, "", fresh));
  if (action.task.orderId !== orderId) throw notFound();
  const token = admissionToken(owner.id, actionId);
  return {
    task: action.runId ? await admittedTask({ ...ref, reason }, token, action) : returnTaskSchema.parse(action.task),
    conflict: action.reasonHash !== fresh.reasonHash,
    attached: Boolean(action.runId),
    token,
  };
}

export async function attachReturnStep(request: ReturnRequest, token: string, admittedId?: string) {
  "use step";
  if (token !== admissionToken(request.id, request.actionId)) throw notFound();
  const runId = admittedId ?? (await getHookByToken(token)).runId;
  const run = getRun(runId);
  // A start hook can name a candidate before the run actually materializes.
  if (!await run.exists) {
    const existing = ownedAction(request, await exchange(request));
    if (existing.runId) return admittedTask(request, token, existing);
    const hook = await getHookByToken(token);
    if (hook.runId !== runId) throw unavailable();
    await resumeHook(hook, { type: "return-admission-recovery" });
    if (!await getRun(runId).exists) throw unavailable();
  }
  const action = await updateReturn({ ...request, runId }, () => {});
  return admittedTask(request, token, action, run);
}
