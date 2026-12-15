import { publicReturnReferences } from "@/lib/shopping-session";
import { checkShoppingOrigin, ownedShoppingSession, shoppingError } from "@/lib/shopping-request";

export async function GET(request: Request) {
  try {
    checkShoppingOrigin(request);
    const id = new URL(request.url).searchParams.get("id");
    const session = await ownedShoppingSession(id ?? undefined);
    return Response.json(publicReturnReferences(session), { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return shoppingError(error); }
}
