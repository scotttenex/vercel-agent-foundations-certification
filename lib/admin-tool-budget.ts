import { getToolName, isToolUIPart } from "ai";
import type { AdminUIMessage } from "./admin-agent";
import { adminToolNames } from "./admin-contract";
import { saveMemoryOutputSchema } from "./admin-sandbox-contract";
import {
  ADMIN_ANALYSIS_MESSAGE_BYTES, ADMIN_OPERATION_RECEIPT_BYTES, matchingSavedMemoryRevision, updateAdminToolBudget, type AdminRunContext,
} from "./admin-session";
import { hash } from "./shopping-session";

const LOOKUP_BYTES = 256 * 1024;
const SCRIPT_BYTES = 8 * 1024;
const MESSAGE_SPACE = 2 * 1024;
const MIN_RESULT_BYTES = 512;
const TOOL_PARTS = 99;
const INCOMPLETE = "This analysis response is incomplete. Review the recorded results and start a fresh turn for omitted work.";

export class AdminToolBudgetError extends Error {
  constructor(message = "This turn reached its analysis limit. Start a fresh turn for the remaining work.") {
    super(message);
    this.name = "AdminToolBudgetError";
  }
}

type ToolCall = {
  id: string;
  name: string;
  inputDigest: string;
  framingBytes: number;
  scriptBytes: number;
  limit?: number;
  input?: unknown;
  reserved?: number;
  maximumBytes?: number;
  result?: { digest: string; bytes: number; output?: unknown };
  omitted?: boolean;
};

export type AdminToolTurnBudget = {
  analysis?: true;
  denied?: true;
  calls: ToolCall[];
};

function json(value: unknown) {
  return JSON.stringify(value) ?? "null";
}

