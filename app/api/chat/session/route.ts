import { cookies } from "next/headers";
import { z } from "zod";
import { createSession, publicSession, SESSION_COOKIE, SESSION_SECONDS, ShoppingSessionError } from "@/lib/shopping-session";
import { ownedShoppingSession, readShoppingBody, checkShoppingOrigin, shoppingError } from "@/lib/shopping-request";
import { reconcileShoppingSession } from "@/lib/shopping-runs";

const schema = z.object({ reset: z.boolean().optional() }).strict();
export async function POST(request: Request) {
  try {
    const parsed = schema.safeParse(await readShoppingBody(request));
    if (!parsed.success) throw new ShoppingSessionError(400, "Send a valid session request.");
    if (!parsed.data.reset && (await cookies()).get(SESSION_COOKIE)?.value) {
      return Response.json(publicSession(await reconcileShoppingSession(await ownedShoppingSession())), { headers: { "Cache-Control": "no-store" } });
    }
    const { session, cookie } = await createSession();
    (await cookies()).set(SESSION_COOKIE, cookie, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: SESSION_SECONDS, path: "/" });
    return Response.json(publicSession(session), { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return shoppingError(error); }
}
export async function GET(request: Request) {
  try {
    checkShoppingOrigin(request);
    const id = new URL(request.url).searchParams.get("id");
    if (!id) throw new ShoppingSessionError(404, "Conversation not found or expired.");
    const session = await reconcileShoppingSession(await ownedShoppingSession(id));
    return Response.json(publicSession(session), { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return shoppingError(error); }
}
