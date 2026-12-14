import { cookies } from "next/headers";
import { z } from "zod";
import { RunExpiredError, WorkflowRunNotFoundError } from "workflow/errors";
import { isAllowedShoppingOrigin } from "./shopping-http";
import { SESSION_COOKIE, sessionIdentity, readSession, ShoppingSessionError } from "./shopping-session";

export const shoppingSubmissionSchema = z.object({
  id: z.string().uuid(), expectedRevision: z.number().int().nonnegative(),
  message: z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), role: z.literal("user"),
    parts: z.array(z.object({ type: z.literal("text"), text: z.string().trim().min(1).max(4000) }).strict()).length(1),
  }).strict(),
}).strict();
export function checkShoppingOrigin(request: Request) {
  if (!isAllowedShoppingOrigin(request.headers.get("origin"), request.url, process.env.NODE_ENV === "development")) throw new ShoppingSessionError(403, "This chat request is not allowed.");
}
export async function readShoppingBody(request: Request) {
  checkShoppingOrigin(request);
  if (!request.headers.get("content-type")?.includes("application/json")) throw new ShoppingSessionError(415, "Send a JSON chat request.");
  try {
    const reader = request.body?.getReader();
    if (!reader) throw new Error();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 128 * 1024) { await reader.cancel(); throw new ShoppingSessionError(413, "This conversation is too long. Please start a new chat."); }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof ShoppingSessionError) throw error;
    throw new ShoppingSessionError(400, "Send a valid chat request.");
  }
}
export async function ownedShoppingSession(id?: string) {
  const identity = sessionIdentity((await cookies()).get(SESSION_COOKIE)?.value, id);
  return readSession(identity.id, identity.ownerHash);
}
export function shoppingError(error: unknown) {
  if (WorkflowRunNotFoundError.is(error) || RunExpiredError.is(error)) {
    error = new ShoppingSessionError(404, "Conversation not found or expired.");
  }
  return new Response(error instanceof ShoppingSessionError ? error.message : "Shopping chat is temporarily unavailable. Reconnect to try again.", {
    status: error instanceof ShoppingSessionError ? error.status : 503, headers: { "Cache-Control": "no-store" },
  });
}
