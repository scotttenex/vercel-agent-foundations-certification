import { randomUUID } from "node:crypto";
import { isToolUIPart } from "ai";
import type { AdminUIMessage } from "./admin-agent";
import { saveMemoryInputSchema, saveMemoryOutputSchema, type SaveMemoryOutput } from "./admin-sandbox-contract";
import type { AdminToolTurnBudget } from "./admin-tool-budget";
import { operationIdFor } from "./admin-workspace-store";
import { hash, sessionKey } from "./shopping-session";
import { RESPONSE_ERROR } from "./shopping-http";

const errors = {
  400: "Send a valid admin chat request.",
  401: "Sign in to use admin chat.",
  403: "This chat request is not allowed.",
  404: "Conversation not found or expired.",
  409: "The conversation changed. Reconnect before sending another message.",
  413: "This conversation is too long. Please start a new chat.",
  415: "Send a JSON chat request.",
  503: "Admin chat is temporarily unavailable. Reconnect to try again.",
};

export class AdminSessionError extends Error {
  status: number;
  constructor(status: keyof typeof errors) {
    super(errors[status]);
    this.status = status;
  }
}

export type AdminOwner = { id: string; ownerHash: string };
export type AdminConversation = { id: string; authId: string; ownerHash: string };
export type AdminTurnContext = AdminConversation & { messageId: string; assistantId: string };
export type AdminRunContext = AdminTurnContext & { runId: string };
export type AdminConversationMemory = {
  status: "empty" | "loaded" | "unavailable";
  context: string;
  revision?: number;
  notice?: string;
};
export const ADMIN_ANALYSIS_MESSAGE_BYTES = 24 * 1024;
export const ADMIN_OPERATION_RECEIPT_BYTES = { bash: 3072, saveMemory: 1024 } as const;
const STEP_LIMIT_NOTICE = {
  type: "text", state: "streaming", text: "This response reached the step limit. Start a fresh turn for the remaining work.",
} as const;
export type AdminTurn = {
  messageId: string; assistantId: string; fingerprint: string; historyCount: number;
  state: "starting" | "running" | "completed" | "failed"; runId?: string;
  wake?: { id: string; at: number };
  memoryRequiredRevision?: number;
  preloadMemory?: AdminConversationMemory;
  savedMemory?: AdminConversationMemory & { revision: number };
  incompleteReason?: "step-limit";
};
export type AdminSession = AdminConversation & {
  expiresAt: number; revision: number; messages: AdminUIMessage[];
  activeMessageId?: string; turns: Record<string, AdminTurn>;
  lastTurnState?: "completed" | "failed";
  pendingAdmissionHistory?: AdminUIMessage[];
  memory?: AdminConversationMemory;
  memoryRequiredRevision?: number;
  toolBudget?: AdminToolTurnBudget;
};

export function adminSessionKey({ id, authId, ownerHash }: AdminConversation) {
  // Inherit deployment/branch isolation, with a separate admin keyspace.
  return `shipshop:admin:chat:${hash(JSON.stringify([sessionKey(id), authId, ownerHash]))}`;
}

// Compare the exact owned snapshot, as in the return ledger. A racing writer
// returns the winning snapshot for revalidation. Keep nested JSON opaque to Lua.
export const adminSessionScript = `
local current = redis.call('GET', KEYS[1]) or ''
if ARGV[2] ~= '' and current == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'PXAT', ARGV[3])
  return ARGV[2]
end
return current
`;

