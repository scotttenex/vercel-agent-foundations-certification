# Shared Sandbox lifecycle and persistent file memory

## Overview

**Proposed shared contract for Slices 6 and 7:** one named persistent Vercel Sandbox per store/environment namespace is the logical environment for both calculations and the employee memory file. A fresh application process can reconnect by name. The application serializes workspace operations and confirms a usable snapshot before acknowledging a memory update as saved.

This note owns environment identity, lifecycle, concurrency, remote execution reconciliation and memory durability. It does not claim an arbitrary VM crash preserves unsnapshotted bytes. Calculation definitions and UI belong to [Sandbox computation](sandbox-computation.md); configuration and unblock ownership belong to [infrastructure](infrastructure-and-blockers.md).

## Visual model

```mermaid
stateDiagram-v2
    [*] --> Uninitialized
    Uninitialized --> Ready: Authorized first provisioning and identity commit
    Ready --> Busy: Exclusive workspace claim
    Busy --> Persisting: Operation finishes and session stops
    Persisting --> Ready: Snapshot confirmed created
    Busy --> Reconciling: Launch, timeout or connection outcome unknown
    Persisting --> Reconciling: Snapshot outcome unknown
    Reconciling --> Ready: Pinned session stopped and committed state verified
    Reconciling --> Unavailable: Missing snapshot, conflicting state or unrecoverable failure
    Unavailable --> Ready: Explicit recovery from verified retained snapshot
```

“Ready” describes the logical workspace, usually with its VM stopped to avoid idle compute. Starting another operation may resume a new session. An unchanged name does not prove unchanged filesystem lineage.

## Current and provider evidence

