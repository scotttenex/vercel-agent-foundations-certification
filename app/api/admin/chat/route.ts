import { createUIMessageStreamResponse } from "ai";
import { after } from "next/server";
import { prepareAdminHistory } from "@/lib/admin-history";
import { adminError, adminSubmissionSchema, authorizeAdminRequest, ownedAdminSession, revalidateAdminIdentity, readAdminBody } from "@/lib/admin-request";
import { createAdminRunStream } from "@/lib/admin-run-stream";
import { ensureAdminRun, reconcileAdminSession } from "@/lib/admin-runs";
import { AdminSessionError, reserveAdminTurn } from "@/lib/admin-session";

export const maxDuration = 300;

export async function POST(request: Request) {
  try {
    const owner = await authorizeAdminRequest(request);
    const parsed = adminSubmissionSchema.safeParse(await readAdminBody(request));
    if (!parsed.success) throw new AdminSessionError(400);
    await revalidateAdminIdentity(owner);
    const { id, expectedRevision, message } = parsed.data;
    const session = await reconcileAdminSession(await ownedAdminSession(owner, id));
    await revalidateAdminIdentity(owner);
    const admission = (async () => {
      // Preflight history before reservation. Duplicate IDs are compared
      // atomically before the revision check, including after completion.
      if (!Object.hasOwn(session.turns, message.id)) {
        if (session.activeMessageId || session.revision !== expectedRevision ||
            session.messages.some(saved => saved.id === message.id)) throw new AdminSessionError(409);
        await prepareAdminHistory(owner, [...session.messages, message]);
      }
      const reserved = await reserveAdminTurn(session, expectedRevision, message);
      const turn = reserved.turns[message.id];
      return { reserved, turn, run: await ensureAdminRun(reserved, turn) };
    })();
    // Cancelling this connection must not cancel an accepted turn.
    after(() => admission.then(() => {}, () => {}));
    const { reserved, turn, run } = await admission;
    await revalidateAdminIdentity(owner);
    const { stream, settled } = createAdminRunStream(reserved, turn, run, 0, request.signal);
    after(settled);
    return createUIMessageStreamResponse({
      stream,
      headers: { "x-workflow-run-id": run.runId, "x-admin-revision": String(reserved.revision), "Cache-Control": "no-store" },
    });
  } catch (error) { return adminError(error); }
}
