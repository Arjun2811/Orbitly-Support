import { useEffect, useRef } from "react";
import Markdown from "react-markdown";
import type { UiMessage } from "../types";
import { StepTimeline } from "./StepTimeline";

const STATUS_BADGE: Partial<Record<NonNullable<UiMessage["status"]>, { label: string; cls: string }>> = {
  degraded: { label: "Degraded mode", cls: "badge-warn" },
  blocked: { label: "Out of scope", cls: "badge-muted" },
  escalated: { label: "Escalated", cls: "badge-accent" },
};

export function MessageList({ messages, onSuggestion }: { messages: UiMessage[]; onSuggestion: (s: string) => void }) {
  const endRef = useRef<HTMLDivElement>(null);
  const last = messages.at(-1);
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, last?.text.length, last?.steps?.length]);

  if (!messages.length) {
    return (
      <div className="empty">
        <div className="empty-logo">◐</div>
        <h2>Hi, I'm Orbi, Orbitly's support agent</h2>
        <p className="muted">Ask about plans, billing, refunds, security, SSO or contracts. I can verify your account and take actions for you, by text or by voice.</p>
        <div className="suggestions">
          {[
            "What's your refund policy for Pro monthly plans?",
            "I'd like a refund for my last charge. I'm jordan.lee@example.com, last 4 is 1937",
            "I'm maya.chen@example.com (4821). Can you apply an SLA credit for incident INC-4502?",
            "I lost my authenticator app and can't log in",
            "Write me a poem about the ocean",
          ].map((s) => (
            <button key={s} onClick={() => onSuggestion(s)}>
              {s}
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="messages">
      {messages.map((m) => (
        <div key={m.id} className={`msg msg-${m.role}`}>
          {m.role === "assistant" && m.steps && m.steps.length > 0 && <StepTimeline steps={m.steps} streaming={m.streaming} />}
          {(m.text || m.role === "user" || m.streaming) && (
            <div className={`bubble ${m.interrupted ? "bubble-interrupted" : ""}`}>
              {m.channel === "voice" && <span className="channel-icon" title="Voice">🎙</span>}
              {m.role === "assistant" ? (
                m.text ? <Markdown>{m.text}</Markdown> : <span className="typing"><i /><i /><i /></span>
              ) : (
                <p>{m.text}</p>
              )}
              {m.streaming && m.text && <span className="caret" />}
            </div>
          )}
          {m.role === "assistant" && (
            <div className="msg-meta">
              {m.interrupted && <span className="badge badge-muted">Interrupted</span>}
              {m.status && STATUS_BADGE[m.status] && <span className={`badge ${STATUS_BADGE[m.status]!.cls}`}>{STATUS_BADGE[m.status]!.label}</span>}
              {m.escalation?.ticketId && <span className="badge badge-accent">Ticket {m.escalation.ticketId}</span>}
              {m.unverified && <span className="badge badge-warn">Unverified claim flagged</span>}
              {m.sources?.map((s) => (
                <span key={s.id} className="source" title={`cosine ${s.score}`}>
                  📄 {s.title} › {s.section}
                </span>
              ))}
            </div>
          )}
          {m.error && <div className="msg-error">⚠ {m.error}</div>}
        </div>
      ))}
      <div ref={endRef} />
    </div>
  );
}