async function exchange(ref: AdminConversation, previous = "", next = "", expiresAt = 0, signal?: AbortSignal): Promise<string> {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new AdminSessionError(503);
  try {
    const response = await fetch(url, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(["EVAL", adminSessionScript, "1", adminSessionKey(ref), previous, next, String(expiresAt)]),
      cache: "no-store", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new AdminSessionError(503);
    const payload = await response.json();
    if (payload.error || typeof payload.result !== "string") throw new AdminSessionError(503);
    return payload.result;
  } catch { throw new AdminSessionError(503); }
}

function owned(ref: AdminConversation, raw: string): AdminSession {
  if (!raw) throw new AdminSessionError(404);
  let session: AdminSession;
  try { session = JSON.parse(raw); }
  catch { throw new AdminSessionError(503); }
  if (session.id !== ref.id || session.authId !== ref.authId || session.ownerHash !== ref.ownerHash ||
      !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= Date.now()) throw new AdminSessionError(404);
  return session;
}

export async function createAdminConversation(owner: AdminOwner & { expiresAt: number }) {
  if (!Number.isSafeInteger(owner.expiresAt) || owner.expiresAt <= Date.now()) throw new AdminSessionError(401);
  const session: AdminSession = {
    id: randomUUID(), authId: owner.id, ownerHash: owner.ownerHash,
    expiresAt: Math.min(owner.expiresAt, Date.now() + 86400000),
    revision: 0, messages: [], turns: {},
  };
  const next = JSON.stringify(session);
  if (await exchange(session, "", next, session.expiresAt) !== next) throw new AdminSessionError(409);
  return session;
}

export async function readAdminSession(ref: AdminConversation) {
  return owned(ref, await exchange(ref));
}

async function update(ref: AdminConversation, apply: (session: AdminSession) => void, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let raw = await exchange(ref, "", "", 0, signal);
  for (let attempt = 0; attempt < 8; attempt++) {
    signal?.throwIfAborted();
    const session = owned(ref, raw);
    apply(session);
    const next = JSON.stringify(session);
    if (next === raw) return session;
    if (Buffer.byteLength(next) > 1048576) throw new AdminSessionError(413);
    raw = await exchange(ref, raw, next, session.expiresAt, signal);
    if (raw === next) return session;
  }
  throw new AdminSessionError(503);
}

function pendingReceiptBytes(messages: AdminUIMessage[]) {
  let remaining = 0;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.type !== "tool-bash" && part.type !== "tool-saveMemory") continue;
      const limit = part.type === "tool-bash" ? ADMIN_OPERATION_RECEIPT_BYTES.bash : ADMIN_OPERATION_RECEIPT_BYTES.saveMemory;
      if (part.state === "input-available") {
        // Replacing input-available adds one character to state and the
        // output property in addition to the serialized receipt itself.
        remaining += limit + Buffer.byteLength(',"output":') + 1;
      } else if (part.state === "output-available" && part.output?.status === "uncertain") {
        remaining += Math.max(0, limit - Buffer.byteLength(JSON.stringify(part.output)));
      }
    }
  }
  return remaining;
}

export function reserveAdminTurn(ref: AdminConversation, revision: number, message: AdminUIMessage) {
  const fingerprint = hash(JSON.stringify(message));
  const assistantId = randomUUID();
  return update(ref, session => {
    if (Object.hasOwn(session.turns, message.id)) {
      if (session.turns[message.id].fingerprint !== fingerprint) throw new AdminSessionError(409);
      return;
    }
    if (session.activeMessageId || session.revision !== revision ||
        Object.values(session.turns).some(turn => turn.assistantId === message.id)) throw new AdminSessionError(409);
    if (session.messages.length >= 39) throw new AdminSessionError(413);
    const requiredRevision = Math.max(session.memoryRequiredRevision ?? 0, retainedMemoryRevision(session));
    if (requiredRevision > 0) session.memoryRequiredRevision = requiredRevision;
    session.messages.push(message);
    if (Buffer.byteLength(JSON.stringify(session.messages)) + 1 +
        ADMIN_ANALYSIS_MESSAGE_BYTES + pendingReceiptBytes(session.messages) > 131072) {
      throw new AdminSessionError(413);
    }
    session.pendingAdmissionHistory = structuredClone(session.messages);
    const turn: AdminTurn = {
      messageId: message.id, assistantId, fingerprint, historyCount: session.messages.length, state: "starting",
      memoryRequiredRevision: session.memoryRequiredRevision,
    };
    session.turns = { ...session.turns, [message.id]: turn };
    session.activeMessageId = message.id;
    session.revision++;
  });
}

function matchingTurn(session: AdminSession, context: AdminTurnContext) {
  const turn = session.turns[context.messageId];
  if (!Object.hasOwn(session.turns, context.messageId) || turn.assistantId !== context.assistantId) throw new AdminSessionError(409);
  return turn;
}

// The workflow can finish before the HTTP handler receives start()'s reply.
function bindRun(session: AdminSession, context: AdminTurnContext, runId: string) {
  const turn = matchingTurn(session, context);
  if (turn.runId !== undefined) {
    if (turn.runId !== runId) throw new AdminSessionError(409);
  } else {
    if (!runId || turn.state !== "starting" || session.activeMessageId !== turn.messageId ||
        Object.values(session.turns).some(other => other.runId === runId)) throw new AdminSessionError(409);
    turn.runId = runId;
    turn.state = "running";
    delete session.pendingAdmissionHistory;
  }
  return turn;
}