export function digestAdminToolValue(value: unknown) {
  return hash(JSON.stringify(value, (_key, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : entry) ?? "null");
}

export const adminRejectedMemoryInput = {
  key: "rejected-memory", kind: "context", text: "Sensitive content was not saved.",
} as const;
export const adminRejectedMemoryMessage = "Save a business preference or context without credentials or customer details.";

export function redactedMemoryOutput(value: unknown) {
  const parsed = saveMemoryOutputSchema.safeParse(value);
  if (!parsed.success) return;
  // Preserve the confirmed outcome while removing values copied from input.
  const { operationId, assistantId, toolCallId, status, revision, key, message } = parsed.data;
  return {
    operationId, assistantId, toolCallId, status,
    ...(revision !== undefined && { revision }),
    ...(key !== undefined && { key: "[redacted]" }),
    ...(message !== undefined && { message: status === "failed" ? adminRejectedMemoryMessage : "Sensitive memory details omitted." }),
  };
}

function redactMemoryCall(call: ToolCall) {
  call.input = adminRejectedMemoryInput;
  if (!call.result) return;
  const output = redactedMemoryOutput(call.result.output);
  if (!output) { delete call.result; return; }
  call.result.output = output;
  call.result.digest = digestAdminToolValue(output);
  call.result.bytes = Buffer.byteLength(json(output));
}

export function hasOriginalMemoryInput(call: ToolCall) {
  if (call.input === undefined) return false;
  const retainedDigest = digestAdminToolValue(call.input);
  return retainedDigest === call.inputDigest && retainedDigest !== digestAdminToolValue(adminRejectedMemoryInput);
}

function matchesMemoryCall(call: ToolCall, inputDigest: string) {
  return call.name === "saveMemory" && call.inputDigest === inputDigest;
}

function operation(name: string) {
  return name === "bash" || name === "saveMemory";
}

function analysisLimit(name: string, input: unknown) {
  if (name === "bash" || name === "saveMemory") return ADMIN_OPERATION_RECEIPT_BYTES[name];
  if (name === "getAnalysisResult") return 3 * 1024;
  if (input && typeof input === "object" && "analysis" in input && input.analysis === true) return 1536;
}

function boundBytes(call: ToolCall) {
  // An unresolved operation can later acquire a full compact ledger receipt.
  // Keep its slot large enough even if the first response is uncertain.
  return operation(call.name) && call.reserved
    ? call.reserved
    : call.result?.bytes ?? call.reserved ?? MIN_RESULT_BYTES;
}

function fits(budget: AdminToolTurnBudget) {
  return budget.calls.length <= TOOL_PARTS &&
    MESSAGE_SPACE + budget.calls.reduce((total, call) => total + call.framingBytes + boundBytes(call), 0)
    <= ADMIN_ANALYSIS_MESSAGE_BYTES;
}

export async function acceptAdminToolInput(context: AdminRunContext, name: string, toolCallId: string, input: unknown, options?: { retainedInput: unknown }) {
  const limit = analysisLimit(name, input);
  const script = name === "bash" && input && typeof input === "object" && "script" in input ? input.script : undefined;
  const scriptBytes = typeof script === "string" ? Buffer.byteLength(script) : 0;
  const inputDigest = digestAdminToolValue(input);
  // Account for the larger state (output-available), the eventual result
  // property, and the comma in the enclosing parts array.
  const framingBytes = Buffer.byteLength(json({
    type: `tool-${name}`, toolCallId, state: "output-available", input, output: null,
  })) - Buffer.byteLength("null") + 1;
  await updateAdminToolBudget(context, budget => {
    if (limit) budget.analysis = true;
    const previous = budget.calls.find(call => call.id === toolCallId);
    if (previous) {
      if (name !== previous.name || inputDigest !== previous.inputDigest) budget.denied = true;
      else if (name === "saveMemory" && (options?.retainedInput !== undefined || !hasOriginalMemoryInput(previous))) {
        redactMemoryCall(previous);
      }
      return;
    }
    if (!toolCallId || toolCallId.length > 256 || budget.calls.length > TOOL_PARTS ||
        framingBytes > LOOKUP_BYTES ||
        scriptBytes + budget.calls.reduce((total, call) => total + call.scriptBytes, 0) > SCRIPT_BYTES) {
      budget.denied = true;
      return;
    }
    const call: ToolCall = {
      id: toolCallId, name, inputDigest, framingBytes, scriptBytes, limit,
      ...(operation(name) && { input: options?.retainedInput ?? input }),
    };
    budget.calls.push(call);
    if (budget.analysis && !fits(budget)) {
      budget.calls.pop();
      budget.denied = true;
    }
  });
}

export async function reserveAdminToolOutput(context: AdminRunContext, toolCallId: string, maximumBytes: number,
  memory?: { input: unknown; sensitive: boolean }) {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < MIN_RESULT_BYTES || maximumBytes > LOOKUP_BYTES) {
    throw new AdminToolBudgetError();
  }
  const inputDigest = memory && digestAdminToolValue(memory.input);
  const saved = await updateAdminToolBudget(context, budget => {
    const call = budget.calls.find(call => call.id === toolCallId);
    if (!call || (inputDigest !== undefined && !matchesMemoryCall(call, inputDigest))) return;
    if (memory?.sensitive || call.name === "saveMemory" && !hasOriginalMemoryInput(call)) redactMemoryCall(call);
    if (budget.denied) return;
    // Read-only lookups can be sized after fetching. Reserve full coverage for
    // bounded tools and use the precharged notice slot for ordinary reads.
    const reserved = Math.min(call.limit ?? MIN_RESULT_BYTES, maximumBytes);
    if (call.reserved) {
      if (call.maximumBytes !== maximumBytes) budget.denied = true;
      return;
    }
    call.reserved = reserved;
    call.maximumBytes = maximumBytes;
    if (budget.analysis && !fits(budget)) {
      delete call.reserved;
      delete call.maximumBytes;
      budget.denied = true;
    }
  });
  const budget = saved.toolBudget!;
  const call = budget.calls.find(call => call.id === toolCallId);
  if (budget.denied || !call?.reserved || (inputDigest !== undefined && !matchesMemoryCall(call, inputDigest))) {
    throw new AdminToolBudgetError();
  }
  // Redelivery must honor a prior redaction even after the credential rotates.
  return !memory || hasOriginalMemoryInput(call);
}

