import { normalizeUIMessageStreamParts } from "@ai-sdk/workflow";
import { isToolUIPart, safeValidateUIMessages, readUIMessageStream, UIMessageStreamError, type UIMessageChunk } from "ai";
import { getRun } from "workflow/api";
import type { AdminUIMessage } from "./admin-agent";
import {
  adminSnapshot, AdminStreamOverflowError, AdminStreamMissingTailError, AdminStreamReadTimeoutError,
  createAdminReplayStream, readAdminStreamBoundary, RESPONSE_ERROR,
} from "./admin-http";
import { adminHistoryTools } from "./admin-history";
import { adminToolNames } from "./admin-contract";
import {
  finishAdminTurn, matchingSavedMemoryRevision, readAdminSession, repairAdminAssistantParts, type AdminRunContext, type AdminSession,
} from "./admin-session";
import { bashInputSchema, bashOutputSchema, saveMemoryInputSchema, saveMemoryOutputSchema } from "./admin-sandbox-contract";
import {
  adminRejectedMemoryInput, digestAdminToolValue, hasOriginalMemoryInput, projectAdminToolTurn, redactedMemoryOutput,
  type AdminToolTurnBudget,
} from "./admin-tool-budget";
import { operationIdFor } from "./admin-workspace-store";

type AssistantPart = AdminUIMessage["parts"][number];
type StreamBoundary = "producer-finished" | "workflow-terminal";

function isReservedOperation(call: AdminToolTurnBudget["calls"][number]) {
  return Boolean(call.reserved) && (call.name === "bash" || call.name === "saveMemory");
}

function needsOperationReceipt(call: AdminToolTurnBudget["calls"][number]) {
  if (!isReservedOperation(call)) return false;
  const output = call.result?.output;
  if (!output || typeof output !== "object" || !("status" in output)) return true;
  return output.status !== "failed" && output.status !== (call.name === "bash" ? "completed" : "saved");
}

async function readOperationParts(context: AdminRunContext): Promise<AssistantPart[]> {
  // Recovery only reads receipts. Keep sandbox runtime isolated from the
  // session adapter and out of ordinary lookup-only reconciliation.
  const { listAdminOperationReceipts } = await import("./admin-sandbox");
  const receipts = await listAdminOperationReceipts(context, context.assistantId);
  return receipts.flatMap(receipt => {
    if (receipt.toolName !== "bash" && receipt.toolName !== "saveMemory") return [];
    const schemas = receipt.toolName === "bash"
      ? { input: bashInputSchema, output: bashOutputSchema }
      : { input: saveMemoryInputSchema, output: saveMemoryOutputSchema };
    const input = schemas.input.safeParse(receipt.input);
    const output = schemas.output.safeParse(receipt.output);
    if (!input.success || !output.success || output.data.assistantId !== context.assistantId ||
        output.data.toolCallId !== receipt.toolCallId ||
        output.data.operationId !== operationIdFor(context, receipt.toolCallId)) return [];
    return [{
      type: `tool-${receipt.toolName}`, state: "output-available", toolCallId: receipt.toolCallId,
      input: input.data, output: output.data,
    } as AssistantPart];
  });
}

function unresolvedOperation(part: AssistantPart) {
  return (part.type === "tool-bash" || part.type === "tool-saveMemory") &&
    (part.state === "input-available" || (part.state === "output-available" &&
      (part.output.status === "uncertain" || part.type === "tool-saveMemory" && part.output.status === "failed" &&
        digestAdminToolValue(part.input) === digestAdminToolValue(adminRejectedMemoryInput))));
}

export async function reconcileAdminOperationParts(session: AdminSession) {
  const repairs = await Promise.all(session.messages.map(async message => {
    if (message.role !== "assistant") return;
    const pending = message.parts.filter(unresolvedOperation);
    if (!pending.length) return;
    const turn = Object.values(session.turns).find(turn => turn.assistantId === message.id);
    if (!turn?.runId || (turn.state !== "completed" && turn.state !== "failed")) return;
    const context = {
      id: session.id, authId: session.authId, ownerHash: session.ownerHash,
      messageId: turn.messageId, assistantId: turn.assistantId, runId: turn.runId,
    };
    // A temporarily unavailable ledger should leave the canonical placeholder
    // available to the client and eligible for the next reconciliation.
    const receipts = await readOperationParts(context).catch(() => []);
    const replacements = pending.flatMap(previous => {
      if (!isToolUIPart(previous)) return [];
      const redacted = previous.type === "tool-saveMemory" &&
        digestAdminToolValue(previous.input) === digestAdminToolValue(adminRejectedMemoryInput);
      const receipt = receipts.find(next => isToolUIPart(next) && next.type === previous.type &&
        next.toolCallId === previous.toolCallId && next.state === "output-available" &&
        (redacted ? matchingSavedMemoryRevision(context, next.toolCallId, next.output) > 0
          : digestAdminToolValue(next.input) === digestAdminToolValue(previous.input)));
      const next = receipt && redacted && isToolUIPart(receipt) && receipt.state === "output-available"
        ? { ...receipt, input: adminRejectedMemoryInput, output: redactedMemoryOutput(receipt.output) } as AssistantPart
        : receipt;
      if (!next || (previous.state === "output-available" && unresolvedOperation(next))) return [];
      return [{ previous, next }];
    });
    if (replacements.length) return { context, replacements };
  }));
  const updates = repairs.filter(repair => repair !== undefined);
  return updates.length ? repairAdminAssistantParts(session, updates) : session;
}