export function attachAdminRun(context: AdminTurnContext, runId: string) {
  return update(context, session => { bindRun(session, context, runId); });
}

export function updateAdminToolBudget(context: AdminRunContext, apply: (budget: AdminToolTurnBudget) => void) {
  return update(context, session => {
    const turn = bindRun(session, context, context.runId);
    if (turn.state !== "running" || session.activeMessageId !== turn.messageId) throw new AdminSessionError(409);
    const budget = session.toolBudget ??= { calls: [] };
    apply(budget);
  });
}

export async function readAdminConversationMemory(context: AdminTurnContext) {
  return eligibleMemory(await readAdminSession(context), context);
}

export async function readAdminRunMemory(context: AdminRunContext) {
  const turn = matchingTurn(await readAdminSession(context), context);
  if (turn.runId !== context.runId) throw new AdminSessionError(409);
  return turn.savedMemory ?? turn.preloadMemory;
}

function eligibleMemory(session: AdminSession, context: AdminTurnContext) {
  const floor = matchingTurn(session, context).memoryRequiredRevision ?? 0;
  const memory = session.memory;
  if (floor > 0 && (memory?.status === "empty" || (memory?.revision ?? 0) < floor)) return;
  return memory;
}

function checkMemoryResult(result: AdminConversationMemory) {
  const { revision } = result;
  if (Buffer.byteLength(result.context) > 8192 || Buffer.byteLength(result.notice ?? "") > 1024 ||
      (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0)) ||
      (result.status === "empty" && (revision ?? 0) > 0) ||
      (result.status === "loaded" && revision === undefined)) {
    throw new AdminSessionError(400);
  }
}

export async function checkpointAdminConversationMemory(context: AdminRunContext, result?: AdminConversationMemory) {
  if (result) checkMemoryResult(result);
  const session = await update(context, session => {
    const turn = bindRun(session, context, context.runId);
    if (turn.preloadMemory) return;
    if (turn.state !== "running" || session.activeMessageId !== turn.messageId) throw new AdminSessionError(409);

    if (result) {
      const floor = turn.memoryRequiredRevision ?? 0;
      updateMemoryCache(session, floor > 0 && (result.status === "empty" || (result.revision ?? 0) < floor)
        ? {
          status: "unavailable", context: "", revision: floor,
          notice: "Saved context could not be loaded at the required revision.",
        }
        : result);
    }
    // A shared unavailable entry needs a fresh load. Once this run selects a
    // preload, redelivery uses that selection even if shared memory advances.
    const memory = eligibleMemory(session, context);
    if (memory && (result || memory.status !== "unavailable")) turn.preloadMemory = memory;
  });
  return session.turns[context.messageId].preloadMemory;
}

function updateMemoryCache(session: AdminSession, result: AdminConversationMemory) {
  const revision = result.revision ?? -1;
  const cachedRevision = session.memory?.revision ?? -1;
  if (!session.memory || revision > cachedRevision ||
      (revision === cachedRevision && session.memory.status === "unavailable" &&
        (result.status === "loaded" || (revision === -1 && result.status === "empty")))) {
    session.memory = result;
  }
}

export async function updateAdminConversationMemory(context: AdminTurnContext, result: AdminConversationMemory) {
  checkMemoryResult(result);
  const session = await update(context, session => {
    matchingTurn(session, context);
    updateMemoryCache(session, result);
  });
  return eligibleMemory(session, context);
}

export async function recordAdminMemorySave(context: AdminRunContext, toolCallId: string, receipt: SaveMemoryOutput,
  loaded: AdminConversationMemory) {
  const revision = matchingSavedMemoryRevision(context, toolCallId, receipt);
  if (!revision) throw new AdminSessionError(409);
  checkMemoryResult(loaded);
  const loadedRevision = loaded.status === "loaded" ? loaded.revision ?? 0 : 0;
  const correction = loadedRevision === revision ? { ...loaded, revision } : {
    status: "unavailable" as const, context: "", revision,
    notice: "Memory was saved, but the updated shared context could not be loaded in this conversation.",
  };
  await update(context, session => {
    const turn = matchingTurn(session, context);
    if (turn.runId !== context.runId) throw new AdminSessionError(409);
    updateMemoryCache(session, loadedRevision > revision ? loaded : correction);
    session.memoryRequiredRevision = Math.max(session.memoryRequiredRevision ?? 0, revision);
    const previous = turn.savedMemory;
    if (turn.state === "running" && session.activeMessageId === turn.messageId &&
        (revision > (previous?.revision ?? 0) ||
          (previous?.revision === revision && previous.status === "unavailable" && correction.status === "loaded"))) {
      turn.savedMemory = correction;
    }
  });
}

