import { APICallError, gateway, type LanguageModel } from "ai";
import { getStepMetadata } from "workflow";

type GatewayModel = Extract<LanguageModel, { specificationVersion: "v4" }>;
export type ModelStreamOptions = Parameters<GatewayModel["doStream"]>[0];

// Private deterministic faults for release demonstrations. The production
// Vercel environment always bypasses these, even if a variable is misconfigured.
export function modelFaultEnabled(env: NodeJS.ProcessEnv = process.env) {
  return env.VERCEL_ENV === "preview" || (!env.VERCEL_ENV && env.NODE_ENV === "development");
}

export async function streamStoreModel(modelId: string, options: ModelStreamOptions): Promise<Awaited<ReturnType<GatewayModel["doStream"]>>> {
  const mode = process.env.WORKFLOW_TEST_MODEL_FAILURE;
  if (modelFaultEnabled() && ["before-output", "after-text", "always"].includes(mode ?? "")) {
    const { attempt, stepId } = getStepMetadata();
    const afterTool = process.env.WORKFLOW_TEST_MODEL_AFTER_TOOL !== "1" || options.prompt.some(message => message.role === "tool");
    if (afterTool && (attempt === 1 || mode === "always")) {
      console.info("[model.fixture]", { stepId, attempt, mode });
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        if (mode === "after-text") {
          controller.enqueue({ type: "text-start", id: "fixture" });
          controller.enqueue({ type: "text-delta", id: "fixture", delta: "This interrupted draft will be replaced." });
          controller.enqueue({ type: "text-end", id: "fixture" });
        }
        controller.enqueue({ type: "error", error: new APICallError({
          message: "Controlled model overload.", url: "https://fixture.invalid", requestBodyValues: {},
          statusCode: 503, isRetryable: true,
        }) });
        controller.close();
      } }) };
    }
  }
  return gateway(modelId).doStream(options);
}