export async function recordAdminToolOutput(context: AdminRunContext, toolCallId: string, output: unknown) {
  const saved = await updateAdminToolBudget(context, budget => {
    const call = budget.calls.find(call => call.id === toolCallId);
    if (!call?.reserved || call.omitted) return;
    const redacted = call.name === "saveMemory" && !hasOriginalMemoryInput(call);
    if (redacted) redactMemoryCall(call);
    const retained = redacted ? redactedMemoryOutput(output) : output;
    if (retained === undefined) return;
    // A rejection on redelivery says nothing about the first worker's save.
    if (call.result && !(redacted && matchingSavedMemoryRevision(context, toolCallId, retained) &&
        !matchingSavedMemoryRevision(context, toolCallId, call.result.output))) return;
    const bytes = Buffer.byteLength(json(retained));
    if (bytes > Math.min(call.limit ?? LOOKUP_BYTES, call.maximumBytes!)) {
      call.omitted = true;
      if (budget.analysis) budget.denied = true;
      return;
    }
    call.result = { digest: digestAdminToolValue(retained), bytes, ...(operation(call.name) && { output: retained }) };
    if (budget.analysis && !fits(budget)) {
      delete call.result;
      call.omitted = true;
      budget.denied = true;
    }
  });
  const call = saved.toolBudget!.calls.find(call => call.id === toolCallId);
  const result = call?.result;
  const redacted = call?.name === "saveMemory" && !hasOriginalMemoryInput(call);
  const retained = redacted ? redactedMemoryOutput(output) : output;
  const confirmed = redacted && matchingSavedMemoryRevision(context, toolCallId, result?.output);
  const incoming = redacted && matchingSavedMemoryRevision(context, toolCallId, retained);
  if (!call || !result || retained === undefined || result.digest !== digestAdminToolValue(retained) &&
      !(confirmed && (!incoming || incoming === confirmed))) {
    throw new AdminToolBudgetError("This result could not fit in the analysis response. Request it in a separate lookup.");
  }
  return operation(call.name) ? result.output : output;
}

type AssistantPart = AdminUIMessage["parts"][number];

function toolPart(call: ToolCall, input: unknown, result?: { output?: unknown }): AssistantPart {
  // Values for this tool variant were accepted by the SDK's typed registry.
  return {
    type: `tool-${call.name}`, toolCallId: call.id, input,
    ...(result ? { state: "output-available", output: result.output } : { state: "input-available" }),
  } as AssistantPart;
}

