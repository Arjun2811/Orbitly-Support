import type Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import { config } from "../config.js";
import { anthropic, costOf, isAbort, LlmUnavailableError, withLadder } from "../llm/client.js";
import { retriever, type RetrievalResult } from "../rag/retriever.js";
import type { Session } from "../session/store.js";
import type { Channel, ChaosSettings, Emit, LlmCallTrace, MessageParam, StepEvent, TurnTrace } from "../types.js";
import { heuristicInjection, routeMessage, type RouterVerdict } from "./guardrails.js";
import { verifyGrounding } from "./guardrails.js";
import { CHAT_NOTE, SYSTEM_PROMPT, VOICE_NOTE } from "./prompts.js";
import { runTool, TOOL_DEFS } from "./tools.js";

type ContentBlock = Anthropic.Beta.BetaContentBlock;

interface TurnArgs {
  session: Session;
  userText: string;
  channel: Channel;
  chaos: ChaosSettings;
  emit: Emit;
  signal: AbortSignal; // aborted when the client disconnects (barge-in / stop button)
}

class GuardrailBlock extends Error {}

/**
 * One customer turn as an explicit state machine:
 *
 *   INTAKE → GATE(heuristic) → [ROUTER ‖ AGENT_LOOP] → VERIFY → RESPOND
 *                    │                 │        │            │
 *                    └─ BLOCKED ◄──────┘        │            └─ (unsupported) ESCALATE
 *                                   DEGRADED ◄──┘ (LLM down after retries + fallback model)
 *                                INTERRUPTED ◄─── (client abort at any point)
 *
 * The router runs in parallel with the first agent call to keep latency low,
 * but nothing leaves the server (tokens) and nothing touches a system of record
 * (tool side effects) until the router has passed the message.
 */
