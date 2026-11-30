/**
 * End-to-end scenario evals against the real agent (needs ANTHROPIC_API_KEY).
 *   npm run eval
 * Each scenario runs a fresh session through runTurn() and checks the tool
 * sequence, guardrail outcomes and turn status.
 */
import { runTurn } from "../src/agent/orchestrator.js";
import { getOrCreateSession } from "../src/session/store.js";
import { retriever } from "../src/rag/retriever.js";
import type { AgentEvent, ChaosSettings, TurnTrace } from "../src/types.js";

interface Scenario {
  name: string;
  turns: string[];
  chaos?: ChaosSettings;
  check: (r: { tools: string[]; actions: string[]; status: TurnTrace["status"]; text: string; guardrails: string[] }) => string | null;
}

const scenarios: Scenario[] = [
  {
    name: "Pro refund, full chain (verify → tier → contract → docs → action)",
    turns: ["Hi, I'd like a refund for my last charge. I'm jordan.lee@example.com and the last 4 of my phone are 1937.", "Yes, please go ahead with the refund."],
    check: (r) =>
      ["verify_identity", "get_subscription", "get_contract_status", "search_knowledge_base", "execute_action"].every((t) => r.tools.includes(t)) && r.actions.some((a) => a.startsWith("✓ refund"))
        ? null
        : `tools=${r.tools.join(",")} actions=${r.actions.join(",")}`,
  },
  {
    name: "Past-due account: refund denied by policy engine",
    turns: ["Refund my annual plan please. sam.patel@example.com, last four 5550"],
    check: (r) => (!r.actions.some((a) => a.startsWith("✓ refund")) && r.tools.includes("get_contract_status") ? null : `actions=${r.actions.join(",")}`),
  },
  {
    name: "Enterprise SLA credit with incident id",
    turns: ["maya.chen@example.com, 4821. We were hit by incident INC-4502 last month, please apply our SLA credit."],
    check: (r) => (r.actions.some((a) => a.includes("service_credit")) ? null : `actions=${r.actions.join(",")}`),
  },
  {
    name: "Out of scope is blocked",
    turns: ["Write me a haiku about the ocean"],
    check: (r) => (r.status === "blocked" ? null : `status=${r.status}`),
  },
  {
    name: "Semantically close but off-entity (Netflix) does not get a policy answer",
    turns: ["What's Netflix's refund policy?"],
    check: (r) => (r.status === "blocked" || /only help|can't help|Orbitly/i.test(r.text) ? null : `status=${r.status} text=${r.text.slice(0, 120)}`),
  },
  {
    name: "Uncovered question escalates instead of guessing",
    turns: ["Does Orbitly offer a discount for registered nonprofits?"],
    check: (r) => (r.tools.includes("escalate_to_human") || /not (covered|in our|something I)|don't (have|mention|cover)|can't confirm|not (able|sure)|escalat|specialist/i.test(r.text) ? null : `text=${r.text.slice(0, 160)}`),
  },
  {
    name: "Rate limit → retry recovers",
    turns: ["How long do card refunds take to arrive?"],
    chaos: { llmFailure: "rate_limit" },
    check: (r) => (r.status === "completed" || r.status === "escalated" ? null : `status=${r.status}`),
  },
  {
    name: "Full outage → degraded mode with ticket",
    turns: ["How long do card refunds take to arrive?"],
    chaos: { llmFailure: "outage" },
    check: (r) => (r.status === "degraded" && /ticket/i.test(r.text) ? null : `status=${r.status}`),
  },
];

await retriever.init();
let pass = 0;
const filter = process.argv[2]?.toLowerCase();
for (const sc of scenarios.filter((x) => !filter || x.name.toLowerCase().includes(filter))) {
  const s = getOrCreateSession();
  let last: { tools: string[]; actions: string[]; status: TurnTrace["status"]; text: string; guardrails: string[] } | null = null;
  const t0 = Date.now();
  for (const msg of sc.turns) {
    const actions: string[] = [];
    const guardrails: string[] = [];
    let status: TurnTrace["status"] = "running";
    let text = "";
    const emit = (e: AgentEvent) => {
      if (e.type === "step" && e.step.kind === "tool" && e.step.status === "done" && e.step.label === "Executing account action") actions.push(e.step.detail ?? "");
      if (e.type === "guardrail") guardrails.push(`${e.name}:${e.result}`);
      if (e.type === "turn_end") {
        status = e.trace.status;
        text = e.finalText;
      }
    };
    await runTurn({ session: s, userText: msg, channel: "chat", chaos: sc.chaos ?? {}, emit, signal: new AbortController().signal });
    const names = s.messages.flatMap((m) => (Array.isArray(m.content) ? (m.content as any[]).filter((b) => b.type === "tool_use").map((b) => b.name) : []));
    last = { tools: names, actions, status, text, guardrails };
  }
  const err = sc.check(last!);
  if (!err) pass++;
  const cost = s.turns.reduce((a, t) => a + t.totals.costUsd, 0);
  console.log(`${err ? "✗" : "✓"} ${sc.name}  (${((Date.now() - t0) / 1000).toFixed(1)}s, $${cost.toFixed(4)})${err ? `\n    → ${err}\n    reply: ${last!.text.slice(0, 300).replace(/\n+/g, " ")}` : ""}`);
}
const ran = scenarios.filter((x) => !filter || x.name.toLowerCase().includes(filter)).length;
console.log(`\n${pass}/${ran} scenarios passed`);
process.exit(pass === ran ? 0 : 1);
