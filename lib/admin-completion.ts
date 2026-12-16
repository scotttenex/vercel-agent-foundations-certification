import { normalizeUIMessageStreamParts } from "@ai-sdk/workflow";
import { isToolUIPart, safeValidateUIMessages, readUIMessageStream, UIMessageStreamError, type UIMessageChunk } from "ai";
import { getRun } from "workflow/api";
import { WorkflowWorldError } from "workflow/errors";
import type { AdminUIMessage } from "./admin-agent";
import { adminSnapshot, AdminStreamOverflowError, AdminStreamMissingTailError, createAdminReplayStream, RESPONSE_ERROR } from "./admin-http";
import { createAdminTools } from "./admin-tools";
import { adminToolNames } from "./admin-contract";
import {
  finishAdminTurn, readAdminSession, repairAdminAssistantParts, type AdminRunContext, type AdminSession,
} from "./admin-session";
import { bashInputSchema, bashOutputSchema, saveMemoryInputSchema, saveMemoryOutputSchema } from "./admin-sandbox-contract";
import { digestAdminToolValue, projectAdminToolTurn } from "./admin-tool-budget";
import { operationIdFor } from "./admin-workspace-store";

type AssistantPart = AdminUIMessage["parts"][number];

async function readOperationParts(context: AdminRunContext): Promise<AssistantPart[]> {
  // Recovery only reads receipts. Keep sandbox runtime isolated from the
  // session adapter and out of ordinary lookup-only reconciliation.
  const { listAdminOperationReceipts } = await import("./admin-sandbox");
  const receipts = await listAdminOperationReceipts(context, context.assistantId);
  return receipts.flatMap(receipt => {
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
    (part.state === "input-available" || (part.state === "output-available" && part.output.status === "uncertain"));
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
      const next = receipts.find(next => isToolUIPart(next) && next.type === previous.type &&
        next.toolCallId === previous.toolCallId && next.state === "output-available" &&
        digestAdminToolValue(next.input) === digestAdminToolValue(previous.input));
      if (!next || (previous.state === "output-available" && unresolvedOperation(next))) return [];
      return [{ previous, next }];
    });
    if (replacements.length) return { context, replacements };
  }));
  const updates = repairs.filter(repair => repair !== undefined);
  return updates.length ? repairAdminAssistantParts(session, updates) : session;
}

export async function finalizeAdminTurn(context: AdminRunContext, failed: boolean): Promise<"completed" | "failed"> {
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
  const hasOperation = toolBudget?.calls.some(call => call.reserved && (call.name === "bash" || call.name === "saveMemory"));
  const ledgerParts = hasOperation ? await readOperationParts(context).catch(() => []) : [];
  try {
    // Read only persisted parts. Waiting for this workflow's returnValue here
    // would deadlock, and a terminal failure can leave the writable open.
    const readable = run.getReadable({ startIndex: 0 });
    let count: number;
    try { count = (await readable.getTailIndex()) + 1; }
    catch (error) {
      if ((failed || hasOperation) && WorkflowWorldError.is(error) && error.status === 404) {
        count = 0;
        state = "failed";
      }
      else throw error;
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
    if (!failed && message?.parts.some(part => (part.type === "text" || part.type === "reasoning") && part.state === "streaming")) {
      if (!toolBudget?.analysis) throw new Error("Incomplete response history.");
      state = "failed";
    }
  } catch (error) {
    // Retry storage/transient read failures without discarding completed tools.
    // A bound operation remains recoverable even if the provider lost its
    // stream tail. Preserve the receipt and mark the reply incomplete.
    if (!(error instanceof AdminStreamOverflowError || UIMessageStreamError.isInstance(error) ||
        (hasOperation && (error instanceof AdminStreamMissingTailError || WorkflowWorldError.is(error) && error.status === 404)))) {
      throw new Error("Response history could not be saved.");
    }
    state = "failed";
    const parts: AdminUIMessage["parts"] = [];
    const tools = createAdminTools({ id: context.authId, ownerHash: context.ownerHash });
    for (const part of message?.parts ?? []) {
      if (!isToolUIPart(part) || part.state !== "output-available" || part.preliminary ||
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
  if (state === "failed" && message) {
    // A part can end before the turn fails. Keep it out of future model input.
    for (const part of message.parts) {
      if (part.type === "text" || part.type === "reasoning") part.state = "streaming";
    }
  }
  const saved = await finishAdminTurn(context, message?.parts.length ? message : undefined, state,
    budget => projectAdminToolTurn(context.assistantId, budget, message, state, ledgerParts));
  const result = saved.turns[context.messageId].state;
  if (result !== "completed" && result !== "failed") throw new Error("Response history could not be saved.");
  return result;
}