export async function runTurn({ session: s, userText, channel, chaos, emit, signal }: TurnArgs) {
  const turnId = randomUUID();
  const trace: TurnTrace = {
    turnId,
    channel,
    userText,
    startedAt: Date.now(),
    status: "running",
    steps: [],
    llmCalls: [],
    retrievals: [],
    guardrails: [],
    totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 },
  };
  s.turns.push(trace);

  // Every event also lands in the turn trace for the observability drawer / session restore.
  const out: Emit = (e) => {
    if (e.type === "step") {
      if (!trace.steps.some((x) => x.id === e.step.id)) e.step.at = Date.now() - trace.startedAt;
      upsertStep(trace.steps, e.step);
    }
    if (e.type === "llm_call") {
      trace.llmCalls.push(e.call);
      trace.totals.inputTokens += e.call.inputTokens;
      trace.totals.outputTokens += e.call.outputTokens;
      trace.totals.cacheReadTokens += e.call.cacheReadTokens;
      trace.totals.costUsd += e.call.costUsd;
    }
    if (e.type === "guardrail") trace.guardrails.push({ name: e.name, result: e.result, detail: e.detail });
    if (e.type === "token" && trace.ttftMs === undefined) trace.ttftMs = Date.now() - trace.startedAt;
    emit(e);
  };

  out({ type: "turn_start", turnId, sessionId: s.id, channel });

  // ── INTAKE ──
  s.transcript.push({ id: randomUUID(), role: "user", text: userText, channel, ts: Date.now() });
  s.messages.push({ role: "user", content: userText });
  const notes = [...s.pendingNotes];
  s.pendingNotes = [];
  if (s.lastChannel !== channel && (channel === "voice" || s.lastChannel === "voice")) notes.push(channel === "voice" ? VOICE_NOTE : CHAT_NOTE);
  s.lastChannel = channel;
  if (notes.length) s.messages.push({ role: "system", content: notes.join("\n\n") });
  const baseLen = s.messages.length; // history up to and including this turn's input

  let finalText = "";
  const sources = new Map<string, { id: string; title: string; section: string; score: number }>();
  const turnRetrievals: RetrievalResult[] = [];
  const toolEvidence: string[] = [];
  let escalated: { ticketId: string; reason: string } | null = null;
  let unverified = false;

  const finish = (status: TurnTrace["status"], opts: { interrupted?: boolean } = {}) => {
    trace.status = escalated && status === "completed" ? "escalated" : status;
    trace.endedAt = Date.now();
    s.recentEvidence = [...s.recentEvidence, toolEvidence.concat(turnRetrievals.flatMap((r) => r.hits.map((h) => `[${h.title} › ${h.section}] ${h.body}`)))].slice(-3);
    s.transcript.push({
      id: randomUUID(),
      role: "assistant",
      text: finalText,
      channel,
      ts: Date.now(),
      interrupted: opts.interrupted,
      escalated: !!escalated,
      unverified,
      sources: [...sources.values()],
    });
    out({ type: "turn_end", trace, finalText });
  };

  const say = (text: string) => {
    finalText += text;
    out({ type: "token", text });
  };

  // ── GATE 0: deterministic pre-filter (free, instant) ──
  const heur = heuristicInjection(userText);
  if (heur) {
    out({ type: "guardrail", name: "injection-heuristic", result: "block", detail: heur });
    out({ type: "step", step: { id: "gate-heuristic", kind: "guardrail", label: "Safety pre-filter", status: "error", detail: "Prompt-injection pattern detected" } });
    say(blockedReply(channel, true));
    sealHistory(s, finalText, "blocked");
    finish("blocked");
    return;
  }

  // ── GATE 1: LLM scope/safety router, in parallel with the agent ──
  const agentCtl = new AbortController();
  const onClientAbort = () => agentCtl.abort();
  signal.addEventListener("abort", onClientAbort, { once: true });

  type GateState = "pending" | "pass" | "block";
  let gate = "pending" as GateState;
  let held = ""; // tokens produced before the gate resolved
  let routerVerdict: RouterVerdict | null = null;
  out({ type: "step", step: { id: "gate-router", kind: "guardrail", label: "Scope & safety check", status: "running", detail: config.fastModel } });
  const routerStart = Date.now();
  const recent = s.transcript
    .slice(-5, -1)
    .map((t) => `${t.role}: ${t.text.slice(0, 300)}`)
    .join("\n");

  const gateDone = routeMessage(recent, userText, out, signal)
    .then(({ value, trace: call }) => {
      routerVerdict = value;
      out({ type: "llm_call", call });
      const block = !value.in_scope || value.prompt_injection;
      out({
        type: "guardrail",
        name: "scope-router",
        result: block ? "block" : "pass",
        detail: `${value.category}${value.prompt_injection ? " · injection" : ""}${value.requests_human ? " · wants human" : ""} — ${value.reason}`,
      });
      out({
        type: "step",
        step: { id: "gate-router", kind: "guardrail", label: "Scope & safety check", status: block ? "error" : "done", detail: block ? `Blocked: ${value.reason}` : `In scope · ${value.category}`, ms: Date.now() - routerStart },
      });
      return block;
    })
    .catch((err) => {
      if (isAbort(err, signal)) return false;
      // Fail OPEN: the main agent's own scope rules still apply, and the verifier still runs.
      out({ type: "guardrail", name: "scope-router", result: "warn", detail: `router unavailable (${(err as Error).message}); failing open` });
      out({ type: "step", step: { id: "gate-router", kind: "guardrail", label: "Scope & safety check", status: "skipped", detail: "Router unavailable — relying on agent rules", ms: Date.now() - routerStart } });
      return false;
    })
    .then((block) => {
      gate = block ? "block" : "pass";
      if (block) agentCtl.abort();
      else if (held) {
        out({ type: "token", text: held });
        held = "";
      }
    });

  const pushText = (t: string) => {
    finalText += t;
    if (gate === "pass") out({ type: "token", text: t });
    else held += t;
  };
  const rollbackText = (t: string) => {
    finalText = finalText.slice(0, finalText.length - t.length);
    if (held.endsWith(t)) held = held.slice(0, held.length - t.length);
    else out({ type: "reset_text", text: finalText });
  };

  const toolCtx = {
    session: s,
    chaos,
    emit: out,
    // Tools get a signal that never fires: once a side effect starts we let it
    // finish and record its real result, rather than leaving state unknown.
    signal: new AbortController().signal,
    onRetrieval: (r: RetrievalResult) => {
      turnRetrievals.push(r);
      trace.retrievals.push({ ...r, hits: r.hits.map((h) => ({ ...h, body: h.body.slice(0, 280) })) });
      for (const h of r.hits.slice(0, 3)) sources.set(h.id, { id: h.id, title: h.title, section: h.section, score: Number(h.dense.toFixed(3)) });
      out({ type: "sources", sources: [...sources.values()] });
      out({
        type: "guardrail",
        name: "retrieval-confidence",
        result: r.confidenceBand === "low" ? "warn" : "pass",
        detail: `top cosine ${r.confidence.toFixed(3)} → ${r.confidenceBand} (min ${config.ragMinConfidence}, high ${config.ragHighConfidence})`,
      });
    },
    onEscalation: (ticketId: string, reason: string) => {
      escalated = { ticketId, reason };
      out({ type: "escalation", ticketId, reason });
    },
  };

  const chaosState = { pending: chaos.llmFailure ?? "none" };
  let interruptedText = "";

  try {
    // ── AGENT LOOP ──
    for (let iter = 0; iter < config.maxAgentIterations; iter++) {
      const isLast = iter === config.maxAgentIterations - 1;
      const stepId = `llm-${turnId}-${iter}`;
      const label = iter === 0 ? "Reasoning" : "Reasoning over tool results";
      const needSep = finalText.length > 0 && !finalText.endsWith("\n");
      out({ type: "step", step: { id: stepId, kind: "llm", label, status: "running", detail: config.primaryModel } });
      const t0 = Date.now();
      let ttft: number | undefined;
      let attemptText = "";

      const r = await withLadder(
        { purpose: "agent", models: [config.primaryModel, config.fastModel], signal: agentCtl.signal, emit: out, chaos: chaosState, stepId, label },
        async (model) => {
          attemptText = "";
          const stream = anthropic.beta.messages.stream(buildParams(model, s.messages, isLast), { signal: agentCtl.signal });
          stream.on("streamEvent", (ev) => {
            if (ttft === undefined && ev.type === "content_block_delta") ttft = Date.now() - t0;
          });
          stream.on("text", (delta) => {
            const t = attemptText === "" && needSep ? "\n\n" + delta : delta;
            attemptText += t;
            pushText(t);
          });
          try {
            return await stream.finalMessage();
          } catch (err) {
            if (attemptText && !agentCtl.signal.aborted) rollbackText(attemptText);
            interruptedText = attemptText;
            throw err;
          }
        },
      );

      const msg = r.value;
      const call = llmTrace(msg, r, t0, ttft, iter, s.messages);
      out({ type: "llm_call", call });
      out({
        type: "step",
        step: {
          id: stepId,
          kind: "llm",
          label,
          status: "done",
          ms: Date.now() - t0,
          detail: `${r.model}${r.fallbackFrom ? ` (fallback from ${r.fallbackFrom})` : ""} · ${msg.usage.output_tokens} out · stop=${msg.stop_reason}`,
          data: call.thinkingSummary ? { thinking: call.thinkingSummary } : undefined,
        },
      });

      // Append the full content (thinking blocks included) unchanged: preserved thinking.
      s.messages.push({ role: "assistant", content: msg.content as Anthropic.Beta.BetaContentBlockParam[] });

      if (msg.stop_reason === "refusal") {
        if (!finalText.trim()) pushText("I'm sorry, I can't help with that request. Is there anything about your Orbitly account I can help with?");
        break;
      }
      if (msg.stop_reason === "pause_turn") continue;
      const toolUses = msg.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      if (toolUses.length === 0) break;
      if (msg.stop_reason === "max_tokens") throw new LlmUnavailableError("tool input truncated at max_tokens");

      // No side effects until the router has cleared this message.
      await gateDone;
      if (gate === "block") throw new GuardrailBlock();
      if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });

      const results = await Promise.all(toolUses.map((b) => runTool(b, toolCtx)));
      toolUses.forEach((b, i) => {
        if (b.name !== "search_knowledge_base") toolEvidence.push(`[tool ${b.name}] ${JSON.stringify({ ...(b.input as object), phone_last4: undefined })} → ${String(results[i].result.content).slice(0, 1200)}`);
      });
      s.messages.push({ role: "user", content: results.map((x) => x.result) });
      if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    }

    await gateDone;
    if (gate === "block") throw new GuardrailBlock();
    signal.removeEventListener("abort", onClientAbort);

    // ── VERIFY (secondary grounding check) ──
    const policyTurn = turnRetrievals.length > 0 || toolEvidence.length > 0;
    if (policyTurn && finalText.trim().length > 0 && !signal.aborted) {
      out({ type: "step", step: { id: `verify-${turnId}`, kind: "guardrail", label: "Grounding verification", status: "running", detail: config.fastModel } });
      const v0 = Date.now();
      try {
        const evidence = [...s.recentEvidence.flat(), ...toolEvidence, ...turnRetrievals.flatMap((r) => r.hits.map((h) => `[${h.title} › ${h.section}] ${h.body}`))].join("\n\n");
        const { value: v, trace: call } = await verifyGrounding(finalText, evidence, out, signal);
        out({ type: "llm_call", call });
        const ok = v.grounded && v.score >= 0.6;
        out({ type: "guardrail", name: "grounding-verifier", result: ok ? "pass" : "warn", detail: ok ? `grounded (score ${v.score})` : `unsupported: ${v.unsupported_claims.join("; ")}` });
        out({
          type: "step",
          step: { id: `verify-${turnId}`, kind: "guardrail", label: "Grounding verification", status: ok ? "done" : "error", ms: Date.now() - v0, detail: ok ? `Grounded · score ${v.score}` : `${v.unsupported_claims.length} unsupported claim(s)`, data: v },
        });
        if (!ok) {
          unverified = true;
          if (!escalated) {
            const ticketId = `ESC-${Math.floor(10000 + Math.random() * 90000)}`;
            s.tickets.push({ id: ticketId, type: "verification", summary: `Unverified answer: ${v.unsupported_claims.join("; ")}`, createdAt: Date.now() });
            escalated = { ticketId, reason: "Answer failed grounding verification" };
            out({ type: "escalation", ...escalated });
          }
          say(
            channel === "voice"
              ? ` One note: I couldn't fully verify part of that against our policy documents, so I've asked a specialist to double-check it.`
              : `\n\n> ⚠️ I couldn't fully verify part of this answer against our policy documents, so I've flagged it for a specialist to double-check (ticket **${escalated!.ticketId}**).`,
          );
          s.pendingNotes.push(
            `Guardrail note: the grounding verifier found claims in your previous answer that the retrieved evidence does not support: ${v.unsupported_claims.join("; ")}. ` +
              `Review ticket ${escalated!.ticketId} was opened. In your next reply, briefly correct any of those claims that matter to the customer (search_knowledge_base first to get the correct policy). ` +
              `This note does not block anything: keep helping normally and carry out actions the customer asks for, since the policy engine still enforces eligibility.`,
          );
        }
      } catch (err) {
        if (!isAbort(err, signal)) {
          out({ type: "guardrail", name: "grounding-verifier", result: "warn", detail: `verifier unavailable: ${(err as Error).message}` });
          out({ type: "step", step: { id: `verify-${turnId}`, kind: "guardrail", label: "Grounding verification", status: "skipped", detail: "Verifier unavailable", ms: Date.now() - v0 } });
        }
      }
    }
    finish("completed");
  } catch (err) {
    signal.removeEventListener("abort", onClientAbort);

    if (err instanceof GuardrailBlock || (gate === "block" && !signal.aborted)) {
      // Nothing was shown and no tools ran: drop this turn's model output entirely.
      s.messages.length = baseLen;
      finalText = "";
      held = "";
      say(blockedReply(channel, !!(routerVerdict as RouterVerdict | null)?.prompt_injection));
      sealHistory(s, finalText, "blocked");
      finish("blocked");
      return;
    }

    if (isAbort(err, signal)) {
      // ── INTERRUPTED (barge-in or stop) ──
      const partial = finalText || interruptedText;
      sealHistory(s, partial ? `${partial} — [interrupted by the customer]` : "[interrupted by the customer before replying]", "interrupted by the customer");
      out({ type: "step", step: { id: `int-${turnId}`, kind: "system", label: "Interrupted by customer", status: "skipped", detail: partial ? `after ${partial.length} chars` : "before first token" } });
      finish("interrupted", { interrupted: true });
      return;
    }

    // ── DEGRADED: model unavailable after retries + fallback ──
    const reason = err instanceof LlmUnavailableError ? err.reason : (err as Error).message;
    console.error("[agent] degraded:", reason);
    out({ type: "step", step: { id: `degraded-${turnId}`, kind: "system", label: "Degraded mode", status: "error", detail: `AI service unavailable: ${reason}` } });
    if (!finalText.trim() || gate !== "pass") {
      finalText = "";
      out({ type: "reset_text", text: "" });
    }
    const fallback = await degradedAnswer(userText, s, turnRetrievals, channel);
    if (!escalated) {
      const ticketId = `ESC-${Math.floor(10000 + Math.random() * 90000)}`;
      s.tickets.push({ id: ticketId, type: "degraded", summary: `AI unavailable (${reason}). Customer asked: ${userText}`, createdAt: Date.now() });
      escalated = { ticketId, reason: "AI service unavailable" };
      out({ type: "escalation", ...escalated });
    }
    say((finalText ? "\n\n" : "") + fallback.replace("{ticket}", escalated.ticketId));
    sealHistory(s, finalText, "AI service unavailable");
    finish("degraded");
  }
}

