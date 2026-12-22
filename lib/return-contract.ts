import { z } from "zod";

export const returnOrderInputSchema = z.object({
  orderId: z.string().refine(value => !/[\x00-\x1f\x7f]/.test(value)).trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/),
  reason: z.string().trim().min(3).max(500),
}).strict();

export const returnFailureMessages = {
  not_found: "Order not found. Check the order ID.",
  ineligible: "This order isn't eligible for a return. Only fulfilled orders can be returned.",
  lookup: "We couldn't verify this order. Check the order ID or contact support.",
  authorization_declined: "The store declined refund pre-authorization. Contact support about this order.",
  rejected: "The store rejected the return. Check the order's eligibility with support.",
  filing_exhausted: "The store could not file this return after repeated attempts. Contact support.",
  stopped: "Return processing stopped. Contact support about this request.",
  service_error: "The store service could not confirm this step. Contact support before submitting another return.",
} as const;
export type ReturnFailure = keyof typeof returnFailureMessages;

export const returnTaskSchema = z.object({
  actionId: z.string().uuid(),
  orderId: returnOrderInputSchema.shape.orderId,
  status: z.enum(["queued", "looking_up", "notifying", "authorizing", "filing", "filed", "failed", "outcome_unknown"]),
  message: z.string().min(1),
  notice: z.literal("original_reason_retained").optional(),
  admission: z.literal("unconfirmed").optional(),
  returnId: z.string().min(1).optional(),
  refund: z.object({
    amount: z.number().int().nonnegative(),
    currency: z.string().regex(/^[a-z]{3}$/i),
  }).strict().optional(),
  notification: z.literal("simulated").optional(),
  failure: z.enum(Object.keys(returnFailureMessages) as [ReturnFailure, ...ReturnFailure[]]).optional(),
}).strict();

export const getReturnStatusInputSchema = returnTaskSchema.pick({ actionId: true });

export type ReturnTask = z.infer<typeof returnTaskSchema>;
