import { createUIMessageStreamResponse } from "ai";
import { after } from "next/server";
import { createShoppingRunStream } from "@/lib/shopping-run-stream";
import { reserveTurn, ShoppingSessionError } from "@/lib/shopping-session";
import { ensureShoppingRun, reconcileShoppingSession } from "@/lib/shopping-runs";
import { prepareShoppingHistory } from "@/lib/shopping-history";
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
      // Duplicate IDs are checked atomically by reserveTurn before revision checks.
      if (!Object.hasOwn(session.turns, message.id)) {
        if (session.activeMessageId || session.revision !== expectedRevision || session.messages.some(saved => saved.id === message.id)) {
          throw new ShoppingSessionError(409, "The conversation changed. Reconnect before sending another message.");
        }
        await prepareShoppingHistory(id, [...session.messages, message]);
      }
      const reserved = await reserveTurn(session, expectedRevision, message);
      const turn = reserved.turns[message.id];
      return { session: reserved, turn, run: await ensureShoppingRun(reserved, turn) };
    })();
    // Keep admission alive if the stream's connection is cancelled. Recovery
    // also reconciles a reservation after a process crash or ambiguous start.
    after(() => admission.then(() => {}, () => {}));
    const accepted = await admission;
    const { turn, run } = accepted;
    const { stream, settled } = createShoppingRunStream(accepted.session, turn, run, 0, request.signal);
    after(settled);
    return createUIMessageStreamResponse({
      stream,
      headers: { "x-workflow-run-id": run.runId, "x-shopping-revision": String(accepted.session.revision), "Cache-Control": "no-store" },
    });
  } catch (error) { return shoppingError(error); }
}
