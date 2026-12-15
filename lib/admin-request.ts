import { RunExpiredError, WorkflowRunNotFoundError } from "workflow/errors";
import { z } from "zod";
import { AdminAuthError, readAdminIdentity, requireAdminSession } from "./admin-auth";
import { AdminSessionError, readAdminSession, type AdminOwner } from "./admin-session";
import { isAllowedShoppingOrigin } from "./shopping-http";

export const adminSubmissionSchema = z.strictObject({
  id: z.string(), expectedRevision: z.int().nonnegative(),
  message: z.strictObject({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), role: z.literal("user"),
    parts: z.array(z.strictObject({ type: z.literal("text"), text: z.string().trim().min(1).max(4000) })).length(1),
  }),
});

export async function authorizeAdminRequest(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if ((site && site !== "same-origin" && site !== "none") ||
      !isAllowedShoppingOrigin(request.headers.get("origin"), request.url, process.env.NODE_ENV === "development")) {
    throw new AdminSessionError(403);
  }
  return requireAdminSession(request);
}

// A successful but slow reply can contain an old identity snapshot. Retry once
// before treating verification as unavailable; never mint freshness on arrival.
export async function revalidateAdminIdentity(owner: AdminOwner) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const startedAt = Date.now();
    const identity = await readAdminIdentity(owner.id, owner.ownerHash);
    if (Date.now() - startedAt < 5000) return identity;
  }
  throw new AdminAuthError(503);
}

export function ownedAdminSession(owner: AdminOwner, id: string | null) {
  if (!id || !z.uuid().safeParse(id).success) throw new AdminSessionError(404);
  return readAdminSession({ id, authId: owner.id, ownerHash: owner.ownerHash });
}

export async function readAdminBody(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new AdminSessionError(415);
  const reader = request.body?.getReader();
  if (!reader) throw new AdminSessionError(400);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 131072) {
        void reader.cancel().catch(() => {});
        throw new AdminSessionError(413);
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof AdminSessionError) throw error;
    throw new AdminSessionError(400);
  }
}

export function adminError(error: unknown) {
  const failure = error instanceof AdminSessionError ? error
    : error instanceof AdminAuthError ? new AdminSessionError(error.status)
    : WorkflowRunNotFoundError.is(error) || RunExpiredError.is(error) ? new AdminSessionError(404)
    : new AdminSessionError(503);
  return new Response(failure.message, { status: failure.status, headers: { "Cache-Control": "no-store" } });
}
