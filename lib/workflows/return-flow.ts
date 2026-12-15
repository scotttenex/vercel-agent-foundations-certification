import { getWorkflowMetadata, sleep } from "workflow";
import { authorizeRefundStep, expireReturnIntentStep, fileReturnStep, lookupOrderStep, notifyReturnStep, readReturnSettlementStep, stopReturnStep, type EffectResult } from "../return-steps";
import type { ReturnTask } from "../return-contract";
import type { ReturnRequest, ReturnRun } from "../shopping-returns";

const terminal = ["failed", "outcome_unknown", "filed"];

async function settle(run: ReturnRun, result: EffectResult): Promise<EffectResult> {
  for (let checks = 0; "kind" in result && result.kind === "pending" && checks < 18; checks++) {
    await sleep("5s");
    result = await readReturnSettlementStep(run);
  }
  if ("kind" in result && result.kind === "pending") return expireReturnIntentStep(run, result);
  return result;
}

async function finishEffect(run: ReturnRun, result: EffectResult): Promise<ReturnTask> {
  result = await settle(run, result);
  while ("kind" in result && result.kind === "retry_filing") {
    await sleep("2s");
    result = await settle(run, await fileReturnStep(run, result.nextAttempt));
  }
  // A checkpoint race can replace the observed intent during expiration.
  // Preserve uncertainty instead of dispatching an unconfirmed effect.
  if ("kind" in result) return stopReturnStep(run);
  return result;
}

export async function returnFlow(request: ReturnRequest) {
  "use workflow";

  const run = { ...request, runId: getWorkflowMetadata().workflowRunId };
  try {
    const order = await lookupOrderStep(run);
    if (terminal.includes(order.status)) return order;
    const notified = await finishEffect(run, await notifyReturnStep(run));
    if (terminal.includes(notified.status)) return notified;
    const authorized = await finishEffect(run, await authorizeRefundStep(run));
    if (terminal.includes(authorized.status)) return authorized;
    return await finishEffect(run, await fileReturnStep(run));
  } catch {
    // Workflow reaches this handler only after the failing step exhausts retries.
    return stopReturnStep(run);
  }
}