// ───────────────────────────── helpers ─────────────────────────────

function buildParams(model: string, messages: MessageParam[], isLast: boolean) {
  const fallbackCapable = config.enableRefusalFallback && /^claude-(sonnet-5-5|opus-5)/.test(model);
  return {
    model,
    max_tokens: 64000,
    system: [{ type: "text" as const, text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" as const } }],
    tools: TOOL_DEFS,
    messages,
    thinking: { type: "adaptive" as const, display: "summarized" as const },
    output_config: { effort: config.agentEffort },
    cache_control: { type: "ephemeral" as const },
    ...(isLast ? { tool_choice: { type: "none" as const } } : {}),
    ...(fallbackCapable ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
  };
}

function llmTrace(
  msg: Anthropic.Beta.BetaMessage,
  r: { model: string; attempts: number; fallbackFrom?: string },
  t0: number,
  ttft: number | undefined,
  iter: number,
  history: MessageParam[],
): LlmCallTrace {
  const u = msg.usage;
  return {
    id: msg.id,
    purpose: "agent",
    model: msg.model ?? r.model,
    iteration: iter,
    startedAt: t0,
    ttftMs: ttft,
    latencyMs: Date.now() - t0,
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    costUsd: costOf(msg.model ?? r.model, u),
    stopReason: msg.stop_reason,
    attempts: r.attempts,
    fallbackFrom: r.fallbackFrom,
    thinkingSummary: msg.content
      .filter((b): b is Anthropic.Beta.BetaThinkingBlock => b.type === "thinking")
      .map((b) => b.thinking)
      .filter(Boolean)
      .join("\n\n"),
    request: {
      system: SYSTEM_PROMPT,
      tools: TOOL_DEFS.map((t) => t.name),
      // Last 12 messages only: storing the full history on every call grows O(n²) over a long session.
      omitted_earlier_messages: Math.max(0, history.length - 12),
      messages: history.slice(-12).map(summarizeMessage),
    },
    response: msg.content.map(summarizeBlock),
  };
}

function summarizeMessage(m: MessageParam) {
  if (typeof m.content === "string") return { role: m.role, content: m.content.slice(0, 1500) };
  return { role: m.role, content: (m.content as unknown as ContentBlock[]).map(summarizeBlock) };
}

function summarizeBlock(b: ContentBlock | Record<string, any>): unknown {
  const x = b as Record<string, any>;
  switch (x.type) {
    case "text":
      return { type: "text", text: String(x.text).slice(0, 1500) };
    case "thinking":
      return { type: "thinking", summary: String(x.thinking ?? "").slice(0, 600) };
    case "tool_use":
      return { type: "tool_use", name: x.name, input: x.input };
    case "tool_result":
      return { type: "tool_result", is_error: x.is_error, content: String(x.content).slice(0, 800) };
    default:
      return { type: x.type };
  }
}

/** Close the turn in a valid API shape: every tool_use gets a tool_result, and the turn ends with an assistant message. */
function sealHistory(s: Session, text: string, reason: string) {
  const last = s.messages.at(-1);
  if (last?.role === "assistant" && Array.isArray(last.content)) {
    const pending = (last.content as ContentBlock[]).filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (pending.length === 0) return; // already a complete assistant turn
    s.messages.push({
      role: "user",
      content: pending.map((b) => ({ type: "tool_result" as const, tool_use_id: b.id, is_error: true, content: `Not executed: ${reason}.` })),
    });
  }
  s.messages.push({ role: "assistant", content: [{ type: "text", text: text || "(no reply)" }] });
}

function blockedReply(channel: Channel, injection: boolean) {
  if (injection) return "I can only help with Orbitly support questions, and I can't change how I operate. What can I help you with on your Orbitly account?";
  return channel === "voice"
    ? "Sorry, I can only help with Orbitly support, like billing, plans, account security, or integrations. What can I help you with?"
    : "I'm Orbitly's support assistant, so I can only help with Orbitly topics such as plans, billing and refunds, account security, SSO, integrations, and data export. Is there something about your Orbitly account I can help with?";
}

/**
 * Model-free fallback: local retrieval still works when the LLM doesn't, so
 * give the customer the best matching policy passage verbatim (no generation,
 * so no hallucination risk) plus a ticket.
 */
async function degradedAnswer(userText: string, s: Session, turnRetrievals: RetrievalResult[], channel: Channel) {
  const intro =
    channel === "voice"
      ? "I'm having trouble reaching my assistant service right now, so I've created a ticket for a human agent to follow up."
      : "I'm having trouble reaching my AI service right now, so I've opened ticket **{ticket}** for a human agent to follow up.";
  try {
    const r = turnRetrievals.find((x) => x.confidenceBand !== "low") ?? (await retriever.search(userText, s.customer?.tier));
    const top = r.hits[0];
    if (r.confidenceBand === "low" || !top) return intro;
    const excerpt = top.body.split(/(?<=[.!?])\s+/).slice(0, 3).join(" ").replace(/\*\*/g, "");
    return channel === "voice"
      ? `${intro} In the meantime, here's what our ${top.title.toLowerCase()} says: ${excerpt}`
      : `${intro}\n\nIn the meantime, this is the most relevant policy I found:\n\n> ${excerpt}\n>\n> — *${top.title} › ${top.section}*`;
  } catch {
    return intro;
  }
}

function upsertStep(steps: StepEvent[], step: StepEvent) {
  const i = steps.findIndex((x) => x.id === step.id);
  if (i === -1) steps.push(step);
  else steps[i] = { ...steps[i], ...step };
}