export async function finalizeAdminTurn(context: AdminRunContext, failed: boolean, boundary?: StreamBoundary): Promise<"completed" | "failed"> {
  "use step";
  const run = getRun(context.runId);
  let state: "completed" | "failed" = failed ? "failed" : "completed";
  let message: AdminUIMessage | undefined;
  const session = await readAdminSession(context);
  const turn = session.turns[context.messageId];
  if (turn?.assistantId === context.assistantId && turn.runId === context.runId &&
      (turn.state === "completed" || turn.state === "failed")) return turn.state;
  const toolBudget = session.activeMessageId === context.messageId && turn?.assistantId === context.assistantId &&
    turn.runId === context.runId ? session.toolBudget : undefined;
  const hasOperation = toolBudget?.calls.some(isReservedOperation);
  const ledgerParts = hasOperation ? await readOperationParts(context).catch(() => undefined) : undefined;
  let timedOut = false;
  let missingTail = false;
  try {
    // Read only persisted parts. Waiting for this workflow's returnValue here
    // would deadlock, and a terminal failure can leave the writable open.
    const readable = run.getReadable({ startIndex: 0 });
    let count: number;
    try { count = (await readAdminStreamBoundary(() => readable.getTailIndex())) + 1; }
    catch (error) {
      void readable.cancel().catch(() => {});
      throw error;
    }
    const replay = createAdminReplayStream({
      readable: adminSnapshot(readable, count), returnValue: Promise.resolve(),
    }, context.assistantId, 0, true);
    // Repair duplicate ends and dropped starts after counting wire chunks,
    // just as WorkflowChatTransport does on a reconnect.
    const chunks = normalizeUIMessageStreamParts(replay);
    const stream = new ReadableStream<UIMessageChunk>({
      async pull(controller) {
        let next = await chunks.next();
        while (failed && !next.done && next.value.type === "error") next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      async cancel() { await chunks.return(undefined); },
    });
    for await (const snapshot of readUIMessageStream<AdminUIMessage>({ stream, terminateOnError: true })) {
      message = structuredClone(snapshot);
    }
  } catch (error) {
    // Retry storage/transient read failures without discarding completed tools.
    // A bound operation remains recoverable even if the provider lost its
    // stream tail. Preserve the receipt and mark the reply incomplete.
    if (error instanceof AdminStreamReadTimeoutError && hasOperation && ledgerParts) {
      // Older callers may have no explicit producer boundary. A workflow
      // status read can confirm termination without waiting on its return value.
      const status = boundary ? undefined : await readAdminStreamBoundary(() => run.status).catch(() => undefined);
      timedOut = Boolean(boundary) || status === "completed" || status === "failed" || status === "cancelled";
    }
    missingTail = Boolean(hasOperation) && error instanceof AdminStreamMissingTailError;
    if (!(timedOut || error instanceof AdminStreamOverflowError || UIMessageStreamError.isInstance(error) ||
        missingTail)) {
      throw new Error("Response history could not be saved.");
    }
    state = "failed";
    const parts: AdminUIMessage["parts"] = [];
    const tools = adminHistoryTools({ id: context.authId, ownerHash: context.ownerHash });
    for (const part of message?.parts ?? []) {
      if (!isToolUIPart(part) || part.state !== "output-available" || part.preliminary || part.providerExecuted ||
          !adminToolNames.some(name => part.type === `tool-${name}`)) continue;
      const validated = await safeValidateUIMessages<AdminUIMessage>({
        messages: [{ id: context.assistantId, role: "assistant", parts: [part] }], tools,
      });
      if (validated.success) parts.push(...validated.data[0].parts.filter(candidate =>
        candidate.type === part.type && isToolUIPart(candidate) &&
        candidate.state === "output-available" && !candidate.preliminary));
    }
    if (!toolBudget?.analysis) parts.push({ type: "text", text: RESPONSE_ERROR });
    message = { id: context.assistantId, role: "assistant", parts };
  }
  if (failed && boundary === "producer-finished" && !toolBudget?.analysis && turn?.incompleteReason !== "step-limit" &&
      !message?.parts.some(part => part.type === "text" && part.text === RESPONSE_ERROR)) {
    message ??= { id: context.assistantId, role: "assistant", parts: [] };
    message.parts.push({ type: "text", text: RESPONSE_ERROR });
  }
  if (state === "failed" && message) {
    // A part can end before the turn fails. Keep it out of future model input.
    for (const part of message.parts) {
      if (part.type === "text" || part.type === "reasoning") part.state = "streaming";
    }
  }
  const saved = await finishAdminTurn(context, message?.parts.length ? message : undefined, state,
    (budget, effectiveState) => {
      // Check the budget inside the completion CAS so a newly reserved slot
      // cannot be finalized using an unsuccessful or skipped ledger read.
      if (missingTail && !ledgerParts && budget.calls.some(needsOperationReceipt)) {
        throw new Error("Response history could not be saved.");
      }
      return projectAdminToolTurn(context.assistantId, timedOut ? {
        ...budget,
        // A timeout leaves the reserved slot repairable. Use the owned ledger
        // as the result authority for this path, including a successful empty read.
        calls: budget.calls.map(call => {
          if (!isReservedOperation(call)) return call;
          const output = call.name === "saveMemory" && !hasOriginalMemoryInput(call)
            ? saveMemoryOutputSchema.safeParse(call.result?.output) : undefined;
          const confirmed = output?.success && (output.data.status === "saved" || output.data.status === "failed") &&
            output.data.assistantId === context.assistantId && output.data.toolCallId === call.id &&
            output.data.operationId === operationIdFor(context, call.id);
          return confirmed ? call : { ...call, result: undefined };
        }),
      } : budget, message, effectiveState, ledgerParts, context);
    });
  const result = saved.turns[context.messageId].state;
  if (result !== "completed" && result !== "failed") throw new Error("Response history could not be saved.");
  return result;
}
