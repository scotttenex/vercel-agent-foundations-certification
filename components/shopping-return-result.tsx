import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { ShoppingUIMessage } from "@/lib/agent";
import { formatPrice } from "@/lib/format";
import { isReturnTerminal, selectReturnView, watchReturnStatus, type ReturnView } from "@/lib/return-client";
import { returnFailureMessages, returnTaskSchema, type ReturnTask } from "@/lib/return-contract";

type MessagePart = ShoppingUIMessage["parts"][number];
type ReturnPart = Extract<MessagePart, { type: "tool-returnOrder" | "tool-getReturnStatus" }>
  | (Extract<MessagePart, { type: "dynamic-tool" }> & { toolName: "returnOrder" | "getReturnStatus" });

export function isReturnPart(part: MessagePart): part is ReturnPart {
  return part.type === "tool-returnOrder" || part.type === "tool-getReturnStatus"
    || (part.type === "dynamic-tool" && (part.toolName === "returnOrder" || part.toolName === "getReturnStatus"));
}

// Scoped by the sidebar's owner key, so remounting a card during chat recovery
// cannot replace a confirmed status with an older historical receipt.
const ReturnSnapshots = createContext<Map<string, ReturnTask> | undefined>(undefined);

export function ReturnStatusProvider({ children, hasReferences }: { children: ReactNode; hasReferences: boolean }) {
  const [snapshots] = useState(() => new Map<string, ReturnTask>());
  useEffect(() => {
    if (!hasReferences) snapshots.clear();
  }, [hasReferences, snapshots]);
  return <ReturnSnapshots.Provider value={snapshots}>{children}</ReturnSnapshots.Provider>;
}

const progress = {
  queued: "Waiting to start.",
  looking_up: "Looking up your order…",
  notifying: "Simulating a return notification…",
  authorizing: "Requesting refund pre-authorization…",
  filing: "Filing your return…",
  filed: "Return filed",
  failed: "Return processing failed",
  outcome_unknown: "Return outcome unknown",
} satisfies Record<ReturnTask["status"], string>;

export function ShoppingReturnResult({ part, active }: { part: ReturnPart; active: boolean }) {
  const statusLookup = part.type === "tool-getReturnStatus" || (part.type === "dynamic-tool" && part.toolName === "getReturnStatus");
  if (part.state === "output-available") {
    const result = returnTaskSchema.safeParse(part.output);
    if (result.success) {
      const task = result.data;
      return <ReturnCard key={`${task.actionId}-${task.orderId}`} initial={task} statusLookup={statusLookup} referenceOnly={task.admission === "unconfirmed"} />;
    }
  }
  const unconfirmed = part.state === "output-error" || part.state === "output-denied" || part.state === "output-available";
  if (statusLookup) {
    return <p role="status" className="text-sm text-muted-foreground">{
      active && !unconfirmed ? "Checking return status…" : "We couldn’t verify your return status. Check the saved request or contact support. Don’t submit another return."
    }</p>;
  }
  return <p role="status" className="text-sm text-muted-foreground">{
    unconfirmed ? "Return request not confirmed. Check this chat before making another request."
      : active ? "Starting your return…" : "Return interrupted. Reconnect to check its status. Don’t submit it again."
  }</p>;
}

