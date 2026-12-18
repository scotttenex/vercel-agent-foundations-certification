import { randomBytes, randomUUID } from "node:crypto";
import { getContext, getVercelOidcToken } from "@vercel/oidc";
import { APIError, Command, Sandbox, Snapshot, type SerializedCommand, type Session } from "@vercel/sandbox";
import { readAdminIdentity } from "./admin-auth";
import { getAdminAnalysisHelperSource, parseAdminAnalysisReport } from "./admin-analysis";
import {
  ADMIN_ANALYSIS_LIMITS, adminAnalysisArtifactSchema, adminAnalysisManifestSchema,
  type AdminAnalysisReport,
} from "./admin-analysis-contract";
import {
  bashInputSchema, bashOutputSchema, getAnalysisResultInputSchema, getAnalysisResultOutputSchema, saveMemoryOutputSchema,
  saveMemoryInputSchema, type BashOutput, type SaveMemoryOutput, type GetAnalysisResultOutput, type AdminOperationStatus, type ReportPreview,
} from "./admin-sandbox-contract";
import {
  inspectMemory, memoryFileLimit, neverWritten, normalizedMemoryInput, planMemorySave, renderMemory, sameMemory,
  type MemoryLoad, type MemoryState,
} from "./admin-memory";
import {
  digest, operationIdFor, readReceiptBook, readWorkspace, setReceipt, workspaceCas, workspaceNamespace, WorkspaceCorruptionError, WorkspaceError,
  type AdminWorkspaceContext, type AdminWorkspaceOwner, type ArtifactRecord, type Claim, type Receipt, type ReceiptInput,
  type NameAcknowledgment, type NameRetry, type Workspace, type WorkspaceNamespace, type WorkspaceOutcome,
} from "./admin-workspace-store";
import { createSandboxTransport } from "./admin-sandbox-transport";

export type { AdminWorkspaceContext } from "./admin-workspace-store";

const operationTimeout = 180_000;
const sessionTimeout = 300_000;
const claimTimeout = 600_000;
const commandTimeout = 30_000;
const commandInnerDeadline = 28;
const protectedPath = "/var/lib/shipshop-admin";
const memoryPath = `${protectedPath}/memory.json`;
const stagePath = `${protectedPath}/inputs`;
const creationTag = "shipshop-creation";
const unavailable = "The shared Sandbox is unavailable. Saved memory and prior results may still exist.";
const uncertain = "The Sandbox outcome could not be confirmed. Check this operation before making a new request.";
const busy = "The shared Sandbox is busy. Try again in a moment.";
const unexpected = "The Sandbox response could not be verified.";
const outputLimit = "Sandbox output was cut off at its collection limit.";
const logsUnavailable = "Sandbox logs could not be collected completely.";
const byteSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const delay = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  signal.throwIfAborted();
  const done = () => { signal.removeEventListener("abort", onAbort); resolve(); };
  const timer = setTimeout(done, ms);
  function onAbort() { clearTimeout(timer); reject(signal.reason); }
  signal.addEventListener("abort", onAbort, { once: true });
});

function configuredCredentials(token: string | undefined) {
  let credentials;
  if (token) {
    try {
      const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
      if (typeof claims.project_id === "string" && typeof claims.owner_id === "string") {
        credentials = { projectId: claims.project_id, teamId: claims.owner_id, token };
      }
    } catch { throw new WorkspaceError("Sandbox project identity is unavailable."); }
  }
  if (!credentials && process.env.VERCEL_TOKEN && process.env.VERCEL_PROJECT_ID) {
    const teamId = process.env.VERCEL_ORG_ID ?? process.env.VERCEL_TEAM_ID;
    if (teamId) credentials = { projectId: process.env.VERCEL_PROJECT_ID, teamId, token: process.env.VERCEL_TOKEN };
  }
  if (!credentials || process.env.VERCEL_PROJECT_ID && process.env.VERCEL_PROJECT_ID !== credentials.projectId) {
    throw new WorkspaceError("Sandbox project identity is unavailable.");
  }
  return credentials;
}

async function configuration() {
  let token: string | undefined;
  try { token = await getVercelOidcToken(); } catch { /* CI credentials may be configured explicitly. */ }
  const credentials = configuredCredentials(token);
  return { ns: workspaceNamespace(credentials.projectId), credentials };
}

function operationReference(op: Receipt) {
  return { operationId: op.operationId, assistantId: op.owner.assistantId, toolCallId: op.toolCallId };
}

function sameOperation(left: Receipt, right: Receipt) {
  return left.operationId === right.operationId && left.inputDigest === right.inputDigest &&
    left.kind === right.kind && left.toolCallId === right.toolCallId &&
    operationIdFor(left.owner, left.toolCallId) === right.operationId;
}

function blankCommand(op: Receipt, status: AdminOperationStatus["status"], message?: string): AdminOperationStatus {
  return { ...operationReference(op), status, exitCode: null, stdout: "", stderr: "", truncated: false, message };
}

function compactReport(report: AdminAnalysisReport, rows: Array<AdminAnalysisReport["rows"][number]>, count: number): ReportPreview {
  return { ...report, rows, shownRowCount: count, availableRowCount: report.rows.length } as ReportPreview;
}

function compactCommand(detail: AdminOperationStatus): BashOutput {
  const { report, command: _command, ...fields } = detail;
  if (fields.status === "queued" || fields.status === "running") throw new Error("A live operation has no terminal receipt.");
  const out: BashOutput = {
    ...fields, status: fields.status, verified: false,
    stdout: fields.stdout.slice(0, 256), stderr: fields.stderr.slice(0, 256),
    truncated: fields.truncated || fields.stdout.length > 256 || fields.stderr.length > 256,
  };
  if (report) {
    out.stdout = "";
    out.stderr = "";
    out.verified = true;
    for (let count = Math.min(3, report.rows.length); count >= 0; count--) {
      out.report = compactReport(report, report.rows.slice(0, count), count);
      if (bashOutputSchema.safeParse(out).success) return out;
    }
    return compactCommand({ ...detail, status: "failed", report: undefined, message: "The report metadata exceeded its output limit." });
  }
  while (byteSize(out) > 3072 && (out.stdout || out.stderr)) {
    out.stdout = out.stdout.slice(0, Math.floor(out.stdout.length / 2));
    out.stderr = out.stderr.slice(0, Math.floor(out.stderr.length / 2));
    out.truncated = true;
  }
  return bashOutputSchema.parse(out);
}

function failure(op: Receipt, status: "failed" | "uncertain", message: string): WorkspaceOutcome {
  switch (op.kind) {
    case "load": return { kind: "load", output: { status: "unavailable", context: "", notice: message } };
    case "stage": return { kind: "stage", output: { error: message } };
    case "bash": {
      const detail = blankCommand(op, status, message);
      return { kind: "bash", detail, output: compactCommand(detail) };
    }
    case "save": return { kind: "save", output: saveMemoryOutputSchema.parse({ ...operationReference(op), status, message }) };
  }
}

function saved(op: Receipt & { kind: "save" }, revision: number): WorkspaceOutcome {
  return { kind: "save", output: saveMemoryOutputSchema.parse({
    ...operationReference(op), status: "saved", revision, key: normalizedMemoryInput(op.input).key,
  }) };
}

const terminalSession = (status: Session["status"]) => status === "stopped" || status === "failed" || status === "aborted";

const workflowSerialize = Symbol.for("workflow-serialize");

function matchesCommand(command: Command, sessionId: string, commandId: string) {
  // SDK 5.2.0 uses the requested session for its wrapper and exposes the provider payload as serialized cmd.
  const sdkCommand = Command as typeof Command & { [workflowSerialize]?: (command: Command) => SerializedCommand };
  const data = sdkCommand[workflowSerialize]?.(command)?.cmd;
  return data?.sessionId === sessionId && data.id === commandId;
}

function validNameRetry(retry: Omit<NameRetry, "prior">, active: Claim) {
  return typeof retry.attemptId === "string" && !!retry.attemptId &&
    typeof retry.batchId === "string" && !!retry.batchId && typeof retry.token === "string" && !!retry.token &&
    Number.isSafeInteger(retry.generation) && retry.generation > 0 && retry.generation <= active.generation &&
    (retry.generation === active.generation ? retry.token === active.token : !!active.receiver) &&
    Number.isInteger(retry.ordinal) && retry.ordinal >= 1 && retry.ordinal <= 3;
}

function hasRateLimit(retry: Omit<NameRetry, "prior">) {
  return retry.status === "rate-limited" && Number.isSafeInteger(retry.retryAt) && retry.retryAt! >= 0;
}

function nameGrant(active: Claim) {
  const intent = active.checkpoint.intent;
  const retry = intent?.retry;
  if (intent && retry && validNameRetry(retry, active) && retry.attemptId === intent.effect &&
      active.effects[intent.effect] === retry.token) return retry;
}

function rateLimitedName(active: Claim) {
  const retry = nameGrant(active);
  return retry && hasRateLimit(retry) ? retry : undefined;
}

