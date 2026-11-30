import "dotenv/config";

function num(name: string, fallback: number): number {
  const v = process.env[name];
  const n = v === undefined || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  port: num("PORT", 8787),
  corsOrigins: (process.env.CORS_ORIGINS ?? "http://localhost:5173")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),

  // LLM
  primaryModel: process.env.PRIMARY_MODEL ?? "claude-sonnet-5-5",
  // Cheaper model used for the scope router, grounding verifier, and as the
  // degraded-mode fallback when the primary model is rate-limited / overloaded.
  fastModel: process.env.FAST_MODEL ?? "claude-haiku-5-5",
  agentEffort: (process.env.AGENT_EFFORT ?? "medium") as "low" | "medium" | "high",
  llmTimeoutMs: num("LLM_TIMEOUT_MS", 45_000),
  llmMaxRetries: num("LLM_MAX_RETRIES", 2),
  maxAgentIterations: num("MAX_AGENT_ITERATIONS", 8),
  enableRefusalFallback: (process.env.ENABLE_REFUSAL_FALLBACK ?? "true") === "true",

  // RAG
  qdrantUrl: process.env.QDRANT_URL || "",
  qdrantApiKey: process.env.QDRANT_API_KEY || undefined,
  qdrantCollection: process.env.QDRANT_COLLECTION ?? "orbitly_policies",
  embeddingModel: process.env.EMBEDDING_MODEL ?? "Xenova/bge-small-en-v1.5",
  // Confidence thresholds on the top dense cosine similarity (bge-small, normalized).
  ragHighConfidence: num("RAG_HIGH_CONFIDENCE", 0.78),
  ragMinConfidence: num("RAG_MIN_CONFIDENCE", 0.62),
  ragTopK: num("RAG_TOP_K", 5),

  // Tools
  toolTimeoutMs: num("TOOL_TIMEOUT_MS", 4_000),
  toolMaxRetries: num("TOOL_MAX_RETRIES", 2),

  sessionTtlMs: num("SESSION_TTL_MS", 1000 * 60 * 60 * 6),
};

// USD per 1M tokens. Cache reads/writes are priced as multiples of base input.
export const PRICING: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  "claude-sonnet-5-5": { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-opus-5-5": { input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 5.0 },
};
