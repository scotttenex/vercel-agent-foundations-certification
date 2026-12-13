import { createModelCallToUIChunkTransform } from "@ai-sdk/workflow";
import { createUIMessageStreamResponse, safeValidateUIMessages } from "ai";
import { start } from "workflow/api";
import type { ShoppingUIMessage } from "@/lib/agent";
import { shoppingRequestSchema } from "@/lib/shopping-contract";
import { shoppingTools } from "@/lib/tools";
import { chatFlow } from "@/lib/workflows/chat-flow";

export const maxDuration = 300;
const MAX_BODY_BYTES = 128 * 1024;

export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) {
    return new Response("This chat request is not allowed.", { status: 403 });
  }
  if (!request.headers.get("content-type")?.includes("application/json")) {
    return new Response("Send a JSON chat request.", { status: 415 });
  }

  let body: unknown;
  try {
    const reader = request.body?.getReader();
    if (!reader) return new Response("A message is required.", { status: 400 });
    let size = 0;
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return new Response("This conversation is too long. Please start a new chat.", { status: 413 });
      }
      chunks.push(value);
    }
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return new Response("Send a valid chat request.", { status: 400 });
  }

  const parsed = shoppingRequestSchema.safeParse(body);
  if (!parsed.success) return new Response("Send a valid shopping message.", { status: 400 });

  const validated = await safeValidateUIMessages<ShoppingUIMessage>({
    messages: parsed.data.messages,
    tools: shoppingTools,
  });
  if (!validated.success) return new Response("This conversation contains an invalid message.", { status: 400 });

  try {
    const run = await start(chatFlow, [validated.data]);
    console.info("[shopping.chat.started]", { runId: run.runId });
    return createUIMessageStreamResponse({
      stream: run.readable.pipeThrough(createModelCallToUIChunkTransform({
        sendReasoning: false,
        onError: () => "I couldn't finish that response. Please try again.",
      })),
      headers: { "x-workflow-run-id": run.runId, "Cache-Control": "no-store" },
    });
  } catch {
    return new Response("Shopping chat is temporarily unavailable. Please try again later.", { status: 503 });
  }
}