function initialNameEffect(active: Claim, effect: string) {
  const { intent, phase } = active.checkpoint;
  return intent?.kind === "create" ? phase === "bootstrap" && effect === "bootstrap-create" :
    (phase === "work" || phase === "verify") && effect.startsWith(`${phase}-resume-`);
}

function priorRateLimit(active: Claim, retry: NameRetry) {
  const prior = retry.prior;
  if (!prior || !validNameRetry(prior, active) || !hasRateLimit(prior) ||
      prior.attemptId === retry.attemptId || prior.generation > retry.generation ||
      prior.generation === retry.generation && prior.token !== retry.token ||
      !prior.attemptId.startsWith("name-") && (prior.ordinal !== 1 || !initialNameEffect(active, prior.attemptId)) ||
      active.effects[prior.attemptId] && active.effects[prior.attemptId] !== prior.token ||
      active.unsentEffects?.[prior.attemptId] ||
      (retry.ordinal === 1 ? prior.ordinal !== 3 || prior.batchId === retry.batchId :
        prior.ordinal !== retry.ordinal - 1 || prior.batchId !== retry.batchId)) return undefined;
  return prior;
}

function sameSession(left: NameAcknowledgment["session"], right: NameAcknowledgment["session"]) {
  return left.id === right.id && left.parent === right.parent;
}

function sameAcknowledgment(left: NameAcknowledgment | undefined, right: NameAcknowledgment) {
  return !!left && left.attemptId === right.attemptId && left.token === right.token &&
    left.generation === right.generation && sameSession(left.session, right.session);
}

function classifyName(active: Claim) {
  const { intent, session, nameAcknowledgment: acknowledgment, phase } = active.checkpoint;
  const unresolved = () => { throw new WorkspaceError("Sandbox name-based dispatch remains unresolved."); };
  if (!intent) {
    if (session || acknowledgment) return unresolved();
    return "unsent";
  }
  const grant = nameGrant(active);
  if (typeof intent.effect !== "string" ||
      (intent.kind === "create" ? phase !== "bootstrap" : intent.kind !== "resume" || phase === "bootstrap" || !intent.parent)) {
    return unresolved();
  }
  const initial = initialNameEffect(active, intent.effect);
  const replacement = intent.effect.startsWith("name-");
  const sent = active.effects[intent.effect];
  const unsent = active.unsentEffects?.[intent.effect];
  if (intent.retry !== undefined && !grant || !initial && !replacement ||
      !grant && sent && sent !== active.token && !active.receiver ||
      initial && grant && (grant.ordinal !== 1 || grant.prior) ||
      replacement && grant?.prior && !priorRateLimit(active, grant) ||
      unsent && unsent !== sent) return unresolved();
  if (acknowledgment) {
    if (!grant || grant.status !== undefined || grant.retryAt !== undefined || unsent ||
        replacement && !priorRateLimit(active, grant) ||
        acknowledgment.attemptId !== grant.attemptId || acknowledgment.token !== grant.token ||
        acknowledgment.generation !== grant.generation || !acknowledgment.session?.id ||
        acknowledgment.session.parent !== (intent.kind === "resume" ? intent.parent : undefined) ||
        intent.kind === "resume" && (acknowledgment.session.id === intent.previousSessionId ||
          intent.baseline?.includes(acknowledgment.session.id)) ||
        session && !sameSession(session, acknowledgment.session)) return unresolved();
    return "acknowledged";
  }
  if (grant?.status !== undefined || grant?.retryAt !== undefined) {
    if (unsent || !rateLimitedName(active)) return unresolved();
    // Restoring a compact prior may drop its own prior. Its 429 still belongs to this grant.
    return "rate-limited";
  }
  if (replacement) {
    if (grant && unsent && priorRateLimit(active, grant)) return "replacement-unsent";
    return unresolved();
  }
  // Pre-retry records can only prove a single request if no replacement grant survives.
  if (!grant && sent && Object.keys(active.effects).some(effect => effect.startsWith("name-"))) return unresolved();
  return !sent || unsent ? "unsent" : "single";
}

function reconcileUnsentName(active: Claim): Claim {
  if (classifyName(active) !== "replacement-unsent") return active;
  const intent = active.checkpoint.intent!;
  const prior = intent.retry!.prior!;
  // Proof that the latest attempt was unsent says nothing about an older 429.
  // Restore that bounded observation before inspecting provider lineage.
  const restored = {
    ...active, effects: { ...active.effects, [prior.attemptId]: prior.token },
    unsentEffects: { ...active.unsentEffects },
    checkpoint: { ...active.checkpoint, intent: { ...intent, effect: prior.attemptId, retry: prior } },
  };
  delete restored.effects[intent.effect];
  delete restored.unsentEffects[intent.effect];
  return restored;
}

class Attempt {
  readonly token = randomUUID();
  readonly signal = AbortSignal.timeout(operationTimeout);
  readonly deadline = Date.now() + operationTimeout;
  readonly transport = createSandboxTransport();
  readonly ns: WorkspaceNamespace;
  readonly credentials: Awaited<ReturnType<typeof configuration>>["credentials"];

  readonly request: Receipt;

  constructor(request: Receipt, config: Awaited<ReturnType<typeof configuration>>) {
    this.request = request;
    this.ns = config.ns;
    this.credentials = config.credentials;
  }

  async authorize(signal = this.signal) {
    await readAdminIdentity(this.request.owner.authId, this.request.owner.ownerHash, signal);
  }

  private sdk(signal = this.signal) {
    return { ...this.credentials, fetch: this.transport.fetch, signal };
  }

  private async claim(signal = this.signal) {
    const { workspace } = await readWorkspace(this.ns, signal);
    if (workspace?.active?.token !== this.token) throw new WorkspaceError("Sandbox ownership changed during this attempt.");
    return { workspace, active: workspace.active };
  }

  private async update(apply: (workspace: Workspace, active: Claim) => void, signal = this.signal) {
    for (let retry = 0; retry < 6; retry++) {
      const { raw, workspace } = await readWorkspace(this.ns, signal);
      const active = workspace?.active;
      if (!workspace || !active || active.token !== this.token) throw new WorkspaceError("Sandbox ownership changed during this attempt.");
      apply(workspace, active);
      if (await workspaceCas(this.ns, raw, workspace, signal)) return;
    }
    throw new WorkspaceError("Sandbox coordination could not settle.");
  }

  private async effect<T>(label: string, apply: () => Promise<T>, cleanup = false,
    onRateLimited?: (seconds?: number) => Promise<void>, prepareGrant?: (active: Claim) => void): Promise<T> {
    if (!cleanup) await this.authorize();
    let granted = false;
    let granting = false;
    try {
      await this.update((_workspace, active) => {
        if (active.effects[label]) throw new WorkspaceError("Sandbox effect was already dispatched.");
        prepareGrant?.(active);
        granting = true;
        active.effects[label] = this.token;
      });
      granted = true;
    } catch {
      // A successful write followed by a lost reply is distinguishable only by
      // reading the exact fresh attempt token back from durable storage.
      if (!granting) throw new WorkspaceError("Sandbox effect was already dispatched.");
      const { active } = await this.claim();
      granted = active.effects[label] === this.token;
    }
    if (!granted) throw new WorkspaceError("Sandbox effect dispatch is uncertain.");
    return this.transport.effect(apply, async () => {
      const { active } = await this.claim();
      if (active.effects[label] !== this.token) throw new WorkspaceError("Sandbox effect ownership changed.");
      if (!cleanup) await this.authorize();
      if (onRateLimited && Date.now() + 5000 >= this.deadline) {
        throw new WorkspaceError("Sandbox name dispatch deferred until a fresh recovery budget is available.");
      }
    }, async () => {
      await this.update((_workspace, active) => {
        if (active.effects[label] !== this.token) throw new WorkspaceError("Sandbox effect ownership changed.");
        (active.unsentEffects ??= {})[label] = this.token;
      }, AbortSignal.timeout(8000));
    }, onRateLimited);
  }

  private validateBox(box: Sandbox, workspace: Workspace) {
    if (box.name !== this.ns.name || !box.persistent || box.tags?.[creationTag] !== workspace.creationMarker ||
        box.networkPolicy !== "deny-all" || box.timeout !== sessionTimeout ||
        box.snapshotExpiration !== 0 || box.keepLastSnapshots?.count !== 2 || box.keepLastSnapshots.expiration !== 0) {
      throw new WorkspaceError("Sandbox identity or configuration differed from the committed workspace.");
    }
    return box;
  }

  private async inspectBox(workspace: Workspace) {
    return this.validateBox(await Sandbox.get({ ...this.sdk(), name: this.ns.name, resume: false }), workspace);
  }

  private async sessions(box: Sandbox, predecessor?: string) {
    const found = new Map<string, { id: string; sourceSnapshotId?: string; status: Session["status"] }>();
    const pages = await box.listSessions({ limit: 50, sortOrder: "desc", signal: this.signal });
    for await (const session of pages) {
      if (predecessor && session.id === predecessor) return [...found.values()];
      if (found.size === 1000 || found.has(session.id)) throw new WorkspaceError("Sandbox session history exceeds its reconciliation limit.");
      found.set(session.id, session);
    }
    if (predecessor) throw new WorkspaceError("Sandbox resume predecessor could not be found.");
    return [...found.values()];
  }

