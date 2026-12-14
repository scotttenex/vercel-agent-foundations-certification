import { createUIMessageStreamResponse } from "ai";
import { after } from "next/server";
import { createShoppingReplayStream } from "@/lib/shopping-http";
import { reserveTurn, ShoppingSessionError } from "@/lib/shopping-session";
import { ensureShoppingRun, reconcileShoppingSession } from "@/lib/shopping-runs";
import { ownedShoppingSession, readShoppingBody, shoppingSubmissionSchema, shoppingError } from "@/lib/shopping-request";

export const maxDuration = 300;
export async function POST(request: Request) {
  try {
    const parsed = shoppingSubmissionSchema.safeParse(await readShoppingBody(request));
    if (!parsed.success) throw new ShoppingSessionError(400, "Send a valid shopping message.");
    const { id, expectedRevision, message } = parsed.data;
    let session = await ownedShoppingSession(id);
    session = await reconcileShoppingSession(session);
    const admission = (async () => {
      const reserved = await reserveTurn(session, expectedRevision, message);
      const turn = reserved.turns[message.id];
      return { session: reserved, turn, run: await ensureShoppingRun(reserved, turn) };
    })();
    // Keep admission alive if the stream's connection is cancelled. Recovery
    // also reconciles a reservation after a process crash or ambiguous start.
    after(() => admission.then(() => {}, () => {}));
    const accepted = await admission;
    const { turn, run } = accepted;
    return createUIMessageStreamResponse({
      stream: createShoppingReplayStream(run, turn.assistantId),
      headers: { "x-workflow-run-id": run.runId, "x-shopping-revision": String(accepted.session.revision), "Cache-Control": "no-store" },
    });
  } catch (error) { return shoppingError(error); }
}
