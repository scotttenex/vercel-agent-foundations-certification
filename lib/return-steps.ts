import { randomUUID } from "node:crypto";
import { getStepMetadata, RetryableError } from "workflow";
import { z } from "zod";
import { ApiRequestError, createReturn, getOrder, notifyReturnInProcess, preauthorizeRefund } from "./api";
import { returnFailureMessages, returnTaskSchema, type ReturnFailure, type ReturnTask } from "./return-contract";
import { isTransientCatalogStatus } from "./shopping-contract";
import { readReturnAction, updateReturn, type Effect, type ReturnAction, type ReturnRun } from "./shopping-returns";

const orderSchema = z.object({
  id: z.string(),
  status: z.string(),
  items: z.array(z.object({ productId: z.string().min(1).refine(value => value === value.trim()), quantity: z.number().int().positive() })).min(1),
});
const authorizationSchema = returnTaskSchema.shape.refund.unwrap().extend({
  id: z.string().trim().min(1), orderId: z.string(), status: z.literal("authorized"),
}).strip();
const filingSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  orderId: z.string(),
  items: orderSchema.shape.items,
  reason: z.string().trim(),
  status: z.enum(["pending", "processing", "completed"]),
  decision: z.enum(["approved", "rejected", "needs_info"]).nullish(),
});

// No business rejection codes have a verified contract yet. Keep this
// operation-specific allowlist empty instead of inferring decisions from HTTP.
const businessRejections: Record<Effect, Readonly<Record<string, ReturnFailure>>> = {
  notifying: {}, authorizing: {}, filing: {},
};

function quantities(items: NonNullable<ReturnAction["items"]>) {
  const totals = new Map<string, number>();
  for (const { productId, quantity } of items) {
    const total = (totals.get(productId) ?? 0) + quantity;
    if (!Number.isSafeInteger(total)) throw new Error("Invalid return quantity.");
    totals.set(productId, total);
  }
  return totals;
}

function sameItems(requested: NonNullable<ReturnAction["items"]>, confirmed: NonNullable<ReturnAction["items"]>) {
  const expected = quantities(requested);
  const actual = quantities(confirmed);
  return expected.size === actual.size && [...expected].every(([id, count]) => actual.get(id) === count);
}

function terminal(task: ReturnTask) {
  return task.status === "filed" || task.status === "failed" || task.status === "outcome_unknown";
}

function failed(action: ReturnAction, failure: ReturnFailure) {
  action.task.status = "failed";
  action.task.failure = failure;
  action.task.message = returnFailureMessages[failure];
}

function uncertain(action: ReturnAction) {
  // Keep the intent so a still-running dispatcher can confirm its own result.
  action.task.status = "outcome_unknown";
  action.task.message = "We couldn't confirm the last return step. Contact support before trying again to avoid a duplicate.";
}

export async function lookupOrderStep(run: ReturnRun): Promise<ReturnTask> {
  "use step";
  const current = await updateReturn(run, action => {
    if (action.items || terminal(action.task)) return;
    action.task.status = "looking_up";
    action.task.message = "Checking the order and its return eligibility.";
  });
  if (current.items || terminal(current.task)) return current.task;
  let items: ReturnAction["items"];
  let failure: ReturnFailure = "lookup";
  try {
    const order = orderSchema.parse(await getOrder(current.task.orderId));
    if (order.id === current.task.orderId) {
      if (order.status === "fulfilled") items = order.items;
      else failure = "ineligible";
    }
  } catch (error) {
    if (error instanceof ApiRequestError && isTransientCatalogStatus(error.status)) {
      const { attempt, maxAttempts } = getStepMetadata();
      if (attempt < maxAttempts) throw new RetryableError("Order lookup unavailable.", { retryAfter: `${attempt}s` });
    }
    if (error instanceof ApiRequestError && error.status === 404) failure = "not_found";
  }
  const result = await updateReturn(run, action => {
    if (action.items || terminal(action.task)) return;
    if (items) action.items = items;
    else failed(action, failure);
  });
  return result.task;
}

const progress = {
  notifying: "Simulating a return notification. No email is sent.",
  authorizing: "Requesting refund pre-authorization.",
  filing: "Filing the return with the store.",
};

type Confirm = (action: ReturnAction) => void;

// Internal Workflow results, never part of a tool receipt or status response.
export type PendingEffect = { kind: "pending"; effect: Effect; token: string };
export type EffectResult = ReturnTask | PendingEffect | { kind: "retry_filing"; nextAttempt: number };

function effectResult(action: ReturnAction): EffectResult {
  if (terminal(action.task)) return action.task;
  if (action.intent) return { kind: "pending", ...action.intent };
  const attempts = action.filingAttempts ?? 0;
  if (attempts > 0 && attempts < 3 && action.retryableFilingAttempt === attempts) {
    return { kind: "retry_filing", nextAttempt: attempts + 1 };
  }
  return action.task;
}

export async function readReturnSettlementStep(run: ReturnRun): Promise<EffectResult> {
  "use step";
  return effectResult(await readReturnAction(run));
}