  private async successor(box: Sandbox, sessionId: string, parent?: string) {
    const session = box.currentSession();
    if (session.sessionId !== sessionId || session.sourceSnapshotId !== parent || !terminalSession(session.status) ||
        !box.currentSnapshotId) throw new WorkspaceError("The exact stopped Sandbox session and snapshot could not be confirmed.");
    const snapshot = await Snapshot.get({ ...this.sdk(), snapshotId: box.currentSnapshotId });
    if (snapshot.sourceSessionId !== sessionId || snapshot.status !== "created" || snapshot.snapshotId !== box.currentSnapshotId) {
      throw new WorkspaceError("The current Sandbox checkpoint could not be verified.");
    }
    return snapshot.snapshotId;
  }

  private exactSession(box: Sandbox, parent?: string, expectedId?: string) {
    const session = box.currentSession();
    if (session.sourceSnapshotId !== parent || expectedId && session.sessionId !== expectedId ||
        session.networkPolicy !== "deny-all" || session.timeout !== sessionTimeout) {
      throw new WorkspaceError("The Sandbox session has unexpected lineage.");
    }
    return session;
  }

  private async bind(session: Session) {
    await this.update((_workspace, active) => {
      active.checkpoint.session = { id: session.sessionId, parent: session.sourceSnapshotId };
    });
    return session;
  }

  private async acknowledgeName(attemptId: string, session: Session) {
    const { active } = await this.claim();
    const proof: NameAcknowledgment = {
      attemptId, token: this.token, generation: active.generation,
      session: { id: session.sessionId, parent: session.sourceSnapshotId },
    };
    const verify = (current: Claim) => classifyName(current) === "acknowledged" &&
      sameAcknowledgment(current.checkpoint.nameAcknowledgment, proof);
    try {
      await this.update((_workspace, current) => {
        const grant = nameGrant(current);
        if (grant?.attemptId !== attemptId || grant.token !== this.token || grant.generation !== proof.generation ||
            current.checkpoint.session || current.checkpoint.nameAcknowledgment) throw new WorkspaceError(uncertain);
        current.checkpoint.nameAcknowledgment = proof;
        if (!verify(current)) throw new WorkspaceError(uncertain);
      });
    } catch (error) {
      if (!verify((await this.claim()).active)) throw error;
    }
    await this.update((_workspace, current) => {
      if (!verify(current)) throw new WorkspaceError(uncertain);
      current.checkpoint.session = proof.session;
    });
    return session;
  }

  private async create(workspace: Workspace) {
    const effect = "bootstrap-create";
    await this.update((_workspace, active) => { active.checkpoint.intent = { kind: "create", effect }; });
    return this.nameSession(workspace);
  }

  private async nameSession(workspace: Workspace): Promise<Session> {
    for (;;) {
      const { active } = await this.claim();
      const intent = active.checkpoint.intent;
      if (!intent) throw new WorkspaceError("Sandbox name intent is missing.");
      const state = classifyName(active);
      const limited = state === "rate-limited" ? rateLimitedName(active)! : undefined;
      if (limited) {
        // A late successor takes precedence over the POC retry assumption.
        const recovered = await this.bindRecovered(workspace, active);
        if (recovered) return this.bind(this.exactSession(await this.inspectBox(workspace), recovered.parent, recovered.id));
        const wait = Math.max(0, limited.retryAt! - Date.now());
        if (wait > 20_000 || Date.now() + wait + 5000 >= this.deadline) {
          throw new WorkspaceError("Sandbox rate limited. Its outcome is uncertain; recovery can continue after the cooldown.");
        }
        if (wait) {
          await delay(wait, this.signal);
          // Timers can wake before the absolute deadline. Re-read the claim,
          // cooldown and late provider candidates before granting a dispatch.
          continue;
        }
      } else if (state !== "unsent" || active.effects[intent.effect]) {
        throw new WorkspaceError("Sandbox name dispatch remains uncertain.");
      }
      const attemptId = limited ? `name-${randomUUID()}` : intent.effect;
      const batchId = limited && limited.ordinal < 3 ? limited.batchId : randomUUID();
      const ordinal = limited && limited.ordinal < 3 ? limited.ordinal + 1 : 1;
      const request = new AbortController();
      const sdk = this.sdk(AbortSignal.any([this.signal, request.signal]));
      try {
        const box = this.validateBox(await this.effect(attemptId, () => intent.kind === "create"
          ? Sandbox.create({
            ...sdk, name: this.ns.name, image: "vercel/sandbox/node:24", persistent: true, networkPolicy: "deny-all",
            ports: [], timeout: sessionTimeout, resources: { vcpus: 1 },
            snapshotExpiration: 0, keepLastSnapshots: { count: 2, expiration: 0 },
            tags: { [creationTag]: workspace.creationMarker },
          }) : Sandbox.get({ ...sdk, name: this.ns.name, resume: true }), false, async seconds => {
            try {
              const retryAt = Date.now() + Math.ceil((seconds ?? (ordinal === 1 ? 1 : 2)) * 1000);
              if (!Number.isSafeInteger(retryAt)) throw new WorkspaceError("Sandbox retry deadline could not be recorded.");
              await this.update((_current, current) => {
                const retry = current.checkpoint.intent?.retry;
                if (!retry || retry.attemptId !== attemptId || retry.token !== this.token ||
                    retry.generation !== current.generation || current.effects[attemptId] !== this.token) {
                  throw new WorkspaceError("Sandbox rate-limit evidence ownership changed.");
                }
                retry.status = "rate-limited";
                retry.retryAt = retryAt;
              }, AbortSignal.timeout(8000));
            } finally {
              // Cancel this SDK request's local retry waits, not the workflow.
              // Durable retryAt is the sole authority for the next dispatch.
              request.abort(new WorkspaceError("Sandbox name request rate limited."));
            }
          }, current => {
            // Preserve the previous 429 until the new intent and dispatch grant
            // commit together. A crash between separate writes could lose it.
            const previous = current.checkpoint.intent;
            if (!previous || previous.effect !== intent.effect ||
                limited && (rateLimitedName(current)?.attemptId !== limited.attemptId || Date.now() < limited.retryAt!)) {
              throw new WorkspaceError("Sandbox name retry ownership changed.");
            }
            if (limited) {
              delete current.effects[previous.effect];
              delete current.unsentEffects?.[previous.effect];
            }
            previous.effect = attemptId;
            const prior = limited && { ...limited };
            if (prior) delete prior.prior;
            previous.retry = {
              batchId, attemptId, ordinal, token: this.token, generation: current.generation,
              ...(prior && { prior }),
            };
          }), workspace);
        const session = this.exactSession(box, intent.kind === "resume" ? intent.parent : undefined);
        if (intent.kind === "resume" && session.sessionId === intent.previousSessionId) {
          throw new WorkspaceError("Sandbox resume did not establish a new session.");
        }
        return await this.acknowledgeName(attemptId, session);
      } catch (error) {
        const { active: current } = await this.claim();
        const observed = classifyName(current) === "rate-limited" ? rateLimitedName(current) : undefined;
        if (!observed || observed.attemptId !== attemptId) throw error;
        if (observed.ordinal === 3) throw new WorkspaceError("Sandbox rate limited after three attempts. The outcome is uncertain; recovery retains this operation.");
      }
    }
  }

  private async resume(
    workspace: Workspace, parent: string, phase: "work" | "verify", startedFrom?: string, startedFromSession?: string,
  ) {
    const box = await this.inspectBox(workspace);
    const previous = box.currentSession();
    if (box.currentSnapshotId !== parent || !terminalSession(previous.status) ||
        await this.successor(box, previous.sessionId, previous.sourceSnapshotId) !== parent) {
      throw new WorkspaceError("Sandbox current checkpoint differs from the recorded parent.");
    }
    const effect = `${phase}-resume-${randomUUID()}`;
    await this.update((_workspace, active) => {
      active.checkpoint = { phase, startedFrom, startedFromSession, intent: {
        kind: "resume", parent, previousSessionId: previous.sessionId, effect,
      } };
    });
    return this.nameSession(workspace);
  }

  private async pinnedStop(session: Session) {
    const { workspace, active } = await this.claim();
    const stopEffect = active.checkpoint.stopEffect ?? `stop-${session.sessionId}`;
    if (!active.checkpoint.stopEffect) await this.update((_workspace, current) => { current.checkpoint.stopEffect = stopEffect; });
    try {
      if (session.status === "running" && !active.effects[stopEffect]) {
        await this.effect(stopEffect, () => session.stop({ signal: this.signal }), true);
      }
    } catch { /* A lost response is reconciled from the provider by exact source session. */ }
    for (let poll = 0; poll < 4; poll++) {
      const box = await this.inspectBox(workspace);
      const provider = this.exactSession(box, session.sourceSnapshotId, session.sessionId);
      if (terminalSession(provider.status)) return this.successor(box, session.sessionId, session.sourceSnapshotId);
      if (poll < 3) await delay(500, this.signal);
    }
    throw new WorkspaceError(uncertain);
  }

