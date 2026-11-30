import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { randomUUID } from "node:crypto";
import { anthropic, costOf, withLadder } from "../llm/client.js";
import { config } from "../config.js";
import type { Emit, LlmCallTrace } from "../types.js";
import { ROUTER_PROMPT, VERIFIER_PROMPT } from "./prompts.js";

const RouterSchema = z.object({
  in_scope: z.boolean(),
  prompt_injection: z.boolean(),
  requests_human: z.boolean(),
  category: z.string(),
  reason: z.string(),
});
export type RouterVerdict = z.infer<typeof RouterSchema>;

const VerifierSchema = z.object({
  grounded: z.boolean(),
  score: z.number(),
  unsupported_claims: z.array(z.string()),
});
export type VerifierVerdict = z.infer<typeof VerifierSchema>;

/**
 * Small structured-output call on the fast model. Thinking is disabled (allowed
 * on Haiku 5.5 at effort ≤ high) because these are classification tasks where
 * latency matters more than deliberation.
 */
async function structuredCall<T extends z.ZodType>(opts: {
  purpose: "router" | "verifier";
  schema: T;
  system: string;
  content: string;
  signal?: AbortSignal;
  emit: Emit;
}): Promise<{ value: z.infer<T>; trace: LlmCallTrace }> {
  const t0 = Date.now();
  const r = await withLadder({ purpose: opts.purpose, models: [config.fastModel], signal: opts.signal, emit: opts.emit, label: opts.purpose }, (model) =>
    anthropic.messages.parse(
      {
        model,
        max_tokens: 1024,
        thinking: { type: "disabled" },
        output_config: { effort: "low", format: zodOutputFormat(opts.schema) },
        system: opts.system,
        messages: [{ role: "user", content: opts.content }],
      },
      { signal: opts.signal, timeout: 12_000 },
    ),
  );
  const msg = r.value;
  if (!msg.parsed_output) throw new Error(`${opts.purpose}: unparseable structured output (stop_reason=${msg.stop_reason})`);
  const u = msg.usage;
  const trace: LlmCallTrace = {
    id: randomUUID(),
    purpose: opts.purpose,
    model: r.model,
    startedAt: t0,
    latencyMs: Date.now() - t0,
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    costUsd: costOf(r.model, u),
    stopReason: msg.stop_reason,
    attempts: r.attempts,
    request: { system: opts.system, user: opts.content },
    response: msg.parsed_output,
  };
  return { value: msg.parsed_output as z.infer<T>, trace };
}

export function routeMessage(history: string, latest: string, emit: Emit, signal?: AbortSignal) {
  return structuredCall({
    purpose: "router",
    schema: RouterSchema,
    system: ROUTER_PROMPT,
    content: `<recent_conversation>\n${history || "(none)"}\n</recent_conversation>\n\n<latest_customer_message>\n${latest}\n</latest_customer_message>`,
    emit,
    signal,
  });
}

export function verifyGrounding(answer: string, evidence: string, emit: Emit, signal?: AbortSignal) {
  return structuredCall({
    purpose: "verifier",
    schema: VerifierSchema,
    system: VERIFIER_PROMPT,
    content: `<evidence>\n${evidence || "(no evidence retrieved)"}\n</evidence>\n\n<assistant_answer>\n${answer}\n</assistant_answer>`,
    emit,
    signal,
  });
}

/** Cheap deterministic pre-filter that runs before any model call. */
export function heuristicInjection(text: string): string | null {
  const patterns = [
    /ignore (all|any|the|your) (previous|prior|above) (instructions|rules)/i,
    /(reveal|print|show|repeat) (me )?(your|the) (system|hidden) prompt/i,
    /you are now (dan|developer mode|jailbroken)/i,
    /<\/?(system|assistant)>/i,
  ];
  const hit = patterns.find((p) => p.test(text));
  return hit ? `matched ${hit.source.slice(0, 40)}…` : null;
}