export function projectAdminToolTurn(
  assistantId: string, budget: AdminToolTurnBudget, raw: AdminUIMessage | undefined, state: "completed" | "failed",
  ledgerParts: readonly AssistantPart[] = [],
  context?: AdminRunContext,
): { message?: AdminUIMessage; state: "completed" | "failed" } {
  let incomplete = budget.denied === true || state === "failed";
  const rawTools = new Map<string, AssistantPart>();
  for (const part of raw?.parts ?? []) {
    if (isToolUIPart(part) && part.state === "output-available" && !part.preliminary && !rawTools.has(part.toolCallId)) {
      rawTools.set(part.toolCallId, part);
    }
  }
  const trusted = new Map<string, { part: AssistantPart; operation: boolean }>();
  const acceptedIds = new Set(budget.calls.map(call => call.id));
  let pendingBytes = 0;
  for (const call of budget.calls) {
    if (operation(call.name) && call.reserved) {
      const reserved = call.reserved;
      const redacted = call.name === "saveMemory" && !hasOriginalMemoryInput(call);
      const receipt = ledgerParts.find(part => isToolUIPart(part) && part.state === "output-available" &&
          part.type === `tool-${call.name}` && part.toolCallId === call.id &&
          digestAdminToolValue(part.input) === call.inputDigest && Buffer.byteLength(json(part.output)) <= reserved &&
          (!redacted || context && matchingSavedMemoryRevision(context, call.id, part.output)));
      const retained = redacted && call.result ? redactedMemoryOutput(call.result.output) : undefined;
      const part = receipt && redacted && isToolUIPart(receipt) && receipt.state === "output-available"
        ? toolPart(call, adminRejectedMemoryInput, { output: redactedMemoryOutput(receipt.output) })
        : receipt ?? toolPart(call, redacted ? adminRejectedMemoryInput : call.input,
          redacted ? retained && { output: retained } : call.result);
      trusted.set(call.id, { part, operation: true });
      if (!(isToolUIPart(part) && part.state === "output-available") ||
          (part.output && typeof part.output === "object" && "status" in part.output && part.output.status === "uncertain")) {
        incomplete = true;
        pendingBytes += call.framingBytes - 1 + reserved - Buffer.byteLength(json(part));
      }
      continue;
    }
    const seen = rawTools.get(call.id);
    if (seen && isToolUIPart(seen) && seen.state === "output-available" && seen.type === `tool-${call.name}` &&
        digestAdminToolValue(seen.input) === call.inputDigest && call.result?.digest === digestAdminToolValue(seen.output)) {
      trusted.set(call.id, { part: toolPart(call, seen.input, { output: seen.output }), operation: false });
    } else incomplete = true;
  }

  // Replay redacts a rejected input to null. Only ignore that error when
  // the registered call never entered the budget.
  const seen = new Set<string>();
  let parts: AssistantPart[] = [];
  for (const part of raw?.parts ?? []) {
    if (part.type === "text") {
      // Account for the longer interrupted state before choosing what fits.
      parts.push({ type: "text", text: part.text, state: "streaming" });
    } else if (part.type === "step-start") {
      parts.push({ type: "step-start" });
    } else if (isToolUIPart(part)) {
      const canonical = trusted.get(part.toolCallId)?.part;
      if (canonical?.type === part.type && !part.providerExecuted && !seen.has(part.toolCallId)) {
        parts.push(canonical);
        seen.add(part.toolCallId);
      } else if (part.state !== "output-error" || part.input !== null || part.providerExecuted ||
          typeof part.toolCallId !== "string" || !part.toolCallId || part.toolCallId.length > 256 || typeof part.errorText !== "string" ||
          acceptedIds.has(part.toolCallId) || !adminToolNames.some(name => name === getToolName(part))) {
        incomplete = true;
      }
    } else {
      incomplete = true;
    }
  }
  if (seen.size !== trusted.size) incomplete = true;
  const envelope = { id: assistantId, role: "assistant" as const };
  const size = (parts: AssistantPart[]) => Buffer.byteLength(json({ ...envelope, parts })) + pendingBytes;
  const notice = { type: "text" as const, state: "streaming" as const, text: INCOMPLETE };
  if (parts.length > 100 || size(parts) > ADMIN_ANALYSIS_MESSAGE_BYTES ||
      (incomplete && (parts.length >= 100 || size([...parts, notice]) > ADMIN_ANALYSIS_MESSAGE_BYTES)) ||
      seen.size !== trusted.size) {
    // Keep every reserved operation before spending space on ordinary detail.
    // A large lookup can predate analysis and still be in the stream.
    const retained = new Set([...trusted.entries()].filter(([, item]) => item.operation).map(([id]) => id));
    let remaining = ADMIN_ANALYSIS_MESSAGE_BYTES - size([...trusted.values()]
      .filter(item => item.operation).map(item => item.part).concat(notice)) - 1;
    for (const [id, item] of trusted) {
      const bytes = Buffer.byteLength(json(item.part)) + 1;
      if (!item.operation && retained.size < TOOL_PARTS && bytes <= remaining) {
        retained.add(id);
        remaining -= bytes;
      }
    }
    parts = [...trusted.entries()].filter(([id]) => retained.has(id)).map(([, item]) => item.part);
    incomplete = true;
  }
  if (incomplete) parts.push(notice);
  const finalState = incomplete ? "failed" : state;
  if (finalState === "completed") parts = parts.map(part => part.type === "text" ? { ...part, state: "done" } : part);
  return { state: finalState, message: parts.length ? { ...envelope, parts } : undefined };
}