  private async trusted(session: Session, label: string, script: string, args: string[] = [], cleanup = false) {
    const finished = await this.effect(label, () => session.runCommand({
      cmd: "/bin/bash", args: ["--noprofile", "--norc", "-euc", script, "shipshop", ...args],
      sudo: true, cwd: "/", timeoutMs: 15_000, signal: this.signal,
    }), cleanup);
    if (finished.exitCode !== 0) throw new WorkspaceError("A protected Sandbox filesystem action failed.");
    return finished.stdout({ signal: this.signal });
  }

  private async readMemory(session: Session, label: string) {
    const text = await this.trusted(session, label, `
      file=$1
      if [ ! -e "$file" ] && [ ! -L "$file" ]; then printf 'absent'; exit 0; fi
      if [ ! -f "$file" ] || [ -L "$file" ]; then printf 'invalid'; exit 0; fi
      permissions=$(stat -c '%u:%a' -- "$file")
      size=$(stat -c '%s' -- "$file")
      if [ "$permissions" != 0:600 ] || [ "$size" -gt "$2" ]; then printf 'invalid'; exit 0; fi
      printf 'present:'
      head -c "$2" -- "$file" | base64 -w0
    `, [memoryPath, String(memoryFileLimit)]);
    if (text === "absent") return inspectMemory(null);
    if (text === "invalid") throw new WorkspaceCorruptionError("Saved memory failed its file or permission check.");
    if (!text.startsWith("present:") || !/^[A-Za-z0-9+/]*={0,2}$/.test(text.slice(8))) throw new WorkspaceError(unexpected);
    return inspectMemory(Buffer.from(text.slice(8), "base64"));
  }

  private async readExpected(session: Session, expected: MemoryState, label: string) {
    const memory = await this.readMemory(session, label);
    if (!sameMemory(memory.state, expected)) throw new WorkspaceCorruptionError("Saved memory differs from the committed checkpoint.");
    return memory;
  }

  private async witness(memory: MemoryState, outcome?: WorkspaceOutcome) {
    await this.update((_workspace, active) => {
      active.checkpoint.witness = memory;
      if (outcome) active.outcome = outcome;
    });
  }

  private async commit(snapshotId: string, memory: MemoryState, outcome: WorkspaceOutcome) {
    for (let retry = 0; retry < 6; retry++) {
      const { raw, workspace } = await readWorkspace(this.ns, this.signal);
      const active = workspace?.active;
      if (!workspace || !active || active.token !== this.token || !active.checkpoint.witness ||
          !sameMemory(active.checkpoint.witness, memory)) throw new WorkspaceError("Sandbox checkpoint bookkeeping changed.");
      const op = active.op;
      const { raw: before, book } = await readReceiptBook(this.ns, op.owner, op.owner.assistantId, this.signal);
      const { checkpoint } = active;
      if (!checkpoint.session) throw new WorkspaceError("Sandbox commit lacks a pinned session.");
      setReceipt(book, { ...op, state: "terminal", outcome, providerCommandId: active.commandId, evidence: {
        snapshotId, sessionId: checkpoint.session.id, parentSnapshotId: checkpoint.session.parent,
        writeSnapshotId: checkpoint.startedFrom, writeSessionId: checkpoint.startedFromSession, memory,
      } });
      workspace.initialized = true;
      workspace.committed = { snapshotId, memory };
      delete workspace.active;
      if (await workspaceCas(this.ns, raw, workspace, this.signal, { before, book, owner: op.owner })) return outcome;
    }
    throw new WorkspaceError("Sandbox checkpoint bookkeeping did not settle.");
  }

  private async bootstrap(workspace: Workspace) {
    const session = await this.create(workspace);
    await this.readExpected(session, neverWritten, "bootstrap-memory");
    await this.witness(neverWritten);
    const snapshotId = await this.pinnedStop(session);
    // Establish a checkpoint before performing any business operation.
    await this.update((current, active) => {
      current.initialized = true;
      current.committed = { snapshotId, memory: neverWritten };
      active.checkpoint = { phase: "work" };
    });
  }

  async admit(): Promise<{ type: "own" } | { type: "wait" } | { type: "recover" } |
    { type: "blocked"; message: string; missing: boolean } | { type: "done"; outcome: WorkspaceOutcome }> {
    for (let retry = 0; retry < 6; retry++) {
      const { raw, workspace: existing } = await readWorkspace(this.ns, this.signal);
      const { raw: before, book } = await readReceiptBook(this.ns, this.request.owner, this.request.owner.assistantId, this.signal);
      const prior = book.receipts.find(op => op.toolCallId === this.request.toolCallId);
      if (prior && !sameOperation(prior, this.request)) {
        return { type: "done", outcome: failure(this.request, "failed", "This tool call already has different input or ownership.") };
      }
      if (prior?.state === "terminal" && prior.outcome) return { type: "done", outcome: prior.outcome };
      if (!prior && this.request.kind === "bash" && this.request.input.mode === "script") {
        const previousBytes = book.receipts.reduce((total, op) => total +
          (op.kind === "bash" && op.input.mode === "script" ? Buffer.byteLength(op.input.script) : 0), 0);
        if (previousBytes + Buffer.byteLength(this.request.input.script) > 8192) {
          return { type: "done", outcome: failure(this.request, "failed", "This turn reached its 8 KiB script budget.") };
        }
      }
      const workspace = existing ?? {
        schemaVersion: 1, identity: this.ns.identity, name: this.ns.name, creationMarker: randomBytes(16).toString("hex"),
        initialized: false, generation: 0,
      };
      const active = workspace.active;
      if (active) {
        const matching = active.op.operationId === this.request.operationId;
        if (matching && !sameOperation(active.op, this.request)) {
          return { type: "done", outcome: failure(this.request, "failed", "This tool call already has different input or ownership.") };
        }
        if (active.blocked) return { type: "blocked", message: active.blocked, missing: !prior && !matching };
        if (!prior) {
          setReceipt(book, matching ? { ...active.op, admission: "claimed" } : { ...this.request, admission: "waiting" });
          if (!await workspaceCas(this.ns, raw, workspace, this.signal, { before, book, owner: this.request.owner })) continue;
        }
        return { type: active.yielded || active.usableUntil <= Date.now() ? "recover" : "wait" };
      }
      if (prior && (prior.admission === "claimed" || prior.state !== "queued")) {
        return { type: "done", outcome: failure(this.request, "uncertain", uncertain) };
      }
      const op: Receipt = { ...(prior ?? this.request), admission: "claimed" };
      workspace.active = {
        op, token: this.token, generation: ++workspace.generation, usableUntil: Date.now() + claimTimeout,
        effects: {}, checkpoint: { phase: workspace.initialized ? "work" : "bootstrap" },
      };
      setReceipt(book, op);
      try {
        if (await workspaceCas(this.ns, raw, workspace, this.signal, { before, book, owner: op.owner })) return { type: "own" };
      } catch (error) {
        const { workspace } = await readWorkspace(this.ns, this.signal);
        if (workspace?.active?.token === this.token) return { type: "own" };
        throw error;
      }
    }
    throw new WorkspaceError(busy);
  }

  private async releaseWithoutCheckpoint(outcome: WorkspaceOutcome) {
    for (let retry = 0; retry < 6; retry++) {
      const { raw, workspace } = await readWorkspace(this.ns, this.signal);
      const active = workspace?.active;
      if (!workspace || !active || active.token !== this.token) throw new WorkspaceError(uncertain);
      const op = active.op;
      const { raw: before, book } = await readReceiptBook(this.ns, op.owner, op.owner.assistantId, this.signal);
      setReceipt(book, { ...op, state: "terminal", outcome });
      delete workspace.active;
      if (await workspaceCas(this.ns, raw, workspace, this.signal, { before, book, owner: op.owner })) return;
    }
    throw new WorkspaceError(uncertain);
  }

