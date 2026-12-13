"use client";

import { useMemo, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import type { ShoppingUIMessage } from "@/lib/agent";
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  type PromptInputMessage,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";

export function AgentChat() {
  const [input, setInput] = useState("");
  const submitting = useRef(false);
  const transport = useMemo(() => new DefaultChatTransport<ShoppingUIMessage>({ api: "/api/chat" }), []);
  const { messages, sendMessage, status, error, clearError, setMessages } = useChat<ShoppingUIMessage>({ transport });
  const busy = status === "submitted" || status === "streaming";

  const handleSubmit = async (message: PromptInputMessage) => {
    const text = message.text.trim();
    if (!text || busy || submitting.current) return;
    submitting.current = true;
    clearError();
    setInput("");
    try {
      await sendMessage({ text });
    } finally {
      submitting.current = false;
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <Conversation className="flex-1" aria-label="Shopping conversation">
        <ConversationContent>
          {messages.length === 0 && (
            <ConversationEmptyState
              title="Find something you’ll love"
              description={'Ask about our products. Try “Show me some products,” then ask a follow-up.'}
            />
          )}
          {messages.map(message => (
            <Message key={message.id} from={message.role}>
              <MessageContent>
                <span className="sr-only">{message.role === "user" ? "You" : "Shop assistant"}</span>
                {message.parts.map((part, index) => {
                  if (part.type === "text") {
                    return <MessageResponse key={`${message.id}-${index}`}>{part.text}</MessageResponse>;
                  }
                  if (part.type === "tool-searchProducts") {
                    let text = "Looking up products…";
                    if (part.state === "output-error" || part.state === "output-denied") {
                      text = "Products couldn’t be loaded. Please try again later.";
                    } else if (part.state === "output-available") {
                      text = part.output.error
                        ? "Products couldn’t be loaded. Please try again later."
                        : part.output.products.length === 0
                          ? "No products matched that search."
                          : `Found ${part.output.products.length} products in this selection.`;
                    }
                    return <p key={part.toolCallId} role="status" className="rounded-md border px-3 py-2 text-sm text-muted-foreground">{text}</p>;
                  }
                  return null;
                })}
              </MessageContent>
            </Message>
          ))}
          {busy && <p role="status" className="text-sm text-muted-foreground">{status === "submitted" ? "Finding an answer…" : "Replying…"}</p>}
          {error && (
            <div role="alert" className="space-y-2 text-sm">
              <p className="text-destructive">We couldn’t finish that response. Try another message or start a new chat.</p>
              <button type="button" className="underline underline-offset-4" onClick={() => {
                setMessages([]);
                clearError();
                setInput("");
              }}>Start a new chat</button>
            </div>
          )}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      <div className="border-t p-3">
        <PromptInput onSubmit={handleSubmit}>
          <PromptInputBody>
            <PromptInputTextarea
              aria-label="Message the shopping assistant"
              value={input}
              onChange={event => setInput(event.currentTarget.value)}
              placeholder="Ask about products"
              disabled={busy}
              maxLength={4000}
            />
          </PromptInputBody>
          <PromptInputFooter>
            <PromptInputTools />
            <PromptInputSubmit
              aria-label="Send message"
              status={status}
              disabled={busy || !input.trim()}
            />
          </PromptInputFooter>
        </PromptInput>
      </div>
    </div>
  );
}
