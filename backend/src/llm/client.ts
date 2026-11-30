import Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import { config, PRICING } from "../config.js";
import type { ChaosSettings, Emit, LlmCallTrace } from "../types.js";

/**
 * SDK-level retries are OFF on purpose: we run the retry/fallback ladder
 * ourselves so every attempt, backoff and model switch is visible in the UI
 * step timeline and the observability drawer.
 */
export const anthropic = new Anthropic({ maxRetries: 0, timeout: config.llmTimeoutMs });

export class LlmUnavailableError extends Error {
  constructor(public reason: string) {
    super(reason);
  }
}

/** Synthetic upstream failure from the chaos panel. */
class SimulatedFailure extends Error {
  constructor(public kind: "timeout" | "rate_limit" | "overloaded" | "outage") {
    super(`simulated ${kind}`);
  }
}

export function isAbort(err: unknown, signal?: AbortSignal) {
  return err instanceof Anthropic.APIUserAbortError || signal?.aborted === true || (err as Error)?.name === "AbortError";
}

function classify(err: unknown): { retryable: boolean; label: string; retryAfterMs?: number } {
  if (err instanceof SimulatedFailure) {
    return { retryable: true, label: err.kind === "rate_limit" ? "rate limited (429)" : err.kind === "overloaded" ? "overloaded (529)" : err.kind === "timeout" ? "timed out" : "upstream outage (503)" };
  }
  // Most specific first; APIConnectionTimeoutError ⊂ APIConnectionError ⊂ APIError.
  if (err instanceof Anthropic.APIConnectionTimeoutError) return { retryable: true, label: "timed out" };
  if (err instanceof Anthropic.APIConnectionError) return { retryable: true, label: "connection error" };
  if (err instanceof Anthropic.RateLimitError) {
    const ra = Number(err.headers?.get?.("retry-after"));
    return { retryable: true, label: "rate limited (429)", retryAfterMs: Number.isFinite(ra) ? ra * 1000 : undefined };
  }
  if (err instanceof Anthropic.InternalServerError) return { retryable: true, label: `server error (${err.status})` };
  if (err instanceof Anthropic.AuthenticationError) return { retryable: false, label: "authentication failed — check ANTHROPIC_API_KEY" };
  if (err instanceof Anthropic.APIError) return { retryable: false, label: `API error ${err.status}: ${err.message}` };
  return { retryable: false, label: (err as Error)?.message ?? String(err) };
}

export function costOf(model: string, u: { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }) {
  const p = PRICING[model] ?? PRICING[config.primaryModel] ?? PRICING["claude-sonnet-5-5"];
  return (
    ((u.input_tokens ?? 0) * p.input + (u.output_tokens ?? 0) * p.output + (u.cache_read_input_tokens ?? 0) * p.cacheRead + (u.cache_creation_input_tokens ?? 0) * p.cacheWrite) /
    1_000_000
  );
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res, rej) => {
    const t = setTimeout(res, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), rej(Object.assign(new Error("aborted"), { name: "AbortError" }))), { once: true });
  });

export interface LadderOpts {
  purpose: LlmCallTrace["purpose"];
  /** Model ladder, e.g. [sonnet, haiku]: each gets 1 + llmMaxRetries attempts. */
  models: string[];
  signal?: AbortSignal;
  emit?: Emit;
  /** One-shot injected failure, consumed on first attempt. */
  chaos?: { pending: ChaosSettings["llmFailure"] };
  stepId?: string;
  label?: string;
}

/**
 * Runs `attempt(model)` through a retry → model-fallback ladder.
 * Retryable: 429 / 5xx / 529 / timeouts / connection drops.
 * Non-retryable (400/401/403) fail fast.
 */
export async function withLadder<T>(opts: LadderOpts, attempt: (model: string, attemptNo: number) => Promise<T>): Promise<{ value: T; model: string; attempts: number; fallbackFrom?: string }> {
  let attempts = 0;
  let lastLabel = "unknown error";
  for (let mi = 0; mi < opts.models.length; mi++) {
    const model = opts.models[mi];
    if (mi > 0) {
      opts.emit?.({
        type: "step",
        step: { id: opts.stepId ?? randomUUID(), kind: "llm", label: opts.label ?? "Model call", status: "retrying", detail: `Falling back to ${model} after: ${lastLabel}` },
      });
    }
    for (let i = 0; i <= config.llmMaxRetries; i++) {
      attempts++;
      try {
        const injected = opts.chaos?.pending;
        if (injected && injected !== "none") {
          // "outage" persists across the whole ladder; others are one-shot.
          if (injected !== "outage") opts.chaos!.pending = "none";
          if (injected === "timeout") await sleep(Math.min(2500, config.llmTimeoutMs), opts.signal);
          throw new SimulatedFailure(injected);
        }
        const value = await attempt(model, attempts);
        return { value, model, attempts, fallbackFrom: mi > 0 ? opts.models[0] : undefined };
      } catch (err) {
        if (isAbort(err, opts.signal)) throw err;
        const c = classify(err);
        lastLabel = c.label;
        if (!c.retryable) throw new LlmUnavailableError(c.label);
        if (i < config.llmMaxRetries) {
          const backoff = c.retryAfterMs ?? Math.min(4000, 400 * 2 ** i + Math.random() * 250);
          opts.emit?.({
            type: "step",
            step: {
              id: opts.stepId ?? randomUUID(),
              kind: "llm",
              label: opts.label ?? "Model call",
              status: "retrying",
              detail: `${model}: ${c.label} — retry ${i + 1}/${config.llmMaxRetries} in ${(backoff / 1000).toFixed(1)}s`,
            },
          });
          await sleep(backoff, opts.signal);
        }
      }
    }
  }
  throw new LlmUnavailableError(lastLabel);
}