export function ReturnCard({ initial, referenceOnly = false, statusLookup = false }: {
  initial: ReturnTask; referenceOnly?: boolean; statusLookup?: boolean;
}) {
  const snapshots = useContext(ReturnSnapshots);
  const card = useRef<HTMLElement>(null);
  const watcher = useRef<ReturnType<typeof watchReturnStatus> | null>(null);
  // The keyed card owns a stable receipt even as streaming recreates part objects.
  const [receipt] = useState(initial);
  const [restored] = useState(() => {
    const saved = snapshots?.get(receipt.actionId);
    if (saved?.orderId !== receipt.orderId) return undefined;
    // A lookup supersedes cached progress, while a historical admission may predate it.
    return statusLookup || receipt.status === "filed" || receipt.status === "failed"
      ? selectReturnView({ task: receipt }, saved).task : saved;
  });
  const [startingTask] = useState(() => restored
    ? { ...restored, ...(receipt.notice ? { notice: receipt.notice } : {}) } : receipt);
  const [{ task, issue }, setView] = useState<ReturnView>({ task: startingTask });
  const [confirmed, setConfirmed] = useState(!referenceOnly || !!restored);

  useEffect(() => {
    if (!card.current) return;
    const withNotice = (snapshot: ReturnTask) => receipt.notice ? { ...snapshot, notice: receipt.notice } : snapshot;
    const { task: seed } = selectReturnView({ task: startingTask }, snapshots?.get(receipt.actionId));
    // Definitive receipts do not poll, so save their evidence before watching.
    if (!referenceOnly || restored) snapshots?.set(seed.actionId, seed);
    setView({ task: withNotice(seed) });
    if (seed.status === "filed" || seed.status === "failed") setConfirmed(true);
    const current = watchReturnStatus(card.current, withNotice(seed), view => {
      const selected = selectReturnView(view, snapshots?.get(receipt.actionId));
      const snapshot = selected.task;
      setView({ ...selected, task: withNotice(snapshot) });
      if (!selected.issue) {
        snapshots?.set(snapshot.actionId, snapshot);
        setConfirmed(true);
      }
      if (snapshot.status === "filed" || snapshot.status === "failed") watcher.current?.stop();
    });
    watcher.current = current;
    return () => {
      current.stop();
      watcher.current = null;
    };
  }, [startingTask, snapshots, receipt, referenceOnly, restored]);

  const { status, refund } = task;
  const pending = !isReturnTerminal(task);
  // A step can publish its result before the next step starts.
  const stepConfirmed = (status === "notifying" && task.notification === "simulated")
    || (status === "authorizing" && refund !== undefined);
  return (
    <section ref={card} aria-label="Order return" className="min-w-0 max-w-full rounded-lg border border-border bg-card p-3 text-sm wrap-anywhere">
      <div role="status" aria-atomic="true" className="space-y-2">
        <h3 className="font-semibold">{!confirmed ? "Checking saved return request" : pending ? "Return request received for processing" : progress[status]}</h3>
        <p>Order <bdi>{task.orderId}</bdi></p>
        {pending && !stepConfirmed && <p>{confirmed ? progress[status] : "Checking whether processing started. Don’t submit another return."}</p>}
        {status === "filed" && task.returnId && <p>Return reference <bdi>{task.returnId}</bdi></p>}
        {status === "failed" && <p>{task.failure ? returnFailureMessages[task.failure] : "We couldn’t complete your return. Check the order details or contact store support."}</p>}
        {status === "outcome_unknown" && <p>We couldn’t confirm the outcome. Don’t submit this return again. Check its status here or contact store support.</p>}
        {status === "outcome_unknown" && task.failure === "service_error" && <p>{returnFailureMessages.service_error}</p>}
        {refund && <p>Refund pre-authorized only · {formatPrice(refund.amount, refund.currency)}</p>}
        {task.notification === "simulated" && <p className="text-muted-foreground">Notification simulated. No real email was sent.</p>}
        {issue === "refresh" && <p>{confirmed
          ? "We couldn’t refresh the status. Showing the last confirmed update."
          : "We couldn’t verify whether processing started. Check the status here without submitting another return."}</p>}
        {issue === "unavailable" && <p>This status is unavailable or has expired. Keep your order number and don’t submit another request.</p>}
      </div>
      {task.notice === "original_reason_retained" && (
        <p role="alert" className="mt-2 font-medium">The original reason was kept. Your new reason wasn’t applied.</p>
      )}
      {issue !== "unavailable" && (issue === "refresh" || status === "outcome_unknown") && (
        <button type="button" className="min-h-11 text-left underline underline-offset-4" onClick={() => void watcher.current?.refresh()}>
          Check status again
        </button>
      )}
    </section>
  );
}

export function SavedReturnCards({ references }: { references: Pick<ReturnTask, "actionId" | "orderId">[] }) {
  return references.map(reference => (
    <ReturnCard key={reference.actionId} referenceOnly initial={{ ...reference, status: "queued", message: "Restoring return status." }} />
  ));
}
