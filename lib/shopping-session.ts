import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ShoppingUIMessage } from "./agent";

export const SESSION_COOKIE = "shopping_session";
export const SESSION_SECONDS = 86400;
export class ShoppingSessionError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
type ReturnReference = { actionId: string; orderId: string };
export type ShoppingTurn = {
  messageId: string; assistantId: string; fingerprint: string; historyCount: number;
  state: "starting" | "running" | "completed" | "failed"; runId?: string;
  wake?: { id: string; at: number };
  returnReferences?: ReturnReference[];
};
export type ShoppingSession = {
  id: string; ownerHash: string; expiresAt: number; revision: number;
  messages: ShoppingUIMessage[]; activeMessageId?: string; turns: Record<string, ShoppingTurn>;
  lastTurnState?: "completed" | "failed";
};
export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export function sessionKey(id: string) {
  const environment = process.env.VERCEL_ENV ?? "development";
  const namespace = process.env.SHOPPING_REDIS_NAMESPACE ?? `${environment}:${environment === "preview" ? hash(process.env.VERCEL_GIT_COMMIT_REF ?? "preview").slice(0, 16) : "default"}`;
  return `shipshop:chat:${namespace}:${id}`;
}

// A single-key script keeps acceptance, revisions and completion atomic. Reads
// also go through EVAL, rather than a potentially lagging read replica.
export const sessionScript = `
local op = ARGV[1]
local data = redis.call('GET', KEYS[1])
local input = cjson.decode(ARGV[4])
if op == 'create' then
  if data then return cjson.encode({status=409}) end
  redis.call('SET', KEYS[1], ARGV[4], 'PXAT', input.expiresAt)
  return cjson.encode({session=input})
end
if not data then return cjson.encode({status=404}) end
local s = cjson.decode(data)
if s.ownerHash ~= ARGV[2] or s.expiresAt <= tonumber(ARGV[3]) then return cjson.encode({status=404}) end
if op == 'reserve' then
  local old = s.turns[input.messageId]
  if old then
    if old.fingerprint ~= input.fingerprint then return cjson.encode({status=409}) end
    return cjson.encode({session=s})
  end
  if s.activeMessageId or s.revision ~= input.revision then return cjson.encode({status=409}) end
  for _, message in ipairs(s.messages) do
    if type(message) == 'string' then message = cjson.decode(message) end
    if #message.parts > 100 then return cjson.encode({status=413}) end
    if message.id == input.messageId then return cjson.encode({status=409}) end
  end
  if #s.messages >= 39 then return cjson.encode({status=413}) end
  table.insert(s.messages, input.message)
  if string.len(cjson.encode(s.messages)) > 131072 then return cjson.encode({status=413}) end
  input.turn.historyCount = #s.messages
  s.turns[input.messageId] = input.turn
  s.activeMessageId = input.messageId
  s.revision = s.revision + 1
elseif op == 'attach' then
  local t = s.turns[input.messageId]
  if not t then return cjson.encode({status=409}) end
  if not t.runId and (s.activeMessageId ~= input.messageId or t.state ~= 'starting') then return cjson.encode({status=409}) end
  if t.runId and t.runId ~= input.runId then return cjson.encode({status=409}) end
  t.runId = input.runId
  if t.state == 'starting' then t.state = 'running' end
elseif op == 'reference-return' then
  local t = s.turns[input.messageId]
  if not t or s.activeMessageId ~= input.messageId or (t.state ~= 'starting' and t.state ~= 'running') then return cjson.encode({status=409}) end
  for _, turn in pairs(s.turns) do
    for _, ref in ipairs(turn.returnReferences or {}) do
      if ref.actionId == input.actionId then
        if ref.orderId ~= input.orderId then return cjson.encode({status=409}) end
        return cjson.encode({session=s})
      end
    end
  end
  -- An assistant response is limited to 100 parts. References are metadata,
  -- independent of the history revision and of the parent's eventual result.
  t.returnReferences = t.returnReferences or {}
  if #t.returnReferences >= 100 then return cjson.encode({status=413}) end
  table.insert(t.returnReferences, {actionId=input.actionId, orderId=input.orderId})
elseif op == 'wake' then
  local t = s.turns[input.messageId]
  if not t or t.runId ~= input.runId or s.activeMessageId ~= input.messageId or (t.state ~= 'starting' and t.state ~= 'running') then return cjson.encode({session=s}) end
  if t.wake and tonumber(ARGV[3]) - t.wake.at < 60000 then return cjson.encode({session=s}) end
  t.wake = {id=input.wakeId, at=tonumber(ARGV[3])}
elseif op == 'fail-unadmitted' then
  local t = s.turns[input.messageId]
  if not t or t.runId or t.state ~= 'starting' then return cjson.encode({status=409}) end
  t.state = 'failed'
  s.lastTurnState = 'failed'
  if s.activeMessageId == input.messageId then s.activeMessageId = nil end
  s.revision = s.revision + 1
elseif op == 'finish' then
  local t = s.turns[input.messageId]
  if not t then return cjson.encode({status=404}) end
  if input.runId then
    if t.runId and t.runId ~= input.runId then return cjson.encode({status=409}) end
    t.runId = input.runId
  end
  if t.state ~= 'completed' and t.state ~= 'failed' then
    if input.message and (string.len(input.message) > 262144 or input.partCount > 100) then
      input.message = input.overflowMessage
      input.state = 'failed'
    end
    if input.message then table.insert(s.messages, input.message) end
    t.state = input.state
    s.lastTurnState = input.state
    if s.activeMessageId == input.messageId then s.activeMessageId = nil end
    s.revision = s.revision + 1
  end
end
local encoded = cjson.encode(s)
if string.len(encoded) > 1048576 then return cjson.encode({status=413}) end
if op ~= 'read' then redis.call('SET', KEYS[1], encoded, 'PXAT', s.expiresAt) end
return cjson.encode({session=s})
`;

