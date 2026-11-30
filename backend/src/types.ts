import type Anthropic from "@anthropic-ai/sdk";

export type Channel = "chat" | "voice";
export type Tier = "free" | "pro" | "enterprise";

export type MessageParam = Anthropic.Beta.BetaMessageParam;

/** Fault injection knobs, set from the UI's "chaos" panel per request. */
export interface ChaosSettings {
  /** Probability [0,1] that any mock tool call fails transiently. */
  toolFailureRate?: number;
  /** Force this tool to fail every attempt (tests exhausted retries). */
  breakTool?: string;
  /** Inject one upstream LLM failure on the first agent call of the turn. */
  llmFailure?: "none" | "timeout" | "rate_limit" | "overloaded" | "outage";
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
  request?: unknown; // prompt trace (system, messages, tool names)
  response?: unknown;
}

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
  retrievals: unknown[];
  guardrails: { name: string; result: string; detail?: string }[];
  totals: { inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number };
}

/** Everything the server streams to the client over SSE. */
export type AgentEvent =
  | { type: "turn_start"; turnId: string; sessionId: string; channel: Channel }
  | { type: "step"; step: StepEvent }
  | { type: "token"; text: string }
  | { type: "reset_text"; text: string }
  | { type: "sources"; sources: { id: string; title: string; section: string; score: number }[] }
  | { type: "llm_call"; call: LlmCallTrace }
  | { type: "guardrail"; name: string; result: "pass" | "warn" | "block"; detail?: string }
  | { type: "escalation"; ticketId: string; reason: string }
  | { type: "customer"; customer: { name: string; tier: Tier; contractStatus: string } | null }
  | { type: "turn_end"; trace: TurnTrace; finalText: string }
  | { type: "error"; message: string; recoverable: boolean };

export type Emit = (e: AgentEvent) => void;
