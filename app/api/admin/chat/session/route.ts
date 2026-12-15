import { z } from "zod";
import { adminError, authorizeAdminRequest, ownedAdminSession, readAdminBody } from "@/lib/admin-request";
import { reconcileAdminSession } from "@/lib/admin-runs";
import { AdminSessionError, createAdminConversation, publicAdminSession } from "@/lib/admin-session";

const headers = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
  try {
    const owner = await authorizeAdminRequest(request);
    if (!z.strictObject({}).safeParse(await readAdminBody(request)).success) throw new AdminSessionError(400);
    return Response.json(publicAdminSession(await createAdminConversation(owner)), { headers });
  } catch (error) { return adminError(error); }
}

export async function GET(request: Request) {
  try {
    const owner = await authorizeAdminRequest(request);
    const session = await ownedAdminSession(owner, new URL(request.url).searchParams.get("id"));
    return Response.json(publicAdminSession(await reconcileAdminSession(session)), { headers });
  } catch (error) { return adminError(error); }
}