export async function claimAdminWake(context: AdminTurnContext, runId: string, id = randomUUID(), signal?: AbortSignal) {
  const saved = await update(context, session => {
    const turn = matchingTurn(session, context);
    if (turn.runId !== runId || session.activeMessageId !== turn.messageId || turn.state !== "running") return;
    const at = Date.now();
    if (!turn.wake || at - turn.wake.at >= 60000) turn.wake = { id, at };
  }, signal);
  return saved.turns[context.messageId].wake?.id === id ? id : false;
}

export function releaseAdminWake(context: AdminTurnContext, runId: string, claimId: string, signal?: AbortSignal) {
  return update(context, session => {
    const turn = matchingTurn(session, context);
    if (turn.runId === runId && turn.state === "running" && turn.wake?.id === claimId) delete turn.wake;
  }, signal);
}

export function failUnadmittedAdminTurn(context: AdminTurnContext) {
  return update(context, session => {
    const turn = matchingTurn(session, context);
    if (turn.runId || turn.state !== "starting" || session.activeMessageId !== turn.messageId) throw new AdminSessionError(409);
    session.lastTurnState = turn.state = "failed";
    delete session.activeMessageId;
    delete session.pendingAdmissionHistory;
    session.revision++;
  });
}

type FinalTurn = { message?: AdminUIMessage; state: "completed" | "failed" };

export async function markAdminStepLimit(context: AdminRunContext) {
  "use step";
  await update(context, session => {
    const turn = bindRun(session, context, context.runId);
    if (turn.state === "running" && session.activeMessageId === turn.messageId) turn.incompleteReason = "step-limit";
  });
}

export function matchingSavedMemoryRevision(context: AdminRunContext, toolCallId: string, receipt: unknown) {
  const parsed = saveMemoryOutputSchema.safeParse(receipt);
  if (!parsed.success || parsed.data.status !== "saved" || parsed.data.assistantId !== context.assistantId ||
      parsed.data.toolCallId !== toolCallId || parsed.data.operationId !== operationIdFor(context, toolCallId)) return 0;
  return parsed.data.revision ?? 0;
}

function savedMemoryRevision(part: AdminUIMessage["parts"][number], context: AdminRunContext) {
  if (part.type !== "tool-saveMemory" || part.state !== "output-available" || part.preliminary || part.providerExecuted ||
      !saveMemoryInputSchema.safeParse(part.input).success) return 0;
  return matchingSavedMemoryRevision(context, part.toolCallId, part.output);
}

function retainedMemoryRevision(session: AdminSession) {
  const { id, authId, ownerHash } = session;
  let requiredRevision = 0;
  for (const { messageId, assistantId, runId, state } of Object.values(session.turns)) {
    if (!runId || (state !== "completed" && state !== "failed")) continue;
    const message = session.messages.find(message => message.id === assistantId && message.role === "assistant");
    if (!message) continue;
    const context = { id, authId, ownerHash, messageId, assistantId, runId };
    for (const part of message.parts) {
      requiredRevision = Math.max(requiredRevision, savedMemoryRevision(part, context));
    }
  }
  return requiredRevision;
}