  private async bindRecovered(workspace: Workspace, active: Claim) {
    const state = classifyName(active);
    const { checkpoint } = active;
    const intent = checkpoint.intent;
    if (!intent) return undefined;
    const matchStored = (session: NameAcknowledgment["session"]) => {
      if (checkpoint.session && !sameSession(checkpoint.session, session)) throw new WorkspaceError(uncertain);
      return session;
    };
    if (state === "acknowledged") {
      const { id, parent } = checkpoint.nameAcknowledgment!.session;
      this.exactSession(await this.inspectBox(workspace), parent, id);
      return checkpoint.nameAcknowledgment!.session;
    }
    if (state === "replacement-unsent") throw new WorkspaceError(uncertain);
    if (state === "unsent") {
      if (checkpoint.phase !== "verify" || intent.kind !== "resume") {
        if (checkpoint.session) throw new WorkspaceError(uncertain);
        return undefined;
      }
      // The write checkpoint already became the provider's current pointer.
      // Losing authority before verification dispatch must not discard it.
      const box = await this.inspectBox(workspace);
      const source = box.currentSession();
      if (source.sessionId !== intent.previousSessionId || box.currentSnapshotId !== intent.parent ||
          !terminalSession(source.status) ||
          await this.successor(box, source.sessionId, source.sourceSnapshotId) !== intent.parent) {
        throw new WorkspaceError("The undispatched verification checkpoint could not be confirmed.");
      }
      return matchStored({ id: source.sessionId, parent: source.sourceSnapshotId });
    }
    let box: Sandbox;
    try { box = await this.inspectBox(workspace); }
    catch (error) {
      if (!checkpoint.session && intent.kind === "create" && state === "rate-limited" &&
          error instanceof APIError && error.response.status === 404) return undefined;
      throw error;
    }
    const parent = intent.kind === "resume" ? intent.parent : undefined;
    let previousSessionId;
    if (intent.kind === "resume") {
      previousSessionId = intent.previousSessionId;
      if (!previousSessionId) {
        const previous = await Snapshot.get({ ...this.sdk(), snapshotId: intent.parent });
        if (previous.status !== "created") throw new WorkspaceError("Sandbox resume parent checkpoint is unavailable.");
        previousSessionId = previous.sourceSessionId;
      }
    }
    const candidates = await this.sessions(box, previousSessionId);
    if (!checkpoint.session && !candidates.length && state === "rate-limited" && intent.kind === "resume" &&
        box.currentSession().sessionId === previousSessionId && box.currentSnapshotId === intent.parent &&
        await this.successor(box, previousSessionId!, box.currentSession().sourceSnapshotId) === intent.parent) return undefined;
    const candidate = candidates[0];
    if (candidates.length !== 1 || !candidate || candidate.sourceSnapshotId !== parent ||
        intent.kind === "resume" && (!previousSessionId || intent.baseline &&
          (!intent.baseline.includes(previousSessionId) || intent.baseline.includes(candidate.id)))) {
      throw new WorkspaceError("Sandbox name-based dispatch remains unresolved.");
    }
    this.exactSession(box, parent, candidate.id);
    return matchStored({ id: candidate.id, parent });
  }

  async recover() {
    await this.authorize();
    const { raw, workspace } = await readWorkspace(this.ns, this.signal);
    const retained = workspace?.active;
    if (!workspace || !retained || retained.blocked || !retained.yielded && retained.usableUntil > Date.now()) return false;
    const previous = reconcileUnsentName(retained);
    if (previous !== retained) {
      workspace.active = previous;
      return workspaceCas(this.ns, raw, workspace, this.signal);
    }
    // Read-only inspection is safe before rotating the token. A consumed name
    // intent must bind to an exact session first, even when its claim expired.
    let sessionRef = await this.bindRecovered(workspace, previous);
    workspace.active = {
      ...previous, token: this.token, generation: ++workspace.generation, yielded: false,
      usableUntil: Date.now() + claimTimeout, receiver: this.request.owner,
      checkpoint: { ...previous.checkpoint, session: sessionRef },
    };
    if (!await workspaceCas(this.ns, raw, workspace, this.signal)) return false;
    if (!sessionRef && rateLimitedName(previous)) {
      const resumed = await this.nameSession(workspace);
      sessionRef = { id: resumed.sessionId, parent: resumed.sourceSnapshotId };
    }
    if (!sessionRef) {
      await this.releaseWithoutCheckpoint(failure(previous.op, "uncertain", uncertain));
      return true;
    }

    const box = await this.inspectBox(workspace);
    const session = this.exactSession(box, sessionRef.parent, sessionRef.id);
    const missingCommandExit = previous.commandOutputFailure &&
      previous.outcome?.kind === "bash" && previous.outcome.detail.exitCode === null;
    if (previous.commandId && previous.checkpoint.phase === "work" && !previous.checkpoint.witness &&
        (session.status === "running" || missingCommandExit)) {
      const exitCode = await this.commandExit(session, previous.commandId, session.status === "running");
      if (exitCode === null) throw new WorkspaceError(uncertain);
      if (previous.commandOutputFailure && previous.outcome?.kind === "bash" && previous.outcome.detail.exitCode === null) {
        const detail: AdminOperationStatus = { ...previous.outcome.detail, status: "failed", exitCode,
          message: previous.commandOutputFailure === "limit" ? outputLimit : logsUnavailable };
        const recovered = { kind: "bash", detail, output: compactCommand(detail) } as const;
        await this.update((_workspace, active) => { active.outcome = recovered; });
        previous.outcome = recovered;
      }
    }
    const snapshotId = terminalSession(session.status)
      ? await this.successor(box, session.sessionId, session.sourceSnapshotId) : await this.pinnedStop(session);
    const { checkpoint, op, expectedSave, outcome } = previous;
    if (checkpoint.witness) {
      const recovered = outcome ?? failure(op, "uncertain", uncertain);
      await this.commit(snapshotId, checkpoint.witness, recovered);
      return true;
    }

    const verify = await this.resume(workspace, snapshotId, "verify",
      checkpoint.phase === "verify" ? checkpoint.startedFrom : snapshotId,
      checkpoint.phase === "verify" ? checkpoint.startedFromSession : session.sessionId);
    const committed = workspace.committed?.memory ?? neverWritten;
    const memory = await this.readMemory(verify, `recover-read-${verify.sessionId}`);
    let recovered = outcome ?? failure(op, "uncertain", uncertain);
    if (op.kind === "save" && expectedSave && sameMemory(expectedSave.state, memory.state)) {
      const receipt = memory.file?.appliedOperations.find(item => item.operationId === op.operationId);
      if (!receipt || receipt.inputDigest !== op.inputDigest || receipt.committedRevision !== memory.state.revision) {
        throw new WorkspaceCorruptionError("Pending save lacks its matching file receipt.");
      }
      recovered = saved(op, receipt.committedRevision);
    } else if (!sameMemory(committed, memory.state)) {
      throw new WorkspaceCorruptionError("The recovered Sandbox file differs from both the committed and intended revisions.");
    } else if (op.kind === "load") {
      recovered = { kind: "load", output: renderMemory(memory.file) };
    }
    await this.witness(memory.state, recovered);
    await this.commit(await this.pinnedStop(verify), memory.state, recovered);
    return true;
  }

  private async save(session: Session, op: Receipt & { kind: "save" }, file: ReturnType<typeof inspectMemory>["file"]) {
    const save = planMemorySave(file, normalizedMemoryInput(op.input), op.operationId, op.inputDigest);
    if (!save.update) return { outcome: saved(op, save.revision) };
    const { content, state, entry } = save.update;
    await this.update((_workspace, active) => { active.expectedSave = { state, entry }; });
    await this.trusted(session, "memory-atomic-write", `
      umask 077
      install -d -m 0700 -o root -g root -- "$1"
      temp=$(mktemp "$1/.memory.XXXXXXXX")
      trap 'rm -f -- "$temp"' EXIT
      printf '%s' "$3" | base64 --decode > "$temp"
      chmod 0600 "$temp"
      mv -fT -- "$temp" "$2"
    `, [protectedPath, memoryPath, content.toString("base64")]);

    // No witness of a saved revision exists until a separate resumed session
    // reads the captured file and finds this operation's receipt.
    const snapshotId = await this.pinnedStop(session);
    const { workspace } = await this.claim();
    const verify = await this.resume(workspace, snapshotId, "verify", snapshotId, session.sessionId);
    const read = await this.readExpected(verify, state, "verify-saved-memory");
    const receipt = read.file?.appliedOperations.find(item => item.operationId === op.operationId);
    if (!receipt || receipt.committedRevision !== save.revision || receipt.inputDigest !== op.inputDigest) {
      throw new WorkspaceCorruptionError("The captured memory file lacks its matching save receipt.");
    }
    const outcome = saved(op, save.revision);
    await this.witness(state, outcome);
    return { committed: await this.commit(await this.pinnedStop(verify), state, outcome) };
  }

