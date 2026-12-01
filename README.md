# Orbi: Customer Support AI Agent (chat + live voice)

A full-stack support agent for **Orbitly**, a fictional workflow-automation SaaS with Free, Pro and Enterprise plans. Customers can type or talk to the same agent, in the same session. The agent verifies identity, checks subscription tier and contract status, pulls tier-specific policy docs from a vector DB, and runs simulated account actions. Every step streams to the UI as it happens, and an observability drawer shows the prompt trace, latency, tokens and cost for each turn.

**Live demo:** https://orbitly-support.vercel.app · **Walkthrough:** https://www.loom.com/share/113a0406cefe40bc896906185ff40f72

| | |
|---|---|
| Frontend | React 19 + Vite + TypeScript, SSE over `fetch`, Web Speech API + Web Audio |
| Backend | Node.js + Express + TypeScript, Anthropic TS SDK |
| Models | `claude-sonnet-5-5` (agent loop) · `claude-haiku-5-5` (router, verifier, fallback) |
| Retrieval | Qdrant (cosine, payload tier filter) + in-process BM25, fused with RRF · local `bge-small-en-v1.5` embeddings |
| Orchestration | Custom state machine around a streaming Claude tool-use loop |

---

## Quick start

```bash
# backend
cd backend && cp .env.example .env    # add ANTHROPIC_API_KEY
npm install && npm run dev            # http://localhost:8787  (in-memory vector store if QDRANT_URL is empty)

# optional: real Qdrant locally
docker run -p 6333:6333 qdrant/qdrant  # then QDRANT_URL=http://localhost:6333

# frontend
cd frontend && cp .env.example .env
npm install && npm run dev            # http://localhost:5173  (use Chrome/Edge for voice)
```

Use the **Test accounts** button in the header to fill in a mock customer. Each one exercises a different policy path:

| Customer | Email · last 4 | What it exercises |
|---|---|---|
| Jordan Lee | `jordan.lee@example.com` · `1937` | Pro monthly, inside the 14-day refund window → refund succeeds |
| Sam Patel | `sam.patel@example.com` · `5550` | Pro annual, **past_due** → refunds/discounts denied by the policy engine |
| Maya Chen | `maya.chen@example.com` · `4821` | Enterprise, active → SLA credit with `INC-4502`; refunds routed to Account Manager |
| Priya Nair | `priya.nair@example.com` · `7713` | Enterprise, **expired** → grace period, SSO locked, renewal ticket |
| Alex Rivera | `alex.rivera@example.com` · `0042` | Free → nothing to refund, community support only |

Other scripts: `npm run calibrate` (retrieval threshold calibration), `npm run eval` (8 end-to-end scenarios against the live model, including injected outages).

---

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[React chat UI] -- "POST /api/chat (SSE)" --> API
    MIC[Web Speech STT + mic AnalyserNode] --> UI
    UI --> TTS[speechSynthesis, sentence-streamed]
    UI --- DRAWER[Observability drawer]
  end
  subgraph Backend [Node / Express]
    API --> ORCH{{Turn state machine}}
    ORCH --> GATE0[Regex injection pre-filter]
    ORCH --> ROUTER[Haiku scope / injection router]
    ORCH --> LOOP[Sonnet streaming tool loop]
    LOOP --> TOOLS[Mock tools + policy engine]
    TOOLS --> RAG[Hybrid retriever]
    RAG --> QD[(Qdrant)]
    RAG --> BM25[BM25]
    ORCH --> VERIFY[Haiku grounding verifier]
    ORCH --> SESS[(Session store: shared by chat + voice)]
  end
```

### The turn state machine

[`backend/src/agent/orchestrator.ts`](backend/src/agent/orchestrator.ts)

```
INTAKE → GATE₀ (regex) → [ROUTER ‖ AGENT LOOP] → VERIFY → RESPOND
             │                │          │           └→ unsupported claims → flag + auto-escalate
             └──── BLOCKED ◄──┘          └→ LLM down after retries + fallback → DEGRADED (extractive answer + ticket)
                              client abort at any point → INTERRUPTED (history sealed, partial answer kept)
