import type { ModelCallStreamPart } from "@ai-sdk/workflow";
import { convertToModelMessages } from "ai";
import { getWritable, getWorkflowMetadata } from "workflow";
import { createAdminAgent, type AdminUIMessage } from "../admin-agent";
import { finalizeAdminTurn } from "../admin-completion";
import { ADMIN_MAX_STEPS } from "../admin-contract";
import { checkpointAdminConversationMemory, markAdminStepLimit, type AdminRunContext, type AdminTurnContext } from "../admin-session";
import { readAdminIdentity } from "../admin-auth";

async function preloadMemoryStep(context: AdminRunContext) {
  "use step";
  await readAdminIdentity(context.authId, context.ownerHash);
  const saved = await checkpointAdminConversationMemory(context);
  if (saved) return saved;
  const { loadAdminMemory } = await import("../admin-sandbox");
  const loaded = await loadAdminMemory(context);
  return checkpointAdminConversationMemory(context, loaded);
}

export async function adminChatFlow(messages: AdminUIMessage[], context: AdminTurnContext) {
  "use workflow";

  const turn = { ...context, runId: getWorkflowMetadata().workflowRunId };
  let failed: boolean;
  let stepLimit: boolean;
  try {
    const memory = await preloadMemoryStep(turn);
    const agent = createAdminAgent({ id: context.authId, ownerHash: context.ownerHash }, turn, memory);
    const result = await agent.stream({
      messages: await convertToModelMessages(messages, { ignoreIncompleteToolCalls: true }),
      writable: getWritable<ModelCallStreamPart>(),
    });
    failed = "error" in result || result.finishReason !== "stop";
    stepLimit = !("error" in result) && result.finishReason === "tool-calls" && result.steps.length >= ADMIN_MAX_STEPS;
  } catch {
    await finalizeAdminTurn(turn, true);
    throw new Error("Admin response failed.");
  }

  // A finalization retry must never re-enter the agent or save a second failure.
  if (stepLimit) await markAdminStepLimit(turn);
  const state = await finalizeAdminTurn(turn, failed, "producer-finished");
  if (failed) throw new Error("Admin response failed.");
  if (state === "failed") throw new Error("Admin response could not be saved.");
  return { state };
}
