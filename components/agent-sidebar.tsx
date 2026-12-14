"use client";

import { useEffect, useState } from "react";
import { Chat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import type { ShoppingUIMessage } from "@/lib/agent";
import { AgentChat } from "@/components/agent-chat";
import {
  Sidebar,
  SidebarContent,
  SidebarHeader,
  useSidebar,
} from "@/components/ui/sidebar";

export function AgentSidebar() {
  const { isMobile, setOpenMobile } = useSidebar();
  const [chat] = useState(() => new Chat<ShoppingUIMessage>({
    transport: new DefaultChatTransport({ api: "/api/chat" }),
  }));
  useEffect(() => () => { void chat.stop(); }, [chat]);

  return (
    <Sidebar side="right" collapsible="offcanvas">
      <SidebarHeader>
        <div className="px-2 py-1.5 text-sm font-semibold">
          Ship It Shop Agent
        </div>
      </SidebarHeader>
      <SidebarContent className="overflow-hidden p-0">
        <AgentChat chat={chat} onProductNavigate={() => { if (isMobile) setOpenMobile(false); }} />
      </SidebarContent>
    </Sidebar>
  );
}