**Source-verified:** installed `@vercel/sandbox` is 5.2.0. Its `Sandbox` supports named create/get/getOrCreate, automatic filesystem resume, write/read file methods, detached commands, Linux-user helpers and stop returning final session/snapshot information. `Sandbox.getOrCreate` can replace a stale named sandbox when its snapshot is missing. Its per-instance resume promise does not coordinate separate app workers. The convenience blocking command implementation accumulates stdout/stderr before returning. See [codebase map](codebase-map.md#installed-sdk-evidence).

**Documented provider behavior:** [persistent sandboxes](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes) automatically snapshot on stop/timeout and restore on resume; names are project-unique, not deployment-environment-unique. [Snapshot documentation](https://vercel.com/docs/sandbox/concepts/snapshots) distinguishes ready, failed and deleted snapshots. [JS SDK reference](https://vercel.com/docs/sandbox/sdk/javascript) describes pinned sessions, command timeout and stop results. None of those APIs supplies an application-level transaction spanning Redis and the filesystem, exactly-once shell execution or a multi-process memory lock.

**Provider-verified for this project:** a read-only sandbox list found one stopped `persistent: false` probe. **Unknown:** live persistent-file recovery, snapshot completion and concurrent operation behavior in this app. These are C1 gates, not completed checks.

## Identity and ownership

This starter uses a shared employee password and opaque login sessions, not individual employee accounts. Memory is therefore **store-wide within an environment namespace**, shared across admin conversations and subsequent logins. Do not promise per-person private memory. Introducing named employee accounts is outside this certification slice.

Derive the workspace name **and its coordination keys** from the same versioned identity tuple: `{ projectId, environment, previewBranch, fixtureOverride }`. Use the resolved immutable linked project ID; environment is `VERCEL_ENV ?? "development"`; include the actual branch when environment is Preview; include `SHOPPING_REDIS_NAMESPACE` as a separate optional fixture component, never a replacement for environment/branch. Hash the tuple with a versioned application prefix. The existing `sessionKey` helper replaces its whole namespace when an override is set, so **do not directly use it as the workspace identity**. A shared override must still yield distinct Production and Preview/branch workspaces. If Preview branch identity is unavailable, disable workspace access with a useful setup error rather than guess a shared branch name. Local and deployed Development can intentionally share the default tuple; probes add a unique fixture component.

The name must not contain auth tokens, passwords or employee text. New chat and logout do not rotate the workspace. A project/team change is a different environment, not an automatic memory migration.

Use a new workspace-specific Redis record derived from the same namespace. It holds only schema/version, deterministic name, environment identity, lineage/generation, known committed snapshot reference, an explicit workspace `initialized` field, current operation/claim and bounded operation receipts. The workspace initialized marker lives **only in this Redis metadata**, not in a required filesystem marker file; commit it atomically with the first verified snapshot and recorded never-written state. It is distinct from per-conversation prompt initialization. **The file is the memory source of truth.** Existing Redis conversation history may cache the prompt context for one initialized conversation; neither Redis nor browser storage substitutes for the file.

Workspace metadata must not inherit the admin conversation's 24-hour expiry. Keep identity and committed references without an automatic chat-session TTL. Bound operation records and artifact retention separately; do not expire an unresolved operation merely because its initiating login ends.

## Provision, reopen and commit

1. Reauthorize the identity initiating **this attempt** inside its durable step. Original tool attempts retain their original identity; a separately authorized recovery request may use a fresh login under the recovery-authority contract below. Obtain the exclusive workspace claim before any create/resume/write/run/stop action.
2. Before first create or any later resume, atomically record a **name-based provider intent** with operation ID, fencing generation, intended name and previous snapshot/session identity. For first create, also persist an opaque random creation marker and send it in a supported Sandbox tag (for example `shipshop-creation`); preserve that tag for the workspace lineage. It stays unresolved until the response and provider state are reconciled. Then create with `persistent: true`, or explicitly resume the known workspace. After an accepted create with a lost response, retrieve by the intended name **without creating again**, require its creation tag to match the durable intent, and resolve the provider's exact initial session/checkpoint. The name alone is insufficient. Record that matched identity, prove the initial session has no parent snapshot and the filesystem is in the never-written first-use state, then establish the first checkpoint through the same pinned stop/verification protocol, then atomically set the Redis initialized marker, that final checkpoint and never-written memory state. A verification session need not write a marker file. This bootstrap branch has no `Sp` parent; its roots are the matched creation intent/tag and initial session. If the initial session already timed out, inspect its exact current snapshot and use a recorded read-only verification resume before committing that verification session's successor. A crash before the Redis initialized field is committed can finish provisioning only when this exact first-create lineage and absence of any committed memory prove that it is the original first-use environment. Otherwise stop as unavailable; never infer first use merely from an absent marker. Re-read a creation conflict under the claim instead of choosing a random name.
3. For a known initialized workspace use **`Sandbox.get`**, initially without resume, validate its identity/lineage and then perform the separately recorded resume intent. Do not use a “get or create an empty replacement” path to reopen known memory. A 404, missing source snapshot or conflicting Redis initialization/lineage metadata is unavailable/corrupt state, not first use. After a running session is obtained, persist its exact ID and bind `currentSession()`.
4. Configure a short session timeout, no exposed ports, no application environment variables and filesystem persistence. Explicitly configure snapshot retention rather than relying on rolling defaults. Proposed POC retention: no expiry for the latest snapshot and keep the two most recent snapshots until intentional cleanup, verified at C1. These are two recent filesystem checkpoints, **not a guarantee of two different memory revisions**; preload/bash snapshots may contain the same revision. Recovery to a specific older revision is available only if its verified snapshot is explicitly retained.
5. After binding, use **pinned Session operations for every command, file read/write, command lookup and stop**. Never use parent `Sandbox.runCommand`/file methods or `SandboxUser.runCommand` in this phase: they can auto-resume by name and execute in a later session. Implement user switching with a fixed trusted argument wrapper on the pinned Session; scripts remain arguments, never an interpolated server shell command. Record exact provider/session/command identifiers and verify permissions before execution.
6. Stop the writing pinned session `Sw` while holding the claim and record its write checkpoint `S0`. The checkpoint must have status `created`, `sourceSessionId = Sw`, and initially be the named workspace's current snapshot. A `stopped` VM alone is insufficient. Establish the expected memory revision plus operation ID/input digest in the captured file. If stop metadata cannot establish that content, or the stop response is ambiguous, use the verification procedure below even after an otherwise successful stop response.
7. Verification has explicit separate identities: persist `S0`, then record the resume intent, bind verification session `Sv` and require `Sv.sourceSnapshotId = S0`. Read/validate the protected receipt and revision; **durably record the verified file digest, receipt, revision and `Sv` before issuing its stop**. No writes or untrusted commands run during this verification session. Its recorded stop produces successor `S1`, which must be `created`, have `sourceSessionId = Sv`, and be the named workspace's current snapshot. Commit **`S1` with the same verified memory revision**, retaining `S0` as the original write evidence; never commit a stale `S0` reference after verification advanced the pointer. The source chain and no-write verification interval establish the successor's content without a recursive verification loop.
8. If either stop response is lost, query snapshots for that exact source session and the workspace's current pointer under the claim. For a lost verification stop, reconcile the unique successor of recorded `Sv` against the durable read witness and stop intent; commit that `S1` once. If the witness was not durably recorded, do not assume it existed: explicitly verify the recovered checkpoint with a new recorded verification session. If no unambiguous chain/current pointer can be established, leave the operation uncertain. Do not reapply a write or create an empty replacement.
9. Commit Redis bookkeeping for that final current checkpoint/revision, then return `saved` for memory or a terminal result for the operation. Release only the current claim by token. A failure between snapshot commit and Redis acknowledgment is resolved from the file receipt and verified snapshot. Keep the compact terminal receipt durable for canonical reload even if the tool-output stream chunk never arrives; see the computation note's result recovery contract.

### Checkpoints that do not change memory

Preload, artifact staging and bash also advance the named workspace's current snapshot. Treat each as an **unchanged-memory commit**, not a new save. Record the starting committed checkpoint `Sp` and memory state (revision, protected file digest and applied receipts, or the specifically recorded first-use absence). Require the bound operation session's `sourceSnapshotId = Sp`. Read/validate that state before work and again after cleanup; computation cannot write its protected path. Persist an unchanged-state witness before the recorded pinned stop. Its successor `Sn` must be `created`, have `sourceSessionId` equal to that operation session, and be the workspace's current pointer. Adopt `Sn` in Redis with **the unchanged memory revision/state**, without requiring a nonexistent `saveMemory` receipt for that operation. Preserve separate operation identity/outcome and lineage evidence.

After a lost stop response, reconcile the exact source session/stop intent/current successor against that durable witness, just as for the verification successor above. If the witness is missing or content cannot be established, verify through a separately recorded read-only session and commit its exact final successor; do not leave the old `Sp` as the committed current pointer. A missing file is acceptable only when it matches the recorded never-written first-use state; a previously present file becoming absent is unavailable/corrupt, never a reset. If revision/digest changes unexpectedly, stop and investigate rather than adopt the checkpoint. This branch lets a saved revision survive any number of preload/calculation checkpoints while bookkeeping tracks the actual reopenable current snapshot.

### Accepted resume response lost before session binding

Before dispatching each resume, record its committed/candidate parent snapshot and a complete pre-dispatch baseline of provider session IDs under the workspace claim. Use the public paginated `listSessions` read; cap the inspection at 1,000 records and decline the dispatch if completeness cannot be established within that bound. This metadata is bounded control state, not employee memory. Only the recorded one-shot attempt may send the resume.

If that response is lost before a session ID is bound, query the same workspace's sessions without resending. Identify a **unique new session absent from the baseline with `sourceSnapshotId` equal to the recorded parent**. Check project/name/creation tag and ensure no other unresolved name-based operation or out-of-band lifecycle change conflicts with the intent. Atomically bind that exact candidate to the outstanding resume intent. If still running, get the existing current session without another resume and verify its ID before using its pinned handle. If it already timed out, identify its exact current `created` successor by `sourceSessionId`, then use the read-only verification/automatic-timeout branch below. No candidate, multiple candidates, incomplete listing, unexpected parent or external lifecycle activity remains uncertain/unavailable; never interpret absence as permission to send again. Recovery inspections cannot silently reset a creation tag or initialized state.

Direct operator lifecycle changes must coordinate with the same claim or leave the workspace disabled for explicit reconciliation; the protocol does not promise to distinguish concurrent unrecorded operator actions from application requests. C1 must accept a resume, drop its response before binding, let the resulting VM time out and recall saved memory through the application without a second resume for that same intent.

### Automatic timeout or worker loss before a stop intent

A provider timeout can create a successor even when the worker died before persisting a stop intent or content witness. Do not reject that state solely because Redis still names the prior committed checkpoint. Under the exclusive recovery claim, require the **exact previously recorded bound session**, its expected `sourceSnapshotId`, terminal provider state, and a unique `created` successor whose `sourceSessionId` matches that session and whose ID is the named workspace's current pointer. Settle any recorded name-based intent before another resume; a stale pinned worker cannot resume the stopped session. Record this successor as an uncommitted recovery candidate, not yet as trusted memory.

Resume that exact candidate through the recorded read-only verification path, bind the verification session to it by `sourceSnapshotId`, and validate the protected file against the **previous committed revision/digest/receipts** (or the recorded never-written state). If unchanged, durably record the witness, stop verification, then commit its exact current successor with the same revision, including lost-response reconciliation. If the interrupted operation was a save, an expected pending receipt/revision may instead be recovered through the save commit branch; never adopt an unexpected content change. Missing lineage, ambiguous successors or mismatching memory stays unavailable. This procedure covers natural timeout and process loss without inventing a stop intent that never existed.

SDK `stop()` on a lazily retrieved parent handle may have no attached session and can throw; provider documentation about safe repeated stops does not establish that every local handle is usable. Keep the pinned session and treat an already-stopped response as something to reconcile, not proof that the current file was committed.

Do not configure the “persistent processes” experimental mode; the requirement is a persistent filesystem. No background service is needed. Calculation scratch files are cleaned before intentional snapshots where possible; committed memory/receipts are never cleaned by that operation.

## Concurrency and uncertain operations

Use existing Redis REST/Lua patterns for **one exclusive operation claim per workspace**, covering preload, artifact staging, bash, memory mutation and shutdown. A JavaScript in-process mutex and the current per-conversation CAS are insufficient because different conversations, workflow retries and deployment workers can share one workspace.

The claim has a unique operation ID, fencing generation, owner token, bounded deadline and state. Write the intended operation before dispatching a remote effect. Claim acquisition and release are atomic; only the matching owner/generation can update it. A busy workspace yields a bounded wait/retry with visible preparing status, then a truthful busy response. It does not start a parallel VM under a different name.

### Recovery authority after logout

The workspace is store-wide, so a **fresh authenticated admin request** may initiate a separate durable recovery operation for its namespace when the original login has expired or logged out. Reauthorize this new identity on each recovery attempt, acquire the exclusive recovery claim through the same intent/fencing rules, and bind any new verification resume/stop intents to the new recovery operation. It may inspect shared lifecycle metadata, settle exact provider outcomes and perform the recorded read-only memory verification plus pinned stop needed to adopt a proven checkpoint. A fresh login does not bypass unresolved intent/takeover checks.

This authority does **not** reactivate the old conversation, issue its tool command/store call, replay a memory mutation or deliver its private output to a different owner. Keep original identity checks on every old dispatch and old conversation/status route. The new conversation loads only the committed shared memory context and receives coarse workspace recovery state; old transcripts, artifacts and command logs remain scoped to their original owner. If a prior save is found committed, recovery may adopt its verified shared file revision without rerunning the mutation or streaming a result into the revoked conversation. Automatic unauthenticated cleanup remains limited to already-bound command/session cleanup; a new verification resume requires this fresh live authority. Test save → later preload interrupted by logout → provider timeout → new login → authorized recovery and recall, with the old run still denied.

### Transport retries are part of the effect boundary

**Source-verified:** SDK 5.2.0's `api-client/with-retry.js` retries network errors, 429 and 5xx twice by default, including the detached command POST. Pinning a Session does not disable those retries. C1 must prove a **single-send effect transport** before selecting detached launch: inject acceptance followed by a lost response and count actual network launch requests, not merely calls to the outer SDK method. Audit create, resume and stop with the same test; an intent is not settled while an internal retry can still dispatch.

The proposed no-dependency recipe uses the public SDK `fetch` injection at create/get, with an operation-local, effect-specific adapter. For each recorded state-changing intent it makes at most one outbound request and retains that attempt's bounded response/error. Any SDK retry is served a clone of that same response or the same cached failure **without another network request**. Bind caching to the explicit logical effect ID and request method/target/body; identical intentional commands in different effects are not deduplicated together. Read-only polling can use ordinary bounded retries. Only the response cache/adapter is local to an execution attempt; **dispatch permission is durable**, as defined below. Never serialize a fetch closure as a workflow argument or patch global fetch/node_modules. If the public hook cannot preserve this behavior through credentials/session reconstruction, C1 must choose and prove a supported single-attempt REST operation or provider-idempotent alternative before continuing. Unsupported private client imports or a dependency upgrade are not silent fallbacks.

Before the first transport send, atomically consume the effect intent's **one-shot dispatch permission** into a fresh per-execution attempt token, using the existing `return-steps.ts` claim pattern. No provider request occurs inside the Redis CAS loop. Only the attempt that owns that recorded token may perform the one send, after checking its workspace generation/claim. A later Workflow delivery receives a new attempt token and cannot consume the already-granted permission, even if the prior worker died before sending; it reconciles or returns uncertain. Lost CAS responses are read back before any send. A token grant without a recorded response is never treated as proof that dispatch did not happen. Thus the durable gate prevents redelivery from recreating the adapter and sending again, while the adapter prevents SDK retries within the owning attempt from sending again. Only an authoritative non-acceptance result with an explicit policy can grant a distinct new effect; a timeout cannot. An uncertain consumed token can reduce availability, which is preferable to inventing exactly-once execution.

This adapter does not manufacture a success after a lost response. The outer workflow records uncertain and reconciles the one attempted effect. Test network loss and every retryable status after simulated acceptance, plus ordinary first-attempt success and two separately intended identical commands. Only after those tests pass may the selected execution recipe be recorded as proven.

Initial timing contract: 30-second command deadline, 180-second whole-operation deadline, 5-minute VM session timeout, and a claim/recovery window longer than the operation plus shutdown reconciliation. All requests are abort-bounded; no unbounded SDK wait holds an application request open. A concrete implementation can use a 10-minute claim with conservative cleanup, but **expiry alone never authorizes a new owner**. An unresolved name-based create/resume intent prohibits takeover: a token check followed by a delayed HTTP request is not provider fencing. A local timeout or cancelled workflow is not proof that this request cannot still take effect. Keep the workspace unavailable until that exact intent is terminal/reconciled; do not automatically clear it on a timer.

After all name-based intents are settled, takeover may inspect and stop the old pinned session, confirm it is stopped and any dispatched stop/snapshot is settled, then advance generation and resume. A stale worker waking between its check and a pinned call can affect only its old, now-stopped session; it cannot auto-resume. Every later dispatch still rechecks its token. All new name-based actions must first atomically register another intent, so a stale worker cannot initiate one after losing its claim. If the provider cannot establish whether an old create/resume is terminal, recovery stays blocked for explicit operator investigation rather than guessing safety.

If provider state or a previously dispatched operation cannot be established, keep the workspace in `reconciling/unavailable`; do not clear it just to unblock a new write. This favors an honest temporary inability to save over lost memory. The C1 two-process tests must include a paused stale worker waking after takeover and a delayed stop response; if those cannot be excluded with the SDK's pinned-session operations and claim protocol, refine the protocol before feature implementation.

This is not an exactly-once provider API. The application must manage these cases explicitly:

| Failure window | Required behavior |
| --- | --- |
| Before dispatch permission is consumed | Safe to retry admission after authorization and claim validation. |
| Dispatch permission consumed, worker dies before/after send | Later deliveries reconcile; never resend from a new attempt merely because no response was recorded. |
| Launch accepted, command ID known | Reattach/query that command in its pinned session; do not launch a second command. |
| Launch response lost before ID is known | Mark outcome unknown. Reconcile by the operation marker/command listing or stop the pinned session and report uncertain. Do not guess that no command ran. |
| Local log/wait request aborted | Treat remote execution as potentially active. Use the provider command ID and deadline/kill, then verify terminal state. |
| Browser refresh/disconnect | Detach presentation; accepted workflow owns the work. Read/replay the same operation. |
| Auth expires/logout before a new effect | Deny further protected tool dispatch. An already executing calculation may reach its remote deadline; bounded cleanup/status reconciliation may stop that pinned session to avoid leaks, but must not issue new store operations or model calls. No outputs are delivered after access is lost. |
| Memory renamed, snapshot not committed | Never return saved. Reconcile and persist if possible; otherwise expose uncertain/unavailable. |
| Snapshot committed, workflow result lost | Read the same operation receipt and committed revision; reuse success without appending or reverting memory. |
| VM crash before a confirmed snapshot | Unsnapshotted changes can be lost. Recover the last committed revision and report any uncertain operation; no “all writes survive crashes” promise. |

Shell calculations may write their own scratch files, but cannot write memory or operation receipts. Therefore rerunning a failed fresh calculation can be offered as a **new** employee request after the old operation is terminal; automatic durable replay still reconciles instead of rerunning an uncertain original command.

## Files, permissions and trust boundary

Use one logical filesystem lineage with distinct fixed directories: protected application memory/receipts, server-written read-only run inputs and calculation-owned scratch/output. Exact paths are constants in server code, never tool inputs.

The application installs deterministic helpers and manages protected directories under its trusted/default identity. All staged artifacts initially remain readable **only by that identity**. For each command, prepare a fresh execution identity/directory and expose read-only copies of **only its selected, validated artifact IDs** there. Other runs' staged files, old execution directories, memory and receipts remain unreadable to that command identity. Use a dedicated unprivileged Linux user per command (or a C1-proven equivalent enforced readable view), with no sudo permission or write access to protected/input/helper files. A shared calculation user plus cwd/read-only files does not enforce artifact scope.

Use fixed trusted pinned-Session setup/user-switch commands; do not invoke SDK user helpers that delegate back to auto-resuming parent methods after session binding. Confirm the old process is terminated, remove its exposed view and revoke its identity before another command can start. If isolation or cleanup cannot be established, block later execution until reconciled. Verify two runs' staged artifacts and previous scratch cannot be read by the new command. This permission boundary protects the plan's provenance claim without introducing a second Sandbox environment.

No store API, admin password, Redis token, OIDC token or Gateway key is passed into the VM. It only needs staged JSON and local runtimes. Use `networkPolicy: "deny-all"` for the calculation workspace because fetching is already done by server tools; no network service or package install is needed during a generated command. This is a small execution contract for the POC, not a separate infrastructure project.

Only a deterministic application helper writes memory. The model can request an upsert, not a filesystem path or arbitrary file replacement. Parse/validate the file before using it; generated code and store strings are not system instructions.

## Persistent memory file and `saveMemory`

Use a fixed UTF-8 JSON file, version 1, in the protected directory:

```text
schemaVersion: 1
revision: nonnegative integer
entries: [{ key, kind: preference | correction | context, text, updatedAt }]
appliedOperations: [{ operationId, inputDigest, committedRevision }]
```

Proposed bounds: at most 20 entries, key ≤80 characters, text ≤400 characters, ≤8 KiB of rendered context and ≤32 KiB file including receipts. Keep up to 64 operation receipts in this POC. **Do not evict unexpired receipts and then pretend arbitrary old retries are safe.** If capacity is exhausted, refuse the new save with a useful message; a later retention/compaction feature requires its own replay-horizon contract. No silent truncation or dropped existing entries.

`saveMemory` accepts a key, kind and text. Normalize keys consistently; repeat saves to the same key update that entry so corrections supersede the old preference. Use a deterministic operation ID from the run/tool-call identity and an input digest. A retry of the same operation returns its recorded result. Reusing an operation ID with different input is rejected. No arbitrary append, delete-all, path or bash string is accepted.

Save only useful preferences, corrections and durable business context, normally on explicit employee instruction. Do not save secret values, raw ticket messages, a transcript dump or operational stock/sales as if they were permanent truth. Store money preferences as presentation context; do not relabel currencies or invent conversions.

Under the exclusive claim, read and validate the current file, apply one bounded upsert and record the operation receipt, write a temporary sibling, then atomically rename it using deterministic application code. Confirm file/revision content and finish the stop/snapshot commit protocol before acknowledging saved. The temporary rename is useful for coherent reads but is not itself the durability acknowledgment.

If the write is already in the live filesystem after a retry, finish verifying and snapshotting that same revision rather than appending it again. If another committed save superseded it, replay acknowledges the historical operation without rolling the file backward. Missing operation bookkeeping is reconciled from the file and known snapshots; if a safe outcome is impossible, return uncertain and block automatic reapplication.

Missing file is normal only on an actually new initialized workspace or one explicitly recorded as never having saved memory. A missing file after a known committed memory revision is corruption/unavailable, not empty memory. Unknown schema versions, invalid JSON, over-limit files and inconsistent revision/receipt state are surfaced as unavailable and are not silently overwritten.

## Mandatory application preload

Add an authorized durable initialization step before `createAdminAgent(...).stream(...)` in `lib/workflows/admin-chat-flow.ts`. Store an internal initialized-context record on the canonical conversation through its existing CAS seam so retries and concurrent first-turn attempts converge. Exclude that internal record from public session JSON.

The preload result distinguishes:

- `empty`: a legitimate first-use file absence; continue without memory.
- `loaded`: valid bounded entries and committed revision; inject the rendered text as business context before the first model request.
- `unavailable`: storage, access, corruption or unknown lineage prevented a read; the agent may continue with current store data but must disclose that saved preferences could not be loaded. It must not imply that no memory exists or that the prior file was reset.

Do not mark initialization complete before the read's outcome is checkpointed. Resume/replay of the first turn reuses the initialized result; a new conversation reads the file again. A conversation that began degraded may explicitly retry memory initialization on a later turn, but must not claim recall until that succeeds. The UI can show a concise memory status without blocking ordinary store reads indefinitely.

After `saveMemory` commits, update the current conversation's memory context/revision or otherwise ensure later turns use the committed correction rather than an older injected preference. Other active conversations can retain their start-time context; new conversations load the latest committed version. This snapshot-of-context behavior must be documented rather than promising live synchronization across every open tab.

Memory is lower-priority user/business context. Agent instructions continue to require fresh store tools for factual questions and treat saved text as data. “Remember that weekly reports use USD” does not authorize converting a source EUR value without an exchange-rate source.

## C1 live proof matrix and stop conditions

Use one isolated Development namespace and sanitized evidence. Keep fixtures out of Production memory.

| Probe | Evidence to capture | Reject/stop condition |
| --- | --- | --- |
| Create/name/read/write | Stable project/name, filesystem marker and returned file bytes | SDK resolves another project or cannot enforce the selected identity |
| Explicit stop/resume | Snapshot `created`, committed revision, new session ID, same bytes | Stop completes without a usable snapshot or bytes differ |
| Lost resume before binding | Accepted resume response dropped; unique new session identified from baseline/parent, VM times out, exact successor verified and saved preference recalled | Resume resent, name alone accepted, ambiguous session adopted, or initialized state reset |
| Natural timeout/worker loss | Save preference, lose next preload/bash worker before stop intent/witness, let VM time out, verify exact successor and recall through fresh app process | Saved memory exists but app rejects stale bookkeeping, adopts unknown lineage or reports empty |
| Fresh server process | New SDK process with only server identity/reference reconnects | Recovery depends on a JS singleton or browser storage |
| Parallel/lost first provision | Two processes converge; accepted create response is dropped; initial VM times out before initialization; tag/initial parent match, first checkpoint and Redis initialization commit together, reopen empty then first save succeeds without second create | Name alone treated as ownership, random duplicate workspace, unexplained unmarked environment or automatic empty replacement |
| SDK retries and Workflow redelivery | Inject accepted/lost response, discard adapter/process, redeliver step; exactly one outbound request per intent across attempts | Hidden duplicate launch/create/resume/stop or reused one-shot dispatch permission |
| Namespace override | Same override across Production and two Preview branches produces three identities/keys | Fixture override merges environment or branch workspaces |
| Parallel saves | Two distinct keys preserved, monotonically committed revisions | Lost update, stale revision rollback or double applied operation |
| Delayed dispatch/takeover | Pause after token check; unresolved name-based intent prevents takeover; stale pinned call cannot resume | Old worker can issue a name-based action after ownership changes |
| Save versus bash | Save never stops another operation's VM; bash cannot modify protected files or read another run's artifacts | Permission, input-scope or cross-operation shutdown failure |
| Unchanged-memory stop loss | Save a preference, run preload or bash, lose its stop response, adopt exact successor with unchanged digest/revision, then reopen and recall | Old checkpoint remains authoritative, file is reset, or revision changes without a save |
| Interrupted write/snapshot | Match `Sw → S0 → Sv → S1`, file receipt and durable read witness; lose verification-stop response and commit exact current successor once | False saved message, stale checkpoint, wrong revision, blind reapplication or silent empty reset |
| Abort/timeout/nonzero | Actual provider command ID and terminal state, bounded logs | Local abort assumed to kill remote process or output buffers unbounded |
| Missing/expired snapshot | Clear unavailable state, no fresh environment created for known lineage | `getOrCreate` silently deletes the memory-bearing environment |

A bounded probe can prove this application's recovery path for the exercised failure windows; it cannot invent a provider guarantee for all catastrophic crashes. If named persistence is unavailable to this project, flag the provider error and owner first. Do not quietly adopt a separate database-memory prompt or add Drives/new dependencies. A supported alternative within the assignment may be planned only after identifying the actual failed contract and its smallest repair.

## Retention, recovery and rollback

Preserve the last known committed snapshot and reference through ordinary app deploys. Automatic deployment rollback does not roll the memory file backward. Keep memory schema v1 compatible during initial rollout; an incompatible future version must supply an explicit migration/recovery plan.

If a known latest snapshot is lost, stop mutations. Inspect retained snapshots and report the last provable revision. Recovery from an older snapshot is an explicit data-loss decision; it must not be disguised as normal resume. Do not delete a named environment or its snapshots to clear a busy/error state. Fixture cleanup is isolated and never touches Production.

Remove per-run artifacts and scratch only after the operation is terminal and no replay path needs those files. Keep compact result/provenance receipts sufficient for historical rendering; stale artifacts are never used for a new operational answer. Storage/cost cleanup must not remove the latest committed memory snapshot or unresolved operation evidence.