export function finishAdminTurn(context: AdminRunContext, message: AdminUIMessage | undefined, state: FinalTurn["state"],
  projectAnalysis?: (budget: AdminToolTurnBudget, state: FinalTurn["state"]) => FinalTurn) {
  return update(context, session => {
    const turn = bindRun(session, context, context.runId);
    if (turn.state === "completed" || turn.state === "failed") return;
    if (session.activeMessageId !== turn.messageId) throw new AdminSessionError(409);
    const stepLimited = turn.incompleteReason === "step-limit";
    const budget = session.toolBudget;
    const unfinished = state === "completed" && message?.parts.some(part =>
      (part.type === "text" || part.type === "reasoning") && part.state === "streaming");
    if (unfinished && !stepLimited && !budget?.analysis) throw new Error("Response history could not be saved.");
    const effectiveState = stepLimited || unfinished ? "failed" : state;
    let final: FinalTurn = { message, state: effectiveState };
    if (budget?.analysis) {
      if (!projectAnalysis) throw new AdminSessionError(409);
      final = projectAnalysis(budget, effectiveState);
    }
    if (stepLimited) {
      const envelope = final.message ?? { id: turn.assistantId, role: "assistant" as const, parts: [] };
      // Failed analysis projections already reserve the final notice slot.
      const parts = budget?.analysis ? envelope.parts.slice(0, -1) : envelope.parts.filter(part =>
        part.type !== "text" || part.text !== RESPONSE_ERROR && part.text !== STEP_LIMIT_NOTICE.text);
      final = {
        state: "failed",
        message: { ...envelope, parts: [...parts.map(part =>
          part.type === "text" || part.type === "reasoning" ? { ...part, state: "streaming" as const } : part), STEP_LIMIT_NOTICE] },
      };
    }
    if (budget?.analysis) {
      if (final.message && (final.message.parts.length > 100 ||
          Buffer.byteLength(JSON.stringify(final.message)) > ADMIN_ANALYSIS_MESSAGE_BYTES)) {
        throw new AdminSessionError(413);
      }
    }
    if (final.message) {
      if (final.message.id !== turn.assistantId || final.message.role !== "assistant") throw new AdminSessionError(409);
      if (final.message.parts.length > 100 || Buffer.byteLength(JSON.stringify(final.message)) > 262144) {
        const notice = stepLimited ? STEP_LIMIT_NOTICE
          : { type: "text" as const, text: "This response was too large to save. Please start a new chat.", state: "streaming" as const };
        const tools = final.message.parts.filter(part => isToolUIPart(part) && part.state === "output-available" && !part.preliminary);
        const bounded = { id: turn.assistantId, role: "assistant" as const, parts: [...tools, notice] };
        session.messages.push(bounded.parts.length <= 100 && Buffer.byteLength(JSON.stringify(bounded)) <= 262144
          ? bounded : { ...bounded, parts: [notice] });
        final.state = "failed";
      } else {
        session.messages.push(final.message);
        if (budget?.analysis) {
          const requiredRevision = Math.max(session.memoryRequiredRevision ?? 0,
            ...final.message.parts.map(part => savedMemoryRevision(part, context)));
          if (requiredRevision > 0) session.memoryRequiredRevision = requiredRevision;
        }
      }
    }
    session.lastTurnState = turn.state = final.state;
    delete session.activeMessageId;
    delete session.toolBudget;
    session.revision++;
  });
}

export function repairAdminAssistantParts(
  ref: AdminConversation,
  repairs: ReadonlyArray<{
    context: AdminRunContext;
    replacements: ReadonlyArray<{ previous: AdminUIMessage["parts"][number]; next: AdminUIMessage["parts"][number] }>;
  }>,
) {
  return update(ref, session => {
    let changed = false;
    for (const { context, replacements } of repairs) {
      const turn = matchingTurn(session, context);
      if (turn.runId !== context.runId || (turn.state !== "completed" && turn.state !== "failed")) continue;
      const message = session.messages.find(message => message.id === turn.assistantId && message.role === "assistant");
      if (!message) continue;
      let replaced = false;
      let requiredRevision = session.memoryRequiredRevision ?? 0;
      const parts = message.parts.map(part => {
        if (!isToolUIPart(part)) return part;
        const current = JSON.stringify(part);
        const replacement = replacements.find(({ previous }) => isToolUIPart(previous) &&
          previous.toolCallId === part.toolCallId && previous.type === part.type && JSON.stringify(previous) === current);
        if (!replacement || JSON.stringify(replacement.next) === current) return part;
        replaced = true;
        requiredRevision = Math.max(requiredRevision, savedMemoryRevision(replacement.next, context));
        return replacement.next;
      });
      if (!replaced || Buffer.byteLength(JSON.stringify({ ...message, parts })) > ADMIN_ANALYSIS_MESSAGE_BYTES) continue;
      message.parts = parts;
      if (requiredRevision > 0) session.memoryRequiredRevision = requiredRevision;
      changed = true;
    }
    if (changed) session.revision++;
  });
}

export function publicAdminSession(session: AdminSession) {
  const turn = session.activeMessageId ? session.turns[session.activeMessageId] : undefined;
  const assistants = new Set(session.messages.filter(message => message.role === "assistant").map(message => message.id));
  const interruptedAssistantIds = Object.values(session.turns)
    .filter(turn => turn.state === "failed" && assistants.has(turn.assistantId)).map(turn => turn.assistantId);
  return {
    id: session.id, revision: session.revision, messages: session.messages, expiresAt: session.expiresAt,
    lastTurnState: session.lastTurnState, interruptedAssistantIds,
    activeTurn: turn ? { messageId: turn.messageId, assistantId: turn.assistantId, runId: turn.runId, state: turn.state } : undefined,
  };
}