  private async stage(session: Session, op: Receipt & { kind: "stage" }, content: Buffer): Promise<WorkspaceOutcome> {
    const { book } = await readReceiptBook(this.ns, op.owner, op.owner.assistantId, this.signal);
    const artifacts = book.receipts.filter(item => item.owner.runId === op.owner.runId && item.kind === "stage" &&
      item.outcome?.kind === "stage" && "artifactId" in item.outcome.output);
    const count = artifacts.length;
    const size = artifacts.reduce((total, item) => total + (item.kind === "stage" ? item.input.bytes : 0), 0);
    if (count >= ADMIN_ANALYSIS_LIMITS.runArtifacts || size + content.byteLength > ADMIN_ANALYSIS_LIMITS.runArtifactBytes) {
      return failure(op, "failed", "This turn exceeded its staged input limit. Narrow the range or products.");
    }
    const filename = `shipshop-inbound-${op.operationId}.json`;
    const inbound = `${session.cwd}/${filename}`;
    const destination = `${stagePath}/${op.input.artifactId}.json`;
    await this.effect("artifact-upload", () => session.writeFiles([{ path: filename, content, mode: 0o600 }], { signal: this.signal }));
    await this.trusted(session, "artifact-install", `
      umask 077
      install -d -m 0700 -o root -g root -- "$1" "$2"
      trap 'rm -f -- "$3"' EXIT
      [ "$(sha256sum -- "$3" | cut -d ' ' -f 1)" = "$5" ]
      install -m 0600 -o root -g root -- "$3" "$4"
      [ "$(sha256sum -- "$4" | cut -d ' ' -f 1)" = "$5" ]
      find "$2" -maxdepth 1 -type f -name 'analysis_*.json' -mmin +1440 -delete
      find "$(dirname -- "$3")" -maxdepth 1 -type f -name 'shipshop-inbound-*.json' -mmin +1440 -delete
    `, [protectedPath, stagePath, inbound, destination, op.input.digest]);
    return { kind: "stage", output: { artifactId: op.input.artifactId } };
  }

  private async recordRunning(commandId: string) {
    for (let retry = 0; retry < 6; retry++) {
      const { raw, workspace } = await readWorkspace(this.ns, this.signal);
      const active = workspace?.active;
      if (!workspace || !active || active.token !== this.token) throw new WorkspaceError(uncertain);
      active.commandId = commandId;
      active.op.state = "running";
      const { raw: before, book } = await readReceiptBook(this.ns, active.op.owner, active.op.owner.assistantId, this.signal);
      setReceipt(book, active.op);
      if (await workspaceCas(this.ns, raw, workspace, this.signal, { before, book, owner: active.op.owner })) return;
    }
    throw new WorkspaceError(uncertain);
  }

  private async collect(command: Command) {
    const output = { stdout: "", stderr: "", truncated: false };
    const controller = new AbortController();
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(commandTimeout + 5000), controller.signal]);
    let stream: ReturnType<Command["logs"]> | undefined;
    let logFailed = false;
    try {
      stream = command.logs({ signal });
      for await (const { stream: name, data } of stream) {
        const remaining = 16 * 1024 - Buffer.byteLength(output[name]);
        const bytes = Buffer.from(data);
        if (bytes.byteLength <= remaining) output[name] += data;
        else {
          output[name] += new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, Math.max(0, remaining - 3)));
          output.truncated = true;
        }
      }
    } catch {
      logFailed = true;
    } finally {
      controller.abort();
      stream?.close();
    }
    output.truncated ||= this.transport.limited;
    const collectionFailure: Claim["commandOutputFailure"] = output.truncated ? "limit" : logFailed ? "logs" : undefined;
    return { output, collectionFailure };
  }

  private async commandExit(session: Session, commandId: string, cancelLive: boolean) {
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(5000)]);
    try {
      const pinned = await session.getCommand(commandId, { signal });
      if (!matchesCommand(pinned, session.sessionId, commandId)) return null;
      if (pinned.exitCode !== null) return pinned.exitCode;
      if (cancelLive) {
        await this.effect("command-kill", () => pinned.kill("SIGKILL", {
          abortSignal: AbortSignal.any([this.signal, AbortSignal.timeout(5000)]),
        }), true).catch(() => {});
      }
      const ended = await pinned.wait({ signal: AbortSignal.any([this.signal, AbortSignal.timeout(5000)]) });
      return matchesCommand(ended, session.sessionId, commandId) ? ended.exitCode : null;
    } catch { return null; }
  }

  private async execute(session: Session, op: Receipt & { kind: "bash" }): Promise<WorkspaceOutcome> {
    const { book } = await readReceiptBook(this.ns, op.owner, op.owner.assistantId, this.signal);
    const artifacts = selectStagedArtifacts(book.receipts, op.owner.runId, op.input.artifactIds);
    const run = `/dev/shm/shipshop-${op.operationId}`;
    const uid = String(100_000 + randomBytes(4).readUInt32BE() % 1_000_000_000);
    const manifest = op.input.mode === "report" ? adminAnalysisManifestSchema.parse({
      schemaVersion: 1,
      request: op.input.reportKind === "return-rate" ? { kind: "return-rate" } :
        { kind: "low-stock-top-sellers", topN: op.input.topN },
      artifacts: artifacts.map(({ artifactId, sourceKind, digest }) => ({
        artifactId, sourceKind, digest, path: `/inputs/${artifactId}.json`,
      })),
    }) : undefined;
    if (manifest) {
      const kinds = new Set(artifacts.map(artifact => artifact.sourceKind));
      if (!kinds.has("sales") || !kinds.has(manifest.request.kind === "return-rate" ? "returns" : "inventory")) {
        return failure(op, "failed", "Select the sales artifact and the report's matching returns or inventory artifact.");
      }
    }

    await this.trusted(session, "command-prepare", `
      umask 077
      run=$1 uid=$2 stage=$3
      shift 3
      ! getent passwd "$uid" && ! getent group "$uid"
      mkdir -m 0700 -- "$run"
      install -d -m 0755 -- "$run"/root "$run"/root/{usr,dev,inputs}
      install -d -m 0700 -o "$uid" -g "$uid" -- "$run"/root/work
      ln -s usr/bin "$run"/root/bin
      ln -s usr/lib "$run"/root/lib
      ln -s usr/lib64 "$run"/root/lib64
      ln -s work "$run"/root/tmp
      touch "$run"/root/dev/null
      while [ "$#" -gt 0 ]; do
        [ "$(sha256sum -- "$stage/$1.json" | cut -d ' ' -f 1)" = "$2" ]
        install -m 0440 -o root -g "$uid" -- "$stage/$1.json" "$run"/root/inputs/"$1.json"
        shift 2
      done
    `, [run, uid, stagePath, ...artifacts.flatMap(artifact => [artifact.artifactId, artifact.digest])]);
    if (manifest) await this.trusted(session, "command-report-helper", `
      umask 077
      printf '%s' "$3" | base64 --decode > "$1"/root/inputs/helper.mjs
      printf '%s' "$4" | base64 --decode > "$1"/root/inputs/manifest.json
      chgrp -- "$2" "$1"/root/inputs/{helper.mjs,manifest.json}
      chmod 0440 -- "$1"/root/inputs/{helper.mjs,manifest.json}
    `, [run, uid, Buffer.from(getAdminAnalysisHelperSource()).toString("base64"), Buffer.from(JSON.stringify(manifest)).toString("base64")]);

    const started = Date.now();
    const args = op.input.mode === "script"
      ? ["/usr/bin/bash", "--noprofile", "--norc", "-c", op.input.script]
      : ["/usr/bin/bash", "--noprofile", "--norc", "-c", "exec /usr/local/bin/node /inputs/helper.mjs /inputs/manifest.json"];
    const command = await this.effect("command-launch", () => session.runCommand({
      cmd: "/usr/bin/unshare",
      args: ["--mount", "--pid", "--fork", "--kill-child=SIGKILL", "--propagation", "private",
        "/bin/bash", "--noprofile", "--norc", "-euc", jailCommand, "shipshop", run, uid, ...args],
      cwd: "/", sudo: true, detached: true, timeoutMs: commandTimeout, signal: this.signal,
    }));
    await this.recordRunning(command.cmdId);
    const { output, collectionFailure } = await this.collect(command);
    const exitCode = await this.commandExit(session, command.cmdId, !!collectionFailure);
    const collectionMessage = collectionFailure === "limit" ? outputLimit : collectionFailure === "logs" ? logsUnavailable : undefined;

    // The command namespace's init must be terminal before its jail is removed.
    if (exitCode === null) {
      const detail: AdminOperationStatus = { ...blankCommand(op, "uncertain", collectionMessage
        ? `${collectionMessage} The Sandbox exit could not be confirmed.` : uncertain), ...output };
      await this.update((_workspace, active) => {
        active.commandOutputFailure = collectionFailure;
        active.outcome = { kind: "bash", detail, output: compactCommand(detail) };
      });
      throw new WorkspaceError(uncertain);
    }
    const durationMs = Date.now() - started;
    let detail: AdminOperationStatus = { ...blankCommand(op, exitCode === 0 ? "completed" : "failed"),
      command: op.input.mode === "report" ? "/usr/local/bin/node /inputs/helper.mjs /inputs/manifest.json" : "/usr/bin/bash --noprofile --norc -c [script shown above]",
      ...output, exitCode, durationMs,
    };
    if (!collectionFailure && exitCode !== 0 && durationMs >= commandInnerDeadline * 1000) {
      detail.message = "The Sandbox command reached its execution deadline.";
    }
    if (collectionMessage) detail = { ...detail, status: "failed", message: collectionMessage };
    else if (manifest && exitCode === 0) {
      try { detail.report = parseAdminAnalysisReport(output.stdout, manifest); detail.stdout = ""; }
      catch { detail = { ...detail, status: "failed", message: "The report output could not be verified." }; }
    }
    const compact = compactCommand(detail);
    if (detail.report && !compact.verified) detail = { ...detail, status: compact.status, report: undefined, message: compact.message };
    const outcome = { kind: "bash", detail, output: compact } as const;
    if (collectionFailure) await this.update((_workspace, active) => { active.outcome = outcome; });
    await this.trusted(session, "command-cleanup", 'rm -rf -- "$1"; [ ! -e "$1" ]', [run], true);
    return outcome;
  }

  async run(content?: Buffer) {
    let { workspace } = await this.claim();
    if (!workspace.initialized) {
      await this.bootstrap(workspace);
      ({ workspace } = await this.claim());
    }
    if (!workspace.committed) throw new WorkspaceError(unavailable);
    const expected = workspace.committed.memory;
    const session = await this.resume(workspace, workspace.committed.snapshotId, "work");
    const memory = await this.readExpected(session, expected, "work-memory-before");
    const op = this.request;
    let outcome: WorkspaceOutcome;
    try {
      switch (op.kind) {
        case "load": outcome = { kind: "load", output: renderMemory(memory.file) }; break;
        case "stage":
          if (!content) throw new WorkspaceError("The staged input bytes are missing.");
          outcome = await this.stage(session, op, content);
          break;
        case "bash": outcome = await this.execute(session, op); break;
        case "save": {
          const result = await this.save(session, op, memory.file);
          if (result.committed) return result.committed;
          outcome = result.outcome;
          break;
        }
      }
    } catch (error) {
      const { active } = await this.claim();
      // Once a write, preparation or command may have happened, leave
      // reconciliation evidence in the claim and do not resume/reapply here.
      if (active.expectedSave || active.effects["command-prepare"] || active.effects["artifact-upload"] ||
          !(error instanceof WorkspaceError)) throw error;
      outcome = failure(op, "failed", error.message);
    }
    // Keep the observed exit/logs before a transient post-command read. They
    // remain private until recovery verifies memory and commits the snapshot.
    await this.update((_workspace, active) => { active.outcome = outcome; });
    await this.readExpected(session, expected, "work-memory-after");
    await this.witness(expected, outcome);
    return this.commit(await this.pinnedStop(session), expected, outcome);
  }

  async finishWaiting(message: string, missingAtBlockedAdmission = false) {
    const op = this.request;
    const signal = AbortSignal.timeout(8000);
    for (let retry = 0; retry < 6; retry++) {
      const { raw, workspace } = await readWorkspace(this.ns, signal);
      const { raw: before, book } = await readReceiptBook(this.ns, op.owner, op.owner.assistantId, signal);
      const prior = book.receipts.find(receipt => receipt.toolCallId === op.toolCallId);
      if (prior && !sameOperation(prior, op)) break;
      if (prior?.state === "terminal" && prior.outcome) return prior.outcome;
      const active = workspace?.active;
      if (active?.op.operationId === op.operationId) {
        if (sameOperation(active.op, op) && active.outcome?.kind === "bash" && active.outcome.output.status === "uncertain") {
          return active.outcome;
        }
        break;
      }
      const waiting = prior?.state === "queued" && prior.admission === "waiting";
      const blockedBeforeAdmission = !prior && missingAtBlockedAdmission && active?.blocked;
      if (!workspace || !waiting && !blockedBeforeAdmission) break;
      const outcome = failure(op, "failed", message);
      setReceipt(book, { ...(prior ?? op), admission: "waiting", state: "terminal", outcome });
      try {
        if (await workspaceCas(this.ns, raw, workspace, signal, { before, book, owner: op.owner })) return outcome;
      } catch {
        // A lost CAS reply can race a redelivery or already contain the failure.
        // Only a fresh pair of reads can distinguish those outcomes.
      }
    }
    return failure(op, "uncertain", message);
  }

  async yield(blocked?: string) {
    const signal = AbortSignal.timeout(5000);
    try {
      const { workspace, active } = await this.claim(signal);
      if (blocked) await this.update((_workspace, current) => { current.blocked = blocked; }, signal);
      const commandExitUnknown = active.commandId && active.checkpoint.phase === "work" &&
        (active.outcome?.kind !== "bash" || active.outcome.detail.exitCode === null);
      if (active.checkpoint.session && !active.checkpoint.stopEffect && !this.signal.aborted && !commandExitUnknown) {
        // If still pinned and unambiguous, use this attempt's one recorded stop
        // even after logout. Recovery may later verify its captured contents.
        try {
          const recovered = await this.bindRecovered(workspace, active);
          if (recovered) {
            const box = await this.inspectBox(workspace);
            const session = this.exactSession(box, recovered.parent, recovered.id);
            await this.pinnedStop(session);
          }
        } catch { /* Provider timeout or the next authorized recovery settles it. */ }
      }
      await this.update((_workspace, current) => { current.yielded = true; }, signal);
    } catch { /* A competing recovery or unavailable Redis already fences this attempt. */ }
  }
}

