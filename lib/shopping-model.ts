import { gateway, type LanguageModel } from "ai";
import { streamStoreModel, type ModelStreamOptions } from "./model-stream";

type GatewayModel = Extract<LanguageModel, { specificationVersion: "v4" }>;
export class ShoppingModel implements GatewayModel {
  readonly specificationVersion = "v4";
  readonly provider = "gateway";
  readonly modelId = "openai/gpt-5.4-mini";
  readonly supportedUrls = { "*/*": [/.*/] };
  static [Symbol.for("workflow-serialize")]() { return {}; }
  static [Symbol.for("workflow-deserialize")]() { return new ShoppingModel(); }
  doStream(options: ModelStreamOptions) { return streamStoreModel(this.modelId, options); }
  doGenerate(options: Parameters<GatewayModel["doGenerate"]>[0]) { return gateway(this.modelId).doGenerate(options); }
}
