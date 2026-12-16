import { randomUUID } from "node:crypto";
import { isToolUIPart } from "ai";
import type { AdminUIMessage } from "./admin-agent";
import { hash, sessionKey } from "./shopping-session";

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
export type AdminTurn = {
  messageId: string; assistantId: string; fingerprint: string; historyCount: number;
  state: "starting" | "running" | "completed" | "failed"; runId?: string;
  wake?: { id: string; at: number };
};
export type AdminSession = AdminConversation & {
  expiresAt: number; revision: number; messages: AdminUIMessage[];
  activeMessageId?: string; turns: Record<string, AdminTurn>;
  lastTurnState?: "completed" | "failed";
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
    session.messages.push(message);
    if (Buffer.byteLength(JSON.stringify(session.messages)) > 131072) throw new AdminSessionError(413);
    const turn: AdminTurn = { messageId: message.id, assistantId, fingerprint, historyCount: session.messages.length, state: "starting" };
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
  }
  return turn;
}

export function attachAdminRun(context: AdminTurnContext, runId: string) {
  return update(context, session => { bindRun(session, context, runId); });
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
    session.revision++;
  });
}

export function finishAdminTurn(context: AdminTurnContext & { runId: string }, message: AdminUIMessage | undefined, state: "completed" | "failed") {
  return update(context, session => {
    const turn = bindRun(session, context, context.runId);
    if (turn.state === "completed" || turn.state === "failed") return;
    if (session.activeMessageId !== turn.messageId) throw new AdminSessionError(409);
    if (message) {
      if (message.id !== turn.assistantId || message.role !== "assistant") throw new AdminSessionError(409);
      if (message.parts.length > 100 || Buffer.byteLength(JSON.stringify(message)) > 262144) {
        const notice = { type: "text" as const, text: "This response was too large to save. Please start a new chat.", state: "streaming" as const };
        const tools = message.parts.filter(part => isToolUIPart(part) && part.state === "output-available" && !part.preliminary);
        const bounded = { id: turn.assistantId, role: "assistant" as const, parts: [...tools, notice] };
        session.messages.push(bounded.parts.length <= 100 && Buffer.byteLength(JSON.stringify(bounded)) <= 262144
          ? bounded : { ...bounded, parts: [notice] });
        state = "failed";
      } else session.messages.push(message);
    }
    session.lastTurnState = turn.state = state;
    delete session.activeMessageId;
    session.revision++;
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