async function mutate(op: string, id: string, owner: string, input: unknown = {}): Promise<ShoppingSession> {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new ShoppingSessionError(503, "Shopping history is temporarily unavailable.");
  try {
    const response = await fetch(url, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(["EVAL", sessionScript, "1", sessionKey(id), op, owner, String(Date.now()), JSON.stringify(input)]),
      cache: "no-store", signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error("Storage unavailable");
    const payload = await response.json();
    if (payload.error || typeof payload.result !== "string") throw new Error("Invalid storage result");
    const result = JSON.parse(payload.result);
    if (result.status) throw new ShoppingSessionError(result.status, result.status === 404 ? "Conversation not found or expired." : result.status === 413 ? "This conversation is too long. Please start a new chat." : "The conversation changed. Reconnect before sending another message.");
    // Keep message payloads opaque to Lua so nested empty arrays retain their
    // JSON shape on Redis implementations with different CJSON behavior.
    if (!Array.isArray(result.session.messages)) result.session.messages = [];
    result.session.messages = result.session.messages.map((message: string | ShoppingUIMessage) => typeof message === "string" ? JSON.parse(message) : message);
    return result.session;
  } catch (error) {
    if (error instanceof ShoppingSessionError) throw error;
    throw new ShoppingSessionError(503, "Shopping history is temporarily unavailable. Reconnect to try again.");
  }
}
export async function createSession() {
  const secret = randomBytes(32).toString("hex");
  const session: ShoppingSession = { id: randomUUID(), ownerHash: hash(secret), expiresAt: Date.now() + SESSION_SECONDS * 1000, revision: 0, messages: [], turns: {} };
  await mutate("create", session.id, session.ownerHash, session);
  return { session, cookie: `${session.id}.${secret}` };
}
export function sessionIdentity(cookie: string | undefined, id?: string) {
  const match = cookie?.match(/^([a-f0-9-]{36})\.([a-f0-9]{64})$/);
  if (!match || (id && match[1] !== id)) throw new ShoppingSessionError(404, "Conversation not found or expired.");
  return { id: match[1], ownerHash: hash(match[2]) };
}
export const readSession = (id: string, owner: string) => mutate("read", id, owner);
export async function recordReturnReference(id: string, ownerHash: string, messageId: string, reference: ReturnReference) {
  await mutate("reference-return", id, ownerHash, { messageId, actionId: reference.actionId, orderId: reference.orderId });
}
export async function reserveTurn(session: ShoppingSession, revision: number, message: ShoppingUIMessage) {
  const fingerprint = hash(JSON.stringify(message));
  const turn: ShoppingTurn = { messageId: message.id, assistantId: randomUUID(), fingerprint, historyCount: 0, state: "starting" };
  return mutate("reserve", session.id, session.ownerHash, { messageId: message.id, fingerprint, revision, message: JSON.stringify(message), turn });
}
export const failUnadmittedTurn = (id: string, owner: string, messageId: string) => mutate("fail-unadmitted", id, owner, { messageId });
export const attachRun = (id: string, owner: string, messageId: string, runId: string) => mutate("attach", id, owner, { messageId, runId });
export async function claimRunWake(session: ShoppingSession, turn: ShoppingTurn & { runId: string }) {
  const wakeId = randomUUID();
  const claimed = await mutate("wake", session.id, session.ownerHash, { messageId: turn.messageId, runId: turn.runId, wakeId });
  return claimed.turns[turn.messageId]?.wake?.id === wakeId;
}
export const finishTurn = (id: string, owner: string, messageId: string, message: ShoppingUIMessage | undefined, state: "completed" | "failed", runId?: string) => mutate("finish", id, owner, {
  messageId, message: message ? JSON.stringify(message) : undefined, partCount: message?.parts.length ?? 0, state, runId,
  overflowMessage: JSON.stringify({ id: message?.id, role: "assistant", parts: [{ type: "text", text: "This response was too large to save. Please start a new chat." }] }),
});
export function publicSession(session: ShoppingSession) {
  const turn = session.activeMessageId ? session.turns[session.activeMessageId] : undefined;
  const assistants = new Set(session.messages.filter(message => message.role === "assistant").map(message => message.id));
  const interruptedAssistantIds = Object.values(session.turns)
    .filter(turn => turn.state === "failed" && assistants.has(turn.assistantId)).map(turn => turn.assistantId);
  return { id: session.id, revision: session.revision, messages: session.messages, expiresAt: session.expiresAt, lastTurnState: session.lastTurnState,
    interruptedAssistantIds, returnReferences: publicReturnReferences(session).returnReferences,
    activeTurn: turn ? { messageId: turn.messageId, assistantId: turn.assistantId, runId: turn.runId, state: turn.state } : undefined };
}

// Discovery reads saved ownership-bound references without consulting Workflow.
export function publicReturnReferences(session: ShoppingSession) {
  const references = new Map<string, ReturnReference>();
  for (const turn of Object.values(session.turns)) {
    for (const { actionId, orderId } of turn.returnReferences ?? []) references.set(actionId, { actionId, orderId });
  }
  return { id: session.id, returnReferences: [...references.values()] };
}
