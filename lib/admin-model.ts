import { gateway, type LanguageModel } from "ai";
import { AdminAuthError, readAdminIdentity } from "./admin-auth";
import type { AdminOwner } from "./admin-session";
import { streamStoreModel } from "./model-stream";

type GatewayModel = Extract<LanguageModel, { specificationVersion: "v4" }>;

// Workflow's documented serialization symbols let only the identity cross the
// durable boundary. Construct the Gateway provider inside the model step.
export class AdminModel implements GatewayModel {
  readonly specificationVersion = "v4";
  readonly provider = "gateway";
  readonly modelId = "openai/gpt-5.4-mini";
  readonly supportedUrls = { "*/*": [/.*/] };
  private readonly owner: AdminOwner;

  constructor(owner: AdminOwner) { this.owner = owner; }

  static [Symbol.for("workflow-serialize")](model: AdminModel) { return model.owner; }
  static [Symbol.for("workflow-deserialize")](owner: AdminOwner) { return new AdminModel(owner); }

  private async authorize() {
    "use step";
    // When called inside the SDK model step this executes inline, with a fresh
    // read on every attempt. The directive isolates Node imports from workflows.
    try {
      await readAdminIdentity(this.owner.id, this.owner.ownerHash);
    } catch (error) {
      if (error instanceof AdminAuthError && error.status === 401) throw new Error("Admin access expired.");
      throw new Error("Admin access could not be verified.");
    }
  }

  async doStream(options: Parameters<GatewayModel["doStream"]>[0]) {
    // prepareStep runs once; the SDK can call doStream again on retry. Check
    // here too so a revoked session cannot dispatch a fresh provider request.
    await this.authorize();
    return streamStoreModel(this.modelId, options);
  }

  async doGenerate(options: Parameters<GatewayModel["doGenerate"]>[0]) {
    await this.authorize();
    return gateway(this.modelId).doGenerate(options);
  }
}
