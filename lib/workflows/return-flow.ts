import { getWorkflowMetadata } from "workflow";
import { authorizeRefundStep, fileReturnStep, lookupOrderStep, notifyReturnStep, stopReturnStep } from "../return-steps";
import type { ReturnRequest } from "../shopping-returns";

const terminal = ["failed", "outcome_unknown", "filed"];

export async function returnFlow(request: ReturnRequest) {
  "use workflow";

  const run = { ...request, runId: getWorkflowMetadata().workflowRunId };
  try {
    const order = await lookupOrderStep(run);
    if (terminal.includes(order.status)) return order;
    const notified = await notifyReturnStep(run);
    if (terminal.includes(notified.status)) return notified;
    const authorized = await authorizeRefundStep(run);
    if (terminal.includes(authorized.status)) return authorized;
    return await fileReturnStep(run);
  } catch {
    // Workflow reaches this handler only after the failing step exhausts retries.
    return stopReturnStep(run);
  }
}
