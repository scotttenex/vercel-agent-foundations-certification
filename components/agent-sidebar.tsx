"use client";

import { useEffect, useState } from "react";
import { createShoppingClient, type ShoppingView } from "@/lib/shopping-client";
import { AgentChat, ShoppingNotice } from "@/components/agent-chat";
import { ReturnStatusProvider, SavedReturnCards } from "@/components/shopping-return-result";
import {
  Sidebar,
  SidebarContent,
  SidebarHeader,
  useSidebar,
} from "@/components/ui/sidebar";

export function AgentSidebar() {
  const { isMobile, setOpenMobile } = useSidebar();
  const [view, setView] = useState<ShoppingView>({ phase: "restoring" });
  const [client] = useState(() => createShoppingClient(setView));

  useEffect(() => {
    // Skip Strict Mode's discarded mount before creating a cookie session.
    let mounted = true;
    queueMicrotask(() => { if (mounted) void client.restore(); });
    return () => {
      mounted = false;
      client.stop();
    };
  }, [client]);

  return (
    <Sidebar id="shopping-agent-panel" aria-label="Shopping assistant" side="right" collapsible="offcanvas">
      <SidebarHeader className="flex-row items-center justify-between px-4 pr-16 md:pr-4">
        <div className="py-1.5 text-sm font-semibold">Ship It Shop Agent</div>
        <button
          type="button"
          className="min-h-11 shrink-0 px-1 text-sm underline underline-offset-4 disabled:opacity-50"
          disabled={view.phase === "restoring" || view.phase === "resetting"}
          onClick={client.reset}
        >
          New chat
        </button>
      </SidebarHeader>
      <SidebarContent className="overflow-hidden p-0">
        <ReturnStatusProvider
          key={`${view.chat?.id ?? view.returnSessionId ?? "none"}:${view.phase === "resetting" || view.phase === "reset-error"}`}
          hasReferences={!!view.returnReferences?.length}
        >
        {view.chat && view.phase !== "expired" && view.phase !== "resetting" && view.phase !== "reset-error" ? (
          <AgentChat
            key={view.chat.id}
            chat={view.chat}
            phase={view.phase}
            pendingText={view.pendingText}
            interruptedAssistantIds={view.interruptedAssistantIds}
            returnReferences={view.returnReferences}
            onSend={client.send}
            onRetry={client.retry}
            onProductNavigate={() => { if (isMobile) setOpenMobile(false); }}
          />
        ) : (
          <div className="space-y-4 overflow-y-auto p-4">
            <ShoppingNotice phase={view.phase} onRetry={client.retry} />
            {(view.phase === "expired" || view.phase === "disconnected" || view.phase === "restoring") && <SavedReturnCards references={view.returnReferences ?? []} />}
          </div>
        )}
        </ReturnStatusProvider>
      </SidebarContent>
    </Sidebar>
  );
}
