import { returnTaskSchema, type ReturnTask } from "@/lib/return-contract";

export type ReturnView = {
  task: ReturnTask;
  issue?: "refresh" | "unavailable";
};

export function isReturnTerminal({ status }: ReturnTask) {
  return status === "filed" || status === "failed" || status === "outcome_unknown";
}

const receiptProgress = {
  queued: 0, looking_up: 1, notifying: 2, authorizing: 3, filing: 4,
  outcome_unknown: 5, filed: 6, failed: 6,
} satisfies Record<ReturnTask["status"], number>;

// Tool outputs may be replayed history, including getReturnStatus outputs.
// Only a successful status refresh can resolve cached uncertainty to progress.
export function selectReturnReceipt(receipt: ReturnTask, saved?: ReturnTask): ReturnTask {
  let task = receipt;
  if (saved?.actionId === receipt.actionId && saved.orderId === receipt.orderId) {
    const selected = receiptProgress[receipt.status] > receiptProgress[saved.status] ? receipt : saved;
    const refund = selected.refund ?? saved.refund ?? receipt.refund;
    const notification = selected.notification ?? saved.notification ?? receipt.notification;
    task = {
      ...selected,
      ...(refund ? { refund } : {}),
      ...(notification ? { notification } : {}),
    };
  }
  return selectReturnView({ task }).task;
}

// A successful status read can confirm an unknown outcome. Failed reads and
// delayed progress cannot erase cached definitive evidence.
export function selectReturnView(view: ReturnView, saved?: ReturnTask): ReturnView {
  const incoming = view.task;
  const task = saved?.actionId === incoming.actionId && saved.orderId === incoming.orderId &&
    (view.issue || saved.status === "filed" || saved.status === "failed") ? saved : incoming;
  const { notice: _notice, admission: _admission, ...snapshot } = task;
  const definitive = snapshot.status === "filed" || snapshot.status === "failed";
  return {
    task: snapshot,
    ...(view.issue && (!definitive || view.issue === "unavailable") ? { issue: view.issue } : {}),
  };
}

async function readStatus(task: ReturnTask, signal: AbortSignal): Promise<ReturnView> {
  const response = await fetch(`/api/chat/returns/${encodeURIComponent(task.actionId)}`, {
    method: "GET", cache: "no-store", signal,
  });
  if (response.status === 404 || response.status === 410) return { task, issue: "unavailable" };
  if (!response.ok) return { task, issue: "refresh" };

  const result = returnTaskSchema.safeParse(await response.json());
  if (!result.success || result.data.actionId !== task.actionId || result.data.orderId !== task.orderId) {
    return { task, issue: "refresh" };
  }
  // Multiple receipts can share an action, but only the conflicting receipt carries a notice.
  const { notice: _notice, admission: _admission, ...status } = result.data;
  return { task: task.notice ? { ...status, notice: task.notice } : status };
}

// A restored tool result is a receipt. Only this card's local view advances.
export function watchReturnStatus(card: HTMLElement, initial: ReturnTask, publish: (view: ReturnView) => void) {
  let task = initial;
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let observer: IntersectionObserver | undefined;
  let inView = false;
  let stopped = initial.status === "filed" || initial.status === "failed";
  // Unknown writes can still be confirmed by their original dispatcher. Read
  // once on restoration, then require an explicit check instead of polling.
  let automatic = !stopped;

  function pause() {
    clearTimeout(timer);
    timer = undefined;
    request?.abort();
    request = undefined;
  }

  function stop() {
    stopped = true;
    pause();
    observer?.disconnect();
    document.removeEventListener("visibilitychange", syncVisibility);
  }

  async function refresh(manual = false) {
    if (stopped || (!manual && !automatic) || !inView || document.hidden || request) return;
    clearTimeout(timer);
    const current = new AbortController();
    request = current;
    timer = setTimeout(() => current.abort(), 8000);
    let view: ReturnView;
    try {
      view = await readStatus(task, current.signal);
    } catch {
      view = { task, issue: "refresh" };
    }

    // A hidden or unmounted card may already have discarded this request.
    if (request !== current) return;
    clearTimeout(timer);
    request = undefined;
    if (current.signal.aborted) view = { task, issue: "refresh" };
    task = view.task;
    publish(view);
    if (stopped) return;
    if (view.issue === "unavailable" || task.status === "filed" || task.status === "failed") return stop();
    automatic = !isReturnTerminal(task);
    if (automatic) timer = setTimeout(() => void refresh(), view.issue ? 5000 : 2000);
  }

  function syncVisibility() {
    if (!inView || document.hidden) pause();
    else if (automatic && !timer) void refresh();
  }

  if (!stopped) {
    document.addEventListener("visibilitychange", syncVisibility);
    // The desktop sidebar stays mounted when it slides off screen.
    if (typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(entries => {
        inView = entries[entries.length - 1].intersectionRatio >= 0.01;
        syncVisibility();
      }, { threshold: 0.01 });
      observer.observe(card);
    } else {
      inView = true;
      syncVisibility();
    }
  }
  return { stop, refresh: () => refresh(true) };
}
