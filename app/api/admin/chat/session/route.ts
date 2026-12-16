import { after } from "next/server";
import { wakeAdminRun } from "@/lib/admin-wake";
import { z } from "zod";
import { adminError, authorizeAdminRequest, ownedAdminSession, revalidateAdminIdentity, readAdminBody } from "@/lib/admin-request";
import { reconcileAdminSession } from "@/lib/admin-runs";
import { AdminSessionError, createAdminConversation, publicAdminSession } from "@/lib/admin-session";

export const maxDuration = 300;

const headers = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
  try {
    const owner = await authorizeAdminRequest(request);
    if (!z.strictObject({}).safeParse(await readAdminBody(request)).success) throw new AdminSessionError(400);
    await revalidateAdminIdentity(owner);
    const session = await createAdminConversation(owner);
    await revalidateAdminIdentity(owner);
    return Response.json(publicAdminSession(session), { headers });
  } catch (error) { return adminError(error); }
}

export async function GET(request: Request) {
  try {
    const owner = await authorizeAdminRequest(request);
    const session = await ownedAdminSession(owner, new URL(request.url).searchParams.get("id"));
    const reconciled = await reconcileAdminSession(session);
    await revalidateAdminIdentity(owner);
    if (reconciled.activeMessageId) {
      const wake = wakeAdminRun(reconciled, reconciled.turns[reconciled.activeMessageId]).catch(() => {});
      after(() => wake);
    }
    return Response.json(publicAdminSession(reconciled), { headers });
  } catch (error) { return adminError(error); }
}