```

- **Claude drives the reasoning, code enforces the rules.** Claude decides which tools to call and in what order. Code enforces anything that must never be wrong:
  - the session's verified customer is the only account any tool can touch (`FORBIDDEN` otherwise);
  - KB search is automatically filtered to the verified tier;
  - a deterministic **policy engine** decides whether a refund, credit, cancellation or 2FA reset is allowed. The model can't talk its way past it, and a denial comes back with the reason and a next step.
- **Router runs in parallel with the agent's first call.** The Haiku scope check and the Sonnet call start together, so the router adds almost no latency. Nothing leaves the server and no tool side effect runs until the router passes the message: tokens are held back and tool execution awaits the gate. If the router blocks, the agent call is aborted and its output thrown away.
- **Five mock tools, chained:**
  - `verify_identity` → `get_subscription` → `get_contract_status` → `search_knowledge_base` (tier-filtered) → `execute_action`
  - plus `escalate_to_human`
  - Each has simulated latency, a 4s timeout and retries with backoff. Failures come back as `is_error` tool results, so the model can recover or escalate instead of the turn crashing.
- **Live progress:** every state transition is an SSE `step` event (`running → retrying → done/error`), rendered as an inline timeline above the answer and as a waterfall in the drawer.

### SSE contract

[`backend/src/types.ts`](backend/src/types.ts)

`turn_start · step · token · reset_text · sources · llm_call · guardrail · escalation · customer · turn_end · error`

- `reset_text` lets the server retract streamed text: when a stream fails mid-answer and is retried, or when a held answer turns out to be blocked.
- `turn_end` carries the full turn trace, so the drawer and a reloaded session show the same data.

---

## RAG and grounding

### Corpus and chunking

[`backend/src/rag/chunker.ts`](backend/src/rag/chunker.ts)

The corpus is 10 policy and guide docs: refunds, plans, cancellation, security/2FA, the Enterprise SLA, contracts, an SSO guide, a Pro integrations guide, privacy, and escalation rules. Each doc has frontmatter `tiers: [...]`.

| Choice | Why |
|---|---|
| **Split on H2 sections first** | A support answer is almost always "the rule for my situation", which lives in one section ("Pro plan refunds" vs "Enterprise plan refunds"). Fixed-size windows would mix the Pro and Enterprise rules in one chunk, and the model would quote the wrong one. |
| **Paragraph windows (~220 words) with one-paragraph overlap, only for long sections** | Sections stay whole when they fit. Paragraphs, tables and lists are never cut mid-way. |
| **Contextual header in the embedded text** (`Refund Policy › Pro plan refunds`) | A bare "within 14 days of the charge date" embeds poorly. The breadcrumb gives the vector the context that sentence lacks. |
| **`tiers` as Qdrant payload, filtered at query time** | Tier-specific guides: a verified Pro customer can't retrieve the Enterprise SSO guide or Enterprise refund terms. This is enforced in the tool, not in the prompt. |
| Result: **49 chunks** | Small enough that BM25 can score every chunk on each query. |

### Retrieval

[`backend/src/rag/retriever.ts`](backend/src/rag/retriever.ts)

- **Dense:** `bge-small-en-v1.5`, run locally through transformers.js (ONNX, quantized). That means no embedding API key and no extra network hop; a query embeds in about 10ms. The model is baked into the Docker image.
- **Sparse:** BM25 catches exact tokens that embeddings blur: `2FA`, `SCIM`, `past_due`, `INC-4502`, `$15`.
- **Fusion:** Reciprocal Rank Fusion (k=60).
- **Store:** Qdrant when `QDRANT_URL` is set, otherwise an in-memory store with the same interface. Ingestion is idempotent: a corpus hash is stored on the points, so a re-deploy only re-embeds when the docs change.

### Guardrails, in layers

| Layer | What it catches | Cost |
|---|---|---|
| Regex pre-filter | Blatant injection ("ignore previous instructions", fake `<system>` tags) | ~0ms, no model call |
| **Haiku router** (structured output) | Out-of-scope requests, injection, requests for a human. Reads recent turns, so "yes" or "1937" counts as in scope. | ~$0.0001; runs in parallel |
| **Retrieval confidence threshold** | Questions the docs don't cover. Top cosine below `RAG_MIN_CONFIDENCE` returns a **LOW CONFIDENCE** directive in the tool result ("don't answer from general knowledge; offer escalation"). | free |
| System prompt rules | Cite sources; never state a policy without searching; escalation criteria | none |
| Deterministic policy engine | Ineligible actions (refund on a past_due account, Enterprise 2FA reset, …) | free |
| **Haiku grounding verifier** (after the answer) | Claims in the final answer that aren't supported by the retrieved passages or tool results. On failure the answer is flagged in the UI, a ticket opens automatically, and a correction note goes into the next turn's context. | ~$0.0002 |

**Threshold calibration.** `npm run calibrate` scores in-scope against out-of-scope queries:

```
IN  0.651 … 0.892   (lowest: "I want my money back")
OUT 0.365 … 0.582   (highest: "how do I file my taxes")
OUT 0.710           "what is the refund policy for Netflix"   ← semantically close, wrong company
```

So `RAG_MIN_CONFIDENCE = 0.62` sits in the gap. The Netflix row is the reason a vector-similarity threshold alone isn't enough: it scores like an in-scope query. The router, which understands that Netflix isn't Orbitly, is the second check that catches it.

**Why the verifier runs after the answer instead of before it.** Verifying before streaming would add a full model round-trip to time-to-first-token, which hurts most in voice. The pre-answer layers (router, confidence gate, prompt rules, policy engine) prevent most failures. The verifier is the backstop: it can't un-say a sentence, but it flags the answer, escalates, and corrects the agent's context for the next turn. That trade-off is deliberate.

---

## Voice mode

[`frontend/src/hooks/useVoice.ts`](frontend/src/hooks/useVoice.ts)

- **STT:** Web Speech API, continuous, with interim results. The live transcript shows in the voice panel, and an utterance is finalized after 750ms of silence.
- **TTS:** `speechSynthesis`, fed **sentence by sentence while tokens stream in**, so the agent starts speaking about one sentence after the first token instead of waiting for the full answer.
- **Waveform:** `getUserMedia` (echo cancellation on) → `AnalyserNode` time-domain trace for the mic. The agent's speech is drawn as bars pulsed by TTS word-boundary events, because synthesized audio can't be tapped.
- **Interruption (barge-in):** if the user says at least 2 words while the agent is thinking or speaking, the client:
  1. cancels TTS immediately;
  2. aborts the `fetch`; the server sees the disconnect, aborts the Claude stream, and persists the turn as **interrupted**, keeping the partial answer in history so the model knows it was cut off;
  3. sends the new utterance. A per-session lock makes the new turn wait until the interrupted one has sealed its history.

  An **echo filter** ignores recognized speech that mostly overlaps the words the agent is currently speaking, so the agent doesn't interrupt itself through the speakers.
- **One session across channels:** chat and voice share the session id, the Claude message history, and the verified-customer state. Switching channel appends a mid-conversation `role: "system"` note ("you're now on a voice call: 1–3 short spoken sentences, no markdown"). The system prompt never changes, so the prompt cache stays warm. You can verify by chat, switch to voice, and say "go ahead with the refund".

**Why browser speech APIs instead of a realtime speech model:** voice runs through the *same* agent, tools, guardrails and memory as chat, with no second runtime to keep in sync and no extra API keys. The costs are robotic system voices, Chrome/Edge only, and roughly 1s more latency than a speech-to-speech model. Because the voice layer only produces and consumes text events, it could be swapped for Deepgram + ElevenLabs without touching the backend.

---

## Resilience

The **Resilience lab** tab in the drawer injects faults per request:

| Fault | What happens |
|---|---|
| 429 rate limit / 529 overloaded / timeout | Our own retry ladder (SDK retries off, so every attempt is visible) with exponential backoff and jitter, honoring `retry-after`. Streamed text from a failed attempt is retracted with `reset_text`. |
| Primary model keeps failing | Falls back to `claude-haiku-5-5`, visible as a step and with a ⤵ marker in the model-call table. |
| Full outage (both models) | **Degraded mode:** local retrieval still works, so the customer gets the best-matching policy passage *verbatim* (nothing generated, so nothing hallucinated), plus an escalation ticket. |
| Random or hard tool failures | Per-tool timeout and retries. When retries are exhausted, `is_error` goes to the model, which tells the customer and offers escalation instead of guessing. |
| Model refusal | Server-side refusal fallback (`fallbacks: "default"`) on Sonnet. A remaining refusal gets a polite canned reply. |
| Client disconnect mid-tool | Tool side effects run to completion and are recorded (never left half-done). The turn is sealed with valid `tool_result` blocks. |
| Router unavailable | Fails **open**, logged as a warning: the agent's own scope rules and the verifier still apply. Failing closed would turn a Haiku outage into a full support outage. |

**History integrity.** The Claude history is append-only and stores assistant content exactly as returned, thinking blocks included. Every exit path (block, interrupt, degraded) seals the turn into a valid shape: each `tool_use` gets a `tool_result`, and the turn ends with an assistant message. The next turn never 400s because of an earlier failure.

---

## Observability

Click **◫ Observability** for the drawer:

- **Turn trace:**
  - TTFT, total latency, tokens in/out, estimated cost
  - an execution **waterfall** (router ‖ reasoning → tools → verifier)
  - guardrail verdicts
  - retrieval hits with cosine / BM25 / RRF scores and the confidence band
  - a per-call table (model, TTFT, latency, input/cached/output tokens, cost, retry count, fallback marker)
  - the full **prompt trace**: system prompt, the exact message history sent, tool calls/results, and Claude's summarized reasoning
- **Session:** total cost, tokens, prompt-cache hit rate, average TTFT, median turn latency, escalations, degraded turns.
- **Cost model:** `input × $in + output × $out + cache_read × 0.05·$in + cache_write × 1.25·$in`, per model ([`config.ts`](backend/src/config.ts)).
- **Prompt caching:** the system prompt and tools are frozen (no timestamps or user data), with a cache breakpoint on the system block plus automatic caching of the growing history. A multi-tool turn re-reads its prefix from cache on every loop iteration.

---

## Key trade-offs

- **Custom state machine instead of LangGraph.** The graph is small (gate → loop → verify, plus three exit states), and the interesting parts sit between steps: holding tokens until the gate passes, sealing history on abort, the per-session lock. In plain code those are explicit and debuggable; a framework would hide them.
- **Sonnet for the agent, Haiku for the guards.** Classification and verification don't need deep reasoning, and Haiku costs about 1/20th as much per token. Agent effort is `medium`, which suits multi-step tool use; for chat-only traffic `low` would cut latency further.
- **In-memory sessions.** Simple and fast, but they reset when the server restarts (and Render's free tier sleeps). The `Session` interface is the seam for moving to Redis.
- **Mock systems of record.** Customers, incidents and the policy engine are in-process, with dates relative to "today" so refund windows keep working whenever the demo runs.
- **Local embeddings.** No vendor dependency and fast queries, at the cost of about 30MB of model weight in the image. `bge-small` is enough for a 49-chunk corpus; a larger corpus would want a re-ranker on top.

## Repo layout

```
backend/
  src/agent/      orchestrator.ts (state machine) · tools.ts (tools + policy engine) · guardrails.ts · prompts.ts
  src/rag/        chunker.ts · embedder.ts · store.ts (Qdrant | memory) · retriever.ts (hybrid + RRF)
  src/llm/        client.ts (retry/fallback ladder, cost)
  src/data/       policies/*.md (KB) · customers.json (mock CRM)
  scripts/        calibrate.ts · eval.ts
frontend/
  src/hooks/      useAgent.ts (SSE + session) · useVoice.ts (STT/TTS/barge-in)
  src/components/ MessageList · StepTimeline · VoicePanel · Waveform · ObservabilityDrawer
render.yaml       Render blueprint (backend)
```

## Deploy

1. **Vector DB:** create a free Qdrant Cloud cluster and note its URL and API key. The backend ingests on first boot.
2. **Backend → Render:** New → Blueprint → this repo (uses `render.yaml`). Set `ANTHROPIC_API_KEY`, `QDRANT_URL`, `QDRANT_API_KEY`, and `CORS_ORIGINS` (your Vercel URL).
3. **Frontend → Vercel:** import the repo with root directory `frontend` and set `VITE_API_URL` to the Render URL. Or from the CLI: `cd frontend && vercel --prod`.