const jailCommand = `
  run=$1 uid=$2
  shift 2
  root="$run/root"
  mount --bind /dev/null "$root/dev/null"
  mount --bind /usr "$root/usr"
  mount -o remount,bind,ro,nosuid,nodev "$root/usr"
  PATH=/usr/bin:/usr/sbin:/bin:/sbin
  exec "$(command -v chroot)" "$root" /usr/bin/setpriv \
    --reuid "$uid" --regid "$uid" --clear-groups --no-new-privs \
    --inh-caps=-all --ambient-caps=-all --bounding-set=-all \
    /usr/bin/env -i PATH=/usr/local/bin:/usr/bin HOME=/work TMPDIR=/work \
    /usr/bin/bash --noprofile --norc -euc 'cd /work; ulimit -f 16384; ulimit -u 64; exec /usr/bin/timeout --kill-after=1s ${commandInnerDeadline}s "$@"' shipshop "$@"
`;

function newReceipt(context: AdminWorkspaceContext, toolCallId: string, input: ReceiptInput): Receipt {
  if (!toolCallId || toolCallId.length > 256 || !context.id || !context.authId || !context.ownerHash ||
      !context.runId || !context.assistantId || !context.messageId) throw new WorkspaceError("Invalid Sandbox operation binding.");
  return {
    ...input, owner: { ...context }, operationId: operationIdFor(context, toolCallId), toolCallId,
    state: "queued", createdAt: Date.now(),
    inputDigest: input.kind === "stage" ? input.input.digest : digest(JSON.stringify([input.kind, input.input])),
  };
}

async function perform(op: Receipt, content?: Buffer) {
  // Auth is checked before reading receipts as well as immediately before each
  // new effect. Cleanup can only target the already-bound session.
  await readAdminIdentity(op.owner.authId, op.owner.ownerHash, AbortSignal.timeout(10_000));
  let attempt;
  try {
    attempt = new Attempt(op, await configuration());
    await attempt.authorize();
    const waitUntil = Date.now() + 60_000;
    for (;;) {
      const admission = await attempt.admit();
      if (admission.type === "done" || admission.type === "own") {
        const result = admission.type === "own" ? await attempt.run(content) : admission.outcome;
        await attempt.authorize();
        return result;
      }
      if (admission.type === "blocked") {
        const result = await attempt.finishWaiting(admission.message, admission.missing);
        await attempt.authorize();
        return result;
      }
      if (admission.type === "recover" && await attempt.recover()) continue;
      if (Date.now() >= waitUntil) {
        const result = await attempt.finishWaiting(busy);
        await attempt.authorize();
        return result;
      }
      await delay(350 + randomBytes(1)[0], attempt.signal);
    }
  } catch (error) {
    await attempt?.yield(error instanceof WorkspaceCorruptionError ? error.message : undefined);
    await readAdminIdentity(op.owner.authId, op.owner.ownerHash, AbortSignal.timeout(10_000));
    let recovered: WorkspaceOutcome | undefined;
    const message = error instanceof WorkspaceError ? error.message : uncertain;
    if (attempt) {
      try { recovered = await attempt.finishWaiting(message); }
      catch { /* The protected file and active claim remain the recovery authority. */ }
    }
    await readAdminIdentity(op.owner.authId, op.owner.ownerHash, AbortSignal.timeout(10_000));
    return recovered ?? failure(op, "uncertain", message);
  }
}

export async function loadAdminMemory(context: AdminWorkspaceContext, receiptId = "$workspace-preload"): Promise<MemoryLoad> {
  const operation = receiptId === "$workspace-preload" ? receiptId : `$workspace-memory-refresh:${digest(receiptId)}`;
  const result = await perform(newReceipt(context, operation, { kind: "load", input: null }));
  if (result.kind !== "load") throw new WorkspaceError(unavailable);
  return result.output;
}