export async function expireReturnIntentStep(run: ReturnRun, pending: PendingEffect): Promise<EffectResult> {
  "use step";
  const result = await updateReturn(run, action => {
    if (!terminal(action.task) && action.intent?.token === pending.token && action.intent.effect === pending.effect) {
      uncertain(action);
    }
  });
  return effectResult(result);
}

async function runEffect(run: ReturnRun, effect: Effect, dispatch: (action: ReturnAction) => Promise<Confirm>, expectedAttempt = 1): Promise<EffectResult> {
  // A new token per execution, even on redelivery of the same Workflow step.
  // No service call happens inside the Redis compare-and-set loop.
  const token = randomUUID();
  const claimed = await updateReturn(run, action => {
    const { task } = action;
    if (terminal(task) || (effect === "notifying" && task.notification) ||
        (effect === "authorizing" && action.authorizationId)) return;
    if (action.intent) return;
    if (!action.items || (effect !== "notifying" && !task.notification) ||
        (effect === "filing" && !action.authorizationId)) throw new Error("Incomplete return prerequisites.");
    if (effect === "filing") {
      const attempts = action.filingAttempts ?? 0;
      // Only an explicitly rejected predecessor grants another dispatch.
      // A stale delivery cannot consume a newer attempt's permission.
      if (expectedAttempt !== attempts + 1 || expectedAttempt > 3 ||
          (attempts > 0 && action.retryableFilingAttempt !== attempts)) return;
      action.filingAttempts = expectedAttempt;
      delete action.retryableFilingAttempt;
    }
    action.intent = { effect, token };
    task.status = effect;
    task.message = progress[effect];
  });
  if (claimed.intent?.token !== token) return effectResult(claimed);

  let confirm: Confirm;
  try {
    confirm = await dispatch(claimed);
  } catch (error) {
    if (effect === "filing" && error instanceof ApiRequestError &&
        error.status === 503 && error.code === "RETURN_TEMPORARILY_UNAVAILABLE") {
      confirm = action => {
        if ((action.filingAttempts ?? 0) >= 3) return failed(action, "filing_exhausted");
        action.retryableFilingAttempt = action.filingAttempts;
        action.task.status = "filing";
        action.task.message = "The store temporarily rejected the filing. Retrying shortly.";
      };
    } else if (error instanceof ApiRequestError) {
      const failure = error.status >= 400 && error.status < 500 && typeof error.code === "string" &&
        Object.hasOwn(businessRejections[effect], error.code) ? businessRejections[effect][error.code] : undefined;
      confirm = failure ? action => failed(action, failure) : action => {
        uncertain(action);
        action.task.failure = "service_error";
        action.task.message = returnFailureMessages.service_error;
      };
    } else {
      confirm = uncertain;
    }
  }

  // A lost storage response can be retried with the same validated result.
  // If both writes fail, a later step execution sees either a cached success
  // or an unresolved intent and never blindly repeats the service request.
  const save = () => updateReturn(run, action => {
    if (action.intent?.token !== token) return;
    confirm(action);
    if (action.task.status !== "outcome_unknown") {
      delete action.intent;
      // A late successful dispatcher replaces earlier uncertainty guidance.
      if (action.task.status !== "failed") delete action.task.failure;
    }
  });
  const result = await save().catch(save);
  return effectResult(result);
}

export async function notifyReturnStep(run: ReturnRun): Promise<EffectResult> {
  "use step";
  return runEffect(run, "notifying", async ({ task }) => {
    await notifyReturnInProcess(task.orderId);
    return action => {
      action.task.status = "notifying";
      action.task.notification = "simulated";
      action.task.message = "Return notification simulated. No email was sent.";
    };
  });
}

export async function authorizeRefundStep(run: ReturnRun): Promise<EffectResult> {
  "use step";
  return runEffect(run, "authorizing", async ({ task }) => {
    const auth = authorizationSchema.parse(await preauthorizeRefund(task.orderId));
    if (auth.orderId !== task.orderId) throw new Error("Mismatched authorization.");
    return action => {
      action.authorizationId = auth.id;
      action.task.status = "authorizing";
      action.task.refund = { amount: auth.amount, currency: auth.currency };
      action.task.message = "Refund pre-authorized. No refund has been issued.";
    };
  });
}

export async function fileReturnStep(run: ReturnRun, expectedAttempt = 1): Promise<EffectResult> {
  "use step";
  return runEffect(run, "filing", async ({ task, items }) => {
    const record = filingSchema.parse(await createReturn({ orderId: task.orderId, items: items!, reason: run.reason }));
    if (record.orderId !== task.orderId || record.reason !== run.reason.trim() || !sameItems(items!, record.items)) {
      throw new Error("Mismatched return confirmation.");
    }
    return action => {
      action.task.status = "filed";
      action.task.returnId = record.id;
      action.task.message = "Return filed with the store. This confirms filing only. No refund has been issued.";
    };
  }, expectedAttempt);
}

export async function stopReturnStep(run: ReturnRun): Promise<ReturnTask> {
  "use step";
  const result = await updateReturn(run, action => {
    if (terminal(action.task)) return;
    if (action.intent) uncertain(action);
    else failed(action, "stopped");
  });
  return result.task;
}
