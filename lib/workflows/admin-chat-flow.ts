import type { ModelCallStreamPart } from "@ai-sdk/workflow";
import { convertToModelMessages } from "ai";
import { getWritable, getWorkflowMetadata } from "workflow";
import { createAdminAgent, type AdminUIMessage } from "../admin-agent";
import { finalizeAdminTurn } from "../admin-completion";
import type { AdminTurnContext } from "../admin-session";

export async function adminChatFlow(messages: AdminUIMessage[], context: AdminTurnContext) {
  "use workflow";

  const turn = { ...context, runId: getWorkflowMetadata().workflowRunId };
  try {
    const agent = createAdminAgent({ id: context.authId, ownerHash: context.ownerHash });
    const result = await agent.stream({
      messages: await convertToModelMessages(messages, { ignoreIncompleteToolCalls: true }),
      writable: getWritable<ModelCallStreamPart>(),
    });
    if ("error" in result || (result.finishReason !== "stop" && result.finishReason !== "tool-calls")) {
      throw new Error("Admin response failed.");
    }
  } catch {
    await finalizeAdminTurn(turn, true);
    throw new Error("Admin response failed.");
  }

  // A finalization retry must never re-enter the agent or save a second failure.
  const state = await finalizeAdminTurn(turn, false);
  if (state === "failed") throw new Error("Admin response could not be saved.");
  return { state };
}