export async function stageAdminArtifact(context: AdminWorkspaceContext, toolCallId: string, artifact: unknown) {
  await readAdminIdentity(context.authId, context.ownerHash, AbortSignal.timeout(10_000));
  const parsed = adminAnalysisArtifactSchema.safeParse(artifact);
  if (!parsed.success) return { error: "The prepared analysis input could not be validated." };
  const value = parsed.data;
  const expectedId = `analysis_${digest(JSON.stringify([context.id, context.runId, toolCallId, value.sourceKind]))}`;
  if (value.artifactId !== expectedId || value.conversationId !== context.id || value.runId !== context.runId || value.toolCallId !== toolCallId) {
    return { error: "The prepared analysis input does not belong to this tool call." };
  }
  const content = Buffer.from(JSON.stringify(value));
  if (content.byteLength > ADMIN_ANALYSIS_LIMITS.artifactBytes) return { error: "The prepared input is too large. Narrow the range or products." };
  const result = await perform(newReceipt(context, toolCallId, { kind: "stage", input: {
    artifactId: value.artifactId, sourceKind: value.sourceKind, digest: digest(content), bytes: content.byteLength,
    expiresAt: Date.now() + 86_400_000,
  } }), content);
  if (result.kind !== "stage") throw new WorkspaceError(unavailable);
  return result.output;
}

export async function executeAdminBash(context: AdminWorkspaceContext, toolCallId: string, input: unknown): Promise<BashOutput> {
  const result = await perform(newReceipt(context, toolCallId, { kind: "bash", input: bashInputSchema.parse(input) }));
  if (result.kind !== "bash") throw new WorkspaceError(unavailable);
  return result.output;
}

export async function saveAdminMemory(context: AdminWorkspaceContext, toolCallId: string, input: unknown): Promise<SaveMemoryOutput> {
  const result = await perform(newReceipt(context, toolCallId, { kind: "save", input: saveMemoryInputSchema.parse(input) }));
  if (result.kind !== "save") throw new WorkspaceError(unavailable);
  return result.output;
}

type LookupContext = AdminWorkspaceOwner & Partial<Pick<AdminWorkspaceContext, "messageId" | "assistantId" | "runId">>;
async function ownedReceipts(owner: LookupContext, assistantId: string) {
  const signal = AbortSignal.timeout(12_000);
  await readAdminIdentity(owner.authId, owner.ownerHash, signal);
  const token = getContext().headers?.["x-vercel-oidc-token"] ?? process.env.VERCEL_OIDC_TOKEN;
  const ns = workspaceNamespace(configuredCredentials(token).projectId);
  const { book } = await readReceiptBook(ns, owner, assistantId, signal);
  const receipts = book.receipts.filter(receipt =>
    (owner.assistantId !== assistantId || !owner.runId || receipt.owner.runId === owner.runId) &&
    (owner.assistantId !== assistantId || !owner.messageId || receipt.owner.messageId === owner.messageId));
  await readAdminIdentity(owner.authId, owner.ownerHash, signal);
  return { ns, receipts, signal };
}

function selectStagedArtifacts(receipts: Receipt[], runId: string, artifactIds: string[]): ArtifactRecord[] {
  return artifactIds.map(id => {
    const found = receipts.find(item => item.owner.runId === runId && item.kind === "stage" &&
      item.input.artifactId === id && item.input.expiresAt > Date.now() &&
      item.outcome?.kind === "stage" && "artifactId" in item.outcome.output);
    if (!found || found.kind !== "stage") throw new WorkspaceError("A selected artifact is unavailable in this turn.");
    return found.input;
  });
}

// Server-side artifact registry lookup. The validated rows stay in the
// protected workspace, and only an admitted command installs its input view.
export async function getAdminArtifactHandles(context: AdminWorkspaceContext, artifactIds: string[]): Promise<ArtifactRecord[]> {
  const { receipts } = await ownedReceipts(context, context.assistantId);
  if (artifactIds.length > ADMIN_ANALYSIS_LIMITS.runArtifacts || new Set(artifactIds).size !== artifactIds.length ||
      artifactIds.some(id => !/^analysis_[a-f0-9]{64}$/.test(id))) {
    throw new WorkspaceError("Select valid artifact handles for this turn.");
  }
  return selectStagedArtifacts(receipts, context.runId, artifactIds);
}

export async function getAdminOperationRead(
  owner: LookupContext, assistantId: string, toolCallId: string, canonicalTerminal = false,
): Promise<{ operation: AdminOperationStatus; terminal: boolean; activeClaim: boolean } | undefined> {
  const { ns, receipts, signal } = await ownedReceipts(owner, assistantId);
  const op = receipts.find(receipt => receipt.toolCallId === toolCallId);
  if (!op || op.kind !== "bash" && op.kind !== "save") return undefined;
  const result = (operation: AdminOperationStatus, terminal = op.state === "terminal", activeClaim = false) =>
    ({ operation, terminal, activeClaim });
  if (op.state === "terminal") {
    if (op.outcome?.kind === "bash") return result(op.outcome.detail);
    if (op.outcome?.kind === "save") {
      const { status, message } = op.outcome.output;
      return result(blankCommand(op, status === "saved" ? "completed" : status, message));
    }
    return result(blankCommand(op, "uncertain", uncertain));
  }
  const { workspace } = await readWorkspace(ns, signal);
  const active = workspace?.active;
  if (active && sameOperation(active.op, op)) {
    if (active.blocked || active.receiver || active.yielded || active.usableUntil <= Date.now()) {
      if (active.outcome?.kind === "bash" && active.outcome.output.status === "uncertain") {
        return result(active.outcome.detail, false, true);
      }
      return result(blankCommand(op, "uncertain", active.blocked ?? uncertain), false, true);
    }
    return result(blankCommand(op, "running"), false, true);
  }
  if (canonicalTerminal && op.state === "queued") {
    return result(blankCommand(op, "uncertain", uncertain), true);
  }
  return result(blankCommand(op, op.state));
}

export async function getAdminOperation(owner: LookupContext, assistantId: string, toolCallId: string): Promise<AdminOperationStatus | undefined> {
  return (await getAdminOperationRead(owner, assistantId, toolCallId))?.operation;
}

export async function getAnalysisResult(owner: LookupContext, input: unknown): Promise<GetAnalysisResultOutput> {
  const { assistantId, toolCallId, page, productId } = getAnalysisResultInputSchema.parse(input);
  const detail = await getAdminOperation(owner, assistantId, toolCallId);
  const report = detail?.status === "completed" && detail.report;
  const missing = { status: "unavailable", message: "No verified historical report was found for this selection." } as const;
  if (!report || !detail) return missing;

  const { previewRows, reportPreviewBytes } = ADMIN_ANALYSIS_LIMITS;
  const requestedPage = page ?? 1;
  const rows = productId ? report.rows.filter(row => row.productId === productId) : report.rows;
  const frame = (selected: Array<AdminAnalysisReport["rows"][number]>, pagination: { page?: number; nextPage?: number }) => ({
    status: "historical" as const, assistantId, toolCallId, operationId: detail.operationId,
    ...pagination, report: compactReport(report, selected, selected.length),
  });
  if (!rows.length) {
    if (productId || requestedPage !== 1) return missing;
    if (report.totalRowCount) {
      return { status: "unavailable", message: "No report rows were retained within the size limit.", page: 1 };
    }
    return getAnalysisResultOutputSchema.safeParse(frame([], { page: 1 })).data ?? missing;
  }

  // Rebuild from the first row so every lookup uses the same byte-bounded pages.
  for (let start = 0, currentPage = 1; start < rows.length; currentPage++) {
    const selected = rows.slice(start, start + previewRows);
    const paginationFor = (count: number) => productId ? {} : {
      page: currentPage, nextPage: start + Math.max(1, count) < rows.length ? currentPage + 1 : undefined,
    };
    while (selected.length && byteSize(frame(selected, paginationFor(selected.length))) > reportPreviewBytes) selected.pop();
    const pagination = paginationFor(selected.length);
    start += Math.max(1, selected.length);
    if (currentPage !== requestedPage) continue;
    if (!selected.length) return { status: "unavailable", message: "A report row exceeds the size limit.", ...pagination };
    return getAnalysisResultOutputSchema.safeParse(frame(selected, pagination)).data ?? missing;
  }
  return missing;
}

type PublicReceipt =
  | { toolName: "bash"; toolCallId: string; input: Extract<Receipt, { kind: "bash" }>["input"]; output: BashOutput }
  | { toolName: "saveMemory"; toolCallId: string; input: Extract<Receipt, { kind: "save" }>["input"]; output: SaveMemoryOutput };

export async function listAdminOperationReceipts(owner: LookupContext, assistantId: string): Promise<PublicReceipt[]> {
  const { receipts } = await ownedReceipts(owner, assistantId);
  const result: PublicReceipt[] = [];
  for (const op of receipts) {
    const pending = op.outcome ?? failure(op, "uncertain", uncertain);
    if (op.kind === "bash" && pending.kind === "bash") {
      result.push({ toolName: "bash", toolCallId: op.toolCallId, input: op.input, output: pending.output });
    }
    if (op.kind === "save" && pending.kind === "save") {
      result.push({ toolName: "saveMemory", toolCallId: op.toolCallId, input: op.input, output: pending.output });
    }
  }
  return result;
}
