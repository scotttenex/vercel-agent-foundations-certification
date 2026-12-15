import { checkShoppingOrigin, ownedShoppingSession, shoppingError } from "@/lib/shopping-request";
import { readReturnTask } from "@/lib/shopping-returns";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    checkShoppingOrigin(request);
    const session = await ownedShoppingSession();
    const { id } = await params;
    const referenced = Object.values(session.turns ?? {}).some(turn => turn.returnReferences?.some(reference => reference.actionId === id));
    const task = await readReturnTask(session, id, referenced);
    return Response.json(task, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return shoppingError(error); }
}
