import express from "express";
import cors from "cors";
import { z } from "zod";
import { config } from "./config.js";
import { runTurn } from "./agent/orchestrator.js";
import { retriever } from "./rag/retriever.js";
import { warmEmbedder } from "./rag/embedder.js";
import { deleteSession, getOrCreateSession, getSession, publicSession, withSessionLock } from "./session/store.js";
import type { AgentEvent } from "./types.js";

const app = express();
app.disable("x-powered-by");
app.use(
  cors({
    origin: (origin, cb) => cb(null, !origin || config.corsOrigins.includes("*") || config.corsOrigins.includes(origin)),
  }),
);
app.use(express.json({ limit: "64kb" }));

const ChatBody = z.object({
  sessionId: z.string().max(64).optional(),
  message: z.string().trim().min(1).max(4000),
  channel: z.enum(["chat", "voice"]).default("chat"),
  chaos: z
    .object({
      toolFailureRate: z.number().min(0).max(1).optional(),
      breakTool: z.string().optional(),
      llmFailure: z.enum(["none", "timeout", "rate_limit", "overloaded", "outage"]).optional(),
    })
    .default({}),
});

/**
 * POST /api/chat → text/event-stream.
 * One SSE stream per turn. Closing the request (fetch AbortController on the
 * client — the stop button or a voice barge-in) aborts the model stream
 * server-side, and the turn is persisted as "interrupted".
 */
app.post("/api/chat", async (req, res) => {
  const parsed = ChatBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  const { sessionId, message, channel, chaos } = parsed.data;
  const session = getOrCreateSession(sessionId);

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });
  const send = (e: AgentEvent) => {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(e)}\n\n`);
  };
  const heartbeat = setInterval(() => !res.writableEnded && res.write(": ping\n\n"), 15_000);

  try {
    // Serialize turns per session so a barge-in turn waits for the interrupted one to persist.
    await withSessionLock(session, () => runTurn({ session, userText: message, channel, chaos, emit: send, signal: abort.signal }));
  } catch (err) {
    console.error("[chat] unhandled", err);
    send({ type: "error", message: "Something went wrong on our side. Please try again.", recoverable: true });
  } finally {
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  }
});

app.get("/api/session/:id", (req, res) => {
  const s = getSession(req.params.id);
  if (!s) return res.status(404).json({ error: "not_found" });
  res.json(publicSession(s));
});

app.delete("/api/session/:id", (req, res) => {
  deleteSession(req.params.id);
  res.status(204).end();
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    llmConfigured: !!process.env.ANTHROPIC_API_KEY,
    models: { primary: config.primaryModel, fast: config.fastModel },
    rag: { store: retriever.storeKind, chunks: retriever.chunkCount, minConfidence: config.ragMinConfidence, highConfidence: config.ragHighConfidence },
  });
});

/** Demo personas for the UI's "test accounts" helper. */
app.get("/api/demo-accounts", (_req, res) => {
  res.json([
    { name: "Maya Chen", email: "maya.chen@example.com", last4: "4821", note: "Enterprise · active contract" },
    { name: "Jordan Lee", email: "jordan.lee@example.com", last4: "1937", note: "Pro monthly · refund-eligible" },
    { name: "Sam Patel", email: "sam.patel@example.com", last4: "5550", note: "Pro annual · past due" },
    { name: "Alex Rivera", email: "alex.rivera@example.com", last4: "0042", note: "Free plan" },
    { name: "Priya Nair", email: "priya.nair@example.com", last4: "7713", note: "Enterprise · contract expired" },
  ]);
});

app.listen(config.port, () => {
  console.log(`[server] listening on :${config.port} (primary=${config.primaryModel}, fast=${config.fastModel})`);
  if (!process.env.ANTHROPIC_API_KEY) console.warn("[server] ANTHROPIC_API_KEY is not set — every turn will run in degraded mode.");
  // Warm the embedder and ingest the KB in the background so the first query is fast.
  Promise.all([warmEmbedder(), retriever.init()]).catch((e) => console.error("[rag] init failed", e));
});
