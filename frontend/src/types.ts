// Mirrors backend/src/types.ts (the SSE contract).
export type Channel = "chat" | "voice";

export interface StepEvent {
  id: string;
  kind: "guardrail" | "llm" | "tool" | "retrieval" | "system";
  label: string;
  status: "running" | "retrying" | "done" | "error" | "skipped";
  detail?: string;
  ms?: number;
  /** ms offset from turn start when the step first appeared (set server-side). */
  at?: number;
  data?: unknown;
}

export interface LlmCallTrace {
  id: string;
  purpose: "router" | "agent" | "verifier";
  model: string;
  iteration?: number;
  startedAt: number;
  ttftMs?: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  stopReason?: string | null;
  attempts: number;
  error?: string;
  fallbackFrom?: string;
  thinkingSummary?: string;
  request?: any;
  response?: any;
}

export interface RetrievalTrace {
  query: string;
  tier?: string;
  confidence: number;
  confidenceBand: "high" | "medium" | "low";
  latencyMs: number;
  store: string;
  hits: { id: string; title: string; section: string; dense: number; bm25: number; fused: number; body: string }[];
}

export interface TurnTrace {
  turnId: string;
  channel: Channel;
  userText: string;
  startedAt: number;
  endedAt?: number;
  ttftMs?: number;
  status: "running" | "completed" | "interrupted" | "degraded" | "escalated" | "blocked";
  steps: StepEvent[];
  llmCalls: LlmCallTrace[];
  retrievals: RetrievalTrace[];
  guardrails: { name: string; result: string; detail?: string }[];
  totals: { inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number };
}

export interface Source {
  id: string;
  title: string;
  section: string;
  score: number;
}

export interface Customer {
  name: string;
  tier: "free" | "pro" | "enterprise";
  contractStatus: string;
}

export type AgentEvent =
  | { type: "turn_start"; turnId: string; sessionId: string; channel: Channel }
  | { type: "step"; step: StepEvent }
  | { type: "token"; text: string }
  | { type: "reset_text"; text: string }
  | { type: "sources"; sources: Source[] }
  | { type: "llm_call"; call: LlmCallTrace }
  | { type: "guardrail"; name: string; result: "pass" | "warn" | "block"; detail?: string }
  | { type: "escalation"; ticketId: string; reason: string }
  | { type: "customer"; customer: Customer | null }
  | { type: "turn_end"; trace: TurnTrace; finalText: string }
  | { type: "error"; message: string; recoverable: boolean };

export interface ChaosSettings {
  toolFailureRate: number;
  breakTool: string;
  llmFailure: "none" | "timeout" | "rate_limit" | "overloaded" | "outage";
}

export interface UiMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  channel: Channel;
  ts: number;
  streaming?: boolean;
  steps?: StepEvent[];
  sources?: Source[];
  status?: TurnTrace["status"];
  escalation?: { ticketId: string; reason: string };
  unverified?: boolean;
  interrupted?: boolean;
  error?: string;
}
