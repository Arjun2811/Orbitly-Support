import { useCallback, useEffect, useRef, useState } from "react";
import { API_URL, fetchSession, streamChat } from "../lib/api";
import type { AgentEvent, Channel, ChaosSettings, Customer, LlmCallTrace, StepEvent, TurnTrace, UiMessage } from "../types";

const SESSION_KEY = "orbitly.sessionId";
const newId = () => crypto.randomUUID();

function initialSessionId() {
  const existing = localStorage.getItem(SESSION_KEY);
  if (existing) return existing;
  const id = newId();
  localStorage.setItem(SESSION_KEY, id);
  return id;
}

export interface SendHandlers {
  onToken?: (t: string) => void;
  onReset?: (fullText: string) => void;
  onEnd?: (finalText: string, status: TurnTrace["status"] | "error") => void;
}

/**
 * Owns the conversation: one session id shared by chat and voice, the
 * streaming draft message, live step timeline, and per-turn traces.
 */
export function useAgent() {
  const [sessionId, setSessionId] = useState(initialSessionId);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [turns, setTurns] = useState<TurnTrace[]>([]);
  const [liveCalls, setLiveCalls] = useState<LlmCallTrace[]>([]);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  // Restore session (survives reloads; the server is the source of truth).
  useEffect(() => {
    let cancelled = false;
    fetchSession(sessionId).then((s) => {
      if (cancelled || !s) return;
      setMessages(
        s.transcript.map((t: any) => ({
          id: t.id,
          role: t.role,
          text: t.text,
          channel: t.channel,
          ts: t.ts,
          sources: t.sources,
          interrupted: t.interrupted,
          unverified: t.unverified,
          escalation: t.escalated ? { ticketId: "", reason: "" } : undefined,
        })),
      );
      setTurns(s.turns);
      setCustomer(s.customer);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  const patchDraft = (id: string, fn: (m: UiMessage) => UiMessage) => setMessages((ms) => ms.map((m) => (m.id === id ? fn(m) : m)));

  const send = useCallback(
    async (text: string, channel: Channel, chaos: Partial<ChaosSettings>, h: SendHandlers = {}) => {
      // A new message while a turn is streaming = interruption of the old turn.
      abortRef.current?.abort();
      const ctl = new AbortController();
      abortRef.current = ctl;

      const draftId = newId();
      setMessages((ms) => [
        ...ms,
        { id: newId(), role: "user", text, channel, ts: Date.now() },
        { id: draftId, role: "assistant", text: "", channel, ts: Date.now(), streaming: true, steps: [] },
      ]);
      setLiveCalls([]);
      setBusy(true);
      let final = "";
      let endStatus: TurnTrace["status"] | "error" = "completed";

      const onEvent = (e: AgentEvent) => {
        switch (e.type) {
          case "token":
            final += e.text;
            patchDraft(draftId, (m) => ({ ...m, text: m.text + e.text }));
            h.onToken?.(e.text);
            break;
          case "reset_text":
            final = e.text;
            patchDraft(draftId, (m) => ({ ...m, text: e.text }));
            h.onReset?.(e.text);
            break;
          case "step":
            patchDraft(draftId, (m) => ({ ...m, steps: upsert(m.steps ?? [], e.step) }));
            break;
          case "sources":
            patchDraft(draftId, (m) => ({ ...m, sources: e.sources }));
            break;
          case "escalation":
            patchDraft(draftId, (m) => ({ ...m, escalation: { ticketId: e.ticketId, reason: e.reason } }));
            break;
          case "guardrail":
            if (e.name === "grounding-verifier" && e.result === "warn") patchDraft(draftId, (m) => ({ ...m, unverified: true }));
            break;
          case "customer":
            setCustomer(e.customer);
            break;
          case "llm_call":
            setLiveCalls((c) => [...c, e.call]);
            break;
          case "turn_end":
            endStatus = e.trace.status;
            setTurns((t) => [...t.filter((x) => x.turnId !== e.trace.turnId), e.trace]);
            patchDraft(draftId, (m) => ({ ...m, text: e.finalText, status: e.trace.status, streaming: false, interrupted: e.trace.status === "interrupted" }));
            break;
          case "error":
            endStatus = "error";
            patchDraft(draftId, (m) => ({ ...m, error: e.message, streaming: false }));
            break;
        }
      };

      try {
        await streamChat({ sessionId, message: text, channel, chaos }, onEvent, ctl.signal);
      } catch (err) {
        if (ctl.signal.aborted) {
          endStatus = "interrupted";
          patchDraft(draftId, (m) => ({ ...m, streaming: false, interrupted: true, status: "interrupted" }));
        } else {
          endStatus = "error";
          patchDraft(draftId, (m) => ({
            ...m,
            streaming: false,
            error: `Can't reach the support service (${(err as Error).message}). Check your connection — your conversation is saved, so you can retry.`,
          }));
        }
      } finally {
        if (abortRef.current === ctl) {
          abortRef.current = null;
          setBusy(false);
        }
        // Mark any step still "running" as cancelled so the timeline never spins forever.
        patchDraft(draftId, (m) => ({ ...m, streaming: false, steps: (m.steps ?? []).map((s) => (s.status === "running" || s.status === "retrying" ? { ...s, status: "skipped" } : s)) }));
        h.onEnd?.(final, endStatus);
      }
    },
    [sessionId],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    fetch(`${API_URL}/api/session/${sessionId}`, { method: "DELETE" }).catch(() => {});
    const id = newId();
    localStorage.setItem(SESSION_KEY, id);
    setSessionId(id);
    setMessages([]);
    setTurns([]);
    setLiveCalls([]);
    setCustomer(null);
  }, [sessionId]);

  return { sessionId, messages, turns, liveCalls, customer, busy, send, stop, reset };
}

function upsert(steps: StepEvent[], s: StepEvent) {
  const i = steps.findIndex((x) => x.id === s.id);
  if (i === -1) return [...steps, s];
  const next = steps.slice();
  next[i] = { ...next[i], ...s };
  return next;
}
