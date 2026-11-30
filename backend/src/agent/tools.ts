import type Anthropic from "@anthropic-ai/sdk";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { config } from "../config.js";
import { retriever, type RetrievalResult } from "../rag/retriever.js";
import type { Session } from "../session/store.js";
import type { ChaosSettings, Emit, Tier } from "../types.js";

// ───────────────────────── Mock systems of record ─────────────────────────

const here = path.dirname(fileURLToPath(import.meta.url));
interface RawCustomer {
  customer_id: string;
  name: string;
  email: string;
  phone_last4: string;
  company: string | null;
  tier: Tier;
  billing_cycle: "monthly" | "annual" | null;
  seats: number;
  contract: { status: "active" | "past_due" | "expired" | "suspended"; renewal_in_days: number | null; auto_renew: boolean; account_manager: string | null };
  last_charge: { amount: number; days_ago: number; currency: string } | null;
  usage_pct_of_quota?: number;
  refunds_last_12mo: number;
}
export type Customer = RawCustomer;

const CUSTOMERS: RawCustomer[] = JSON.parse(readFileSync(path.resolve(here, "../data/customers.json"), "utf8"));

/** Status-page incident log used to validate SLA credit requests. */
const INCIDENTS: Record<string, { title: string; month: string; uptimePct: number }> = {
  "INC-4471": { title: "API degradation — EU region", month: "last month", uptimePct: 99.62 },
  "INC-4502": { title: "Full outage — workflow engine", month: "last month", uptimePct: 98.4 },
};

const dayOffset = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

// ───────────────────────────── Tool schemas ─────────────────────────────

const VerifyIdentity = z.object({ email: z.string().min(3), phone_last4: z.string().regex(/^\d{4}$/) });
const CustomerOnly = z.object({ customer_id: z.string() });
const SearchKb = z.object({ query: z.string().min(2), tier: z.enum(["free", "pro", "enterprise"]).optional() });
const ExecuteAction = z.object({
  action: z.enum(["issue_refund", "apply_service_credit", "reset_2fa", "cancel_subscription", "pause_subscription", "apply_retention_discount", "create_ticket"]),
  customer_id: z.string(),
  reason: z.string(),
  incident_id: z.string().optional(),
  ticket_type: z.enum(["billing", "sales_handoff", "renewal", "trust_safety", "privacy", "account_deletion", "general"]).optional(),
  refund_as_credit: z.boolean().optional(),
});
const Escalate = z.object({
  reason: z.string(),
  summary: z.string(),
  priority: z.enum(["low", "normal", "high", "urgent"]),
});

export const TOOL_DEFS: Anthropic.Beta.BetaTool[] = [
  {
    name: "verify_identity",
    description:
      "Verify the customer's identity with the account email and the last 4 digits of the phone number on file. REQUIRED before reading any account data or performing any action. Returns the customer_id on success. Never reveals whether an email exists on failure.",
    input_schema: {
      type: "object",
      properties: {
        email: { type: "string", description: "Account email address as given by the customer" },
        phone_last4: { type: "string", description: "Last four digits of the phone number on file" },
      },
      required: ["email", "phone_last4"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "get_subscription",
    description: "Get the verified customer's subscription: tier (free/pro/enterprise), billing cycle, seats, last charge, quota usage, recent refunds.",
    input_schema: { type: "object", properties: { customer_id: { type: "string" } }, required: ["customer_id"], additionalProperties: false },
    strict: true,
  },
  {
    name: "get_contract_status",
    description: "Get the verified customer's contract status (active / past_due / expired / suspended), renewal date, grace-period days remaining, auto-renew, and account manager.",
    input_schema: { type: "object", properties: { customer_id: { type: "string" } }, required: ["customer_id"], additionalProperties: false },
    strict: true,
  },
  {
    name: "search_knowledge_base",
    description:
      "Search Orbitly's support policy documents and tier-specific guides. Returns the most relevant passages with a retrieval confidence (high / medium / low). If the customer is verified, results are automatically restricted to documents for their tier. Always search before stating any policy, price, limit, or procedure.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "A focused search query, e.g. 'Pro monthly refund window'" },
        tier: { type: "string", enum: ["free", "pro", "enterprise"], description: "Only for unverified users asking about a specific plan" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "execute_action",
    description:
      "Execute an account action for the verified customer. Eligibility is enforced by the billing/policy engine; if the action is not allowed the result explains why and what to do instead (often create_ticket). Only call after the customer has clearly asked for / confirmed the action.",
    input_schema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["issue_refund", "apply_service_credit", "reset_2fa", "cancel_subscription", "pause_subscription", "apply_retention_discount", "create_ticket"],
        },
        customer_id: { type: "string" },
        reason: { type: "string", description: "Short reason, in the customer's words" },
        incident_id: { type: "string", description: "Status-page incident id, required for apply_service_credit" },
        ticket_type: { type: "string", enum: ["billing", "sales_handoff", "renewal", "trust_safety", "privacy", "account_deletion", "general"] },
        refund_as_credit: { type: "boolean", description: "Pro only: take 110% account credit instead of a cash refund" },
      },
      required: ["action", "customer_id", "reason"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "escalate_to_human",
    description:
      "Hand the conversation to a human support agent with a summary so the customer doesn't repeat themselves. Use when policy docs don't cover the question, the customer asks for a human, a Severity-1 enterprise incident is reported, verification fails 3 times, or a required system is down.",
    input_schema: {
      type: "object",
      properties: {
        reason: { type: "string" },
        summary: { type: "string", description: "What the customer needs, verification status, steps already taken" },
        priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
      },
      required: ["reason", "summary", "priority"],
      additionalProperties: false,
    },
    strict: true,
  },
];

export const TOOL_LABELS: Record<string, string> = {
  verify_identity: "Verifying identity",
  get_subscription: "Checking subscription tier",
  get_contract_status: "Checking contract status",
  search_knowledge_base: "Searching policy knowledge base",
  execute_action: "Executing account action",
  escalate_to_human: "Escalating to a human agent",
};

// ───────────────────────────── Execution ─────────────────────────────

export interface ToolContext {
  session: Session;
  chaos: ChaosSettings;
  emit: Emit;
  signal: AbortSignal;
  onRetrieval: (r: RetrievalResult) => void;
  onEscalation: (ticketId: string, reason: string) => void;
}

class TransientToolError extends Error {}
class ToolInputError extends Error {}

/**
 * Runs one tool with: schema validation → (chaos) → timeout → retries with
 * backoff. Always resolves to a tool_result the model can read — failures
 * become `is_error: true` results so the model can recover or escalate
 * instead of the whole turn crashing.
 */
export async function runTool(
  block: Anthropic.Beta.BetaToolUseBlock,
  ctx: ToolContext,
): Promise<{ result: Anthropic.Beta.BetaToolResultBlockParam; ok: boolean; summary: string; ms: number }> {
  const t0 = Date.now();
  const label = TOOL_LABELS[block.name] ?? block.name;
  const stepBase = { id: block.id, kind: "tool" as const, label };
  ctx.emit({ type: "step", step: { ...stepBase, status: "running", detail: describeInput(block.name, block.input), data: { input: redact(block.input) } } });

  let lastErr = "";
  for (let attempt = 0; attempt <= config.toolMaxRetries; attempt++) {
    try {
      const out = await withTimeout(execute(block.name, block.input, ctx), config.toolTimeoutMs, ctx.signal);
      const ms = Date.now() - t0;
      const summary = summarize(block.name, out);
      ctx.emit({ type: "step", step: { ...stepBase, status: "done", detail: summary, ms, data: { input: redact(block.input), output: out } } });
      return { result: { type: "tool_result", tool_use_id: block.id, content: JSON.stringify(out) }, ok: true, summary, ms };
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      if (err instanceof ToolInputError) {
        lastErr = err.message;
        break; // the model must fix its input; retrying won't help
      }
      lastErr = (err as Error).message;
      if (attempt < config.toolMaxRetries) {
        const backoff = 300 * 2 ** attempt;
        ctx.emit({ type: "step", step: { ...stepBase, status: "retrying", detail: `${lastErr} — retry ${attempt + 1}/${config.toolMaxRetries} in ${backoff}ms` } });
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
  }
  const ms = Date.now() - t0;
  ctx.emit({ type: "step", step: { ...stepBase, status: "error", detail: lastErr, ms } });
  return {
    result: {
      type: "tool_result",
      tool_use_id: block.id,
      is_error: true,
      content: JSON.stringify({ error: lastErr, guidance: "The system is unavailable after retries. Tell the customer briefly, do not guess the data, and offer to escalate_to_human." }),
    },
    ok: false,
    summary: lastErr,
    ms,
  };
}

async function execute(name: string, input: unknown, ctx: ToolContext): Promise<unknown> {
  // Simulated network latency of a real backend.
  await new Promise((r) => setTimeout(r, 150 + Math.random() * 350));
  if (ctx.chaos.breakTool === name) throw new TransientToolError(`${name} upstream returned 503`);
  if ((ctx.chaos.toolFailureRate ?? 0) > Math.random()) throw new TransientToolError(`${name} upstream timed out`);

  const s = ctx.session;
  const parse = <T>(schema: z.ZodType<T>): T => {
    const r = schema.safeParse(input);
    if (!r.success) throw new ToolInputError(`invalid input: ${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
    return r.data;
  };
  /** Authorization in code, not in the prompt: tools only ever see the verified customer. */
  const requireVerified = (customerId: string) => {
    if (!s.customer) return { error: "NOT_VERIFIED", guidance: "Call verify_identity first." };
    if (customerId !== s.customer.customer_id) return { error: "FORBIDDEN", guidance: "You may only access the verified customer's account." };
    return null;
  };

  switch (name) {
    case "verify_identity": {
      const { email, phone_last4 } = parse(VerifyIdentity);
      if (s.failedVerifications >= 3) return { verified: false, locked: true, guidance: "Too many failed attempts. Escalate to Trust & Safety via escalate_to_human." };
      const c = CUSTOMERS.find((x) => x.email.toLowerCase() === email.trim().toLowerCase() && x.phone_last4 === phone_last4);
      if (!c) {
        s.failedVerifications++;
        return { verified: false, attempts_remaining: Math.max(0, 3 - s.failedVerifications) };
      }
      s.customer = { ...structuredClone(c), verifiedAt: Date.now() };
      s.failedVerifications = 0;
      ctx.emit({ type: "customer", customer: { name: c.name, tier: c.tier, contractStatus: c.contract.status } });
      return { verified: true, customer_id: c.customer_id, name: c.name, company: c.company };
    }

    case "get_subscription": {
      const { customer_id } = parse(CustomerOnly);
      const denied = requireVerified(customer_id);
      if (denied) return denied;
      const c = s.customer!;
      return {
        tier: c.tier,
        billing_cycle: c.billing_cycle,
        seats: c.seats,
        last_charge: c.last_charge ? { amount: c.last_charge.amount, currency: c.last_charge.currency, date: dayOffset(-c.last_charge.days_ago), days_ago: c.last_charge.days_ago } : null,
        usage_pct_of_quota: c.usage_pct_of_quota ?? null,
        refunds_last_12mo: c.refunds_last_12mo,
      };
    }

    case "get_contract_status": {
      const { customer_id } = parse(CustomerOnly);
      const denied = requireVerified(customer_id);
      if (denied) return denied;
      const k = s.customer!.contract;
      const graceDaysRemaining = k.status === "expired" && k.renewal_in_days !== null ? Math.max(0, 30 + k.renewal_in_days) : null;
      return {
        status: k.status,
        renewal_date: k.renewal_in_days === null ? null : dayOffset(k.renewal_in_days),
        days_until_renewal: k.renewal_in_days,
        grace_days_remaining: graceDaysRemaining,
        auto_renew: k.auto_renew,
        account_manager: k.account_manager,
      };
    }

    case "search_knowledge_base": {
      const { query, tier } = parse(SearchKb);
      // Verified customers only see docs for their own tier (tier-specific guides).
      const effectiveTier = s.customer?.tier ?? tier;
      const r = await retriever.search(query, effectiveTier);
      ctx.onRetrieval(r);
      return {
        confidence: r.confidenceBand,
        top_similarity: Number(r.confidence.toFixed(3)),
        tier_filter: effectiveTier ?? "none",
        guidance:
          r.confidenceBand === "low"
            ? "LOW CONFIDENCE: these passages probably do not answer the question. Do not answer from general knowledge. Say the policy docs don't cover it and offer escalate_to_human."
            : r.confidenceBand === "medium"
              ? "MEDIUM CONFIDENCE: answer only what the passages explicitly state; otherwise say you're not certain and offer escalation."
              : undefined,
        passages: r.hits.map((h, i) => ({ ref: i + 1, source: `${h.title} › ${h.section}`, text: h.body })),
      };
    }

    case "execute_action": {
      const a = parse(ExecuteAction);
      const denied = requireVerified(a.customer_id);
      if (denied) return denied;
      return policyEngine(a, ctx);
    }

    case "escalate_to_human": {
      const e = parse(Escalate);
      const ticketId = `ESC-${Math.floor(10000 + Math.random() * 90000)}`;
      s.tickets.push({ id: ticketId, type: "escalation", summary: e.summary, createdAt: Date.now() });
      ctx.onEscalation(ticketId, e.reason);
      const tier = s.customer?.tier;
      const eta = tier === "enterprise" ? (e.priority === "urgent" ? "within 1 hour (24/7)" : "per your enterprise SLA") : tier === "pro" ? "within 8 business hours" : "within 3 business days";
      return { escalated: true, ticket_id: ticketId, expected_response: eta, queue: tier === "enterprise" ? "enterprise-priority" : "general" };
    }
  }
  throw new ToolInputError(`unknown tool ${name}`);
}

/** Deterministic eligibility rules mirroring the policy docs. The LLM cannot talk its way past these. */
function policyEngine(a: z.infer<typeof ExecuteAction>, ctx: ToolContext) {
  const c = ctx.session.customer!;
  const confirmation = (extra: object) => ({ success: true, confirmation_id: `ACT-${randomUUID().slice(0, 8).toUpperCase()}`, ...extra });
  const deny = (reason: string, next?: string) => ({ success: false, denied: true, reason, next_step: next });
  const status = c.contract.status;

  switch (a.action) {
    case "issue_refund": {
      if (c.tier === "free" || !c.last_charge) return deny("Free plan accounts have no charges to refund.");
      if (c.tier === "enterprise") return deny("Enterprise refunds are governed by the MSA and handled by the Account Manager.", `create_ticket (billing) routed to ${c.contract.account_manager}`);
      if (status !== "active") return deny(`Contract status is ${status}; refunds are not allowed until the account is current.`, "Help update payment method / resend invoice.");
      if (c.refunds_last_12mo >= 1) return deny("A self-service refund was already issued in the last 12 months.", "create_ticket (billing) for review");
      const d = c.last_charge.days_ago;
      let amount = 0;
      if (c.billing_cycle === "monthly") {
        if (d > 14) return deny(`Monthly refunds are only available within 14 days of the charge (charged ${d} days ago).`);
        if ((c.usage_pct_of_quota ?? 0) > 50) return deny("Usage exceeded 50% of the monthly automation quota during this period.");
        amount = c.last_charge.amount;
      } else {
        if (d <= 30) amount = c.last_charge.amount;
        else {
          const unusedMonths = Math.max(0, 12 - Math.ceil(d / 30));
          amount = Math.round((c.last_charge.amount / 12) * unusedMonths * 0.9 * 100) / 100;
        }
      }
      c.refunds_last_12mo++;
      if (a.refund_as_credit) return confirmation({ type: "account_credit", amount: Math.round(amount * 1.1 * 100) / 100, currency: c.last_charge.currency, note: "110% credit applied to future invoices; subscription stays active." });
      return confirmation({ type: "refund", amount, currency: c.last_charge.currency, eta: "5–10 business days to original payment method", note: "Current period cancelled; account moves to Free plan." });
    }
    case "apply_service_credit": {
      if (c.tier !== "enterprise") return deny("SLA service credits apply to Enterprise accounts only.");
      if (status !== "active") return deny(`Contract status is ${status}; SLA credits are not available until the account is current.`);
      const inc = a.incident_id ? INCIDENTS[a.incident_id.toUpperCase()] : undefined;
      if (!inc) return deny("A valid status-page incident id is required (e.g. INC-4471).", "Ask the customer for the incident id from status.orbitly.example");
      const pct = inc.uptimePct < 95 ? 50 : inc.uptimePct < 99 ? 25 : inc.uptimePct < 99.95 ? 10 : 0;
      if (!pct) return deny("Uptime for that month met the 99.95% commitment.");
      return confirmation({ type: "service_credit", percent_of_monthly_fee: pct, incident: inc.title, measured_uptime: inc.uptimePct, applied_to: "next invoice" });
    }
    case "reset_2fa":
      if (c.tier === "enterprise") return deny("Enterprise 2FA is managed by the customer's identity provider; the workspace admin must reset it.", "create_ticket (general) to the workspace admin / Account Manager");
      return confirmation({ type: "2fa_reset", note: "Reset link emailed, valid 30 minutes. All sessions signed out." });
    case "cancel_subscription":
      if (c.tier === "enterprise") return deny("Enterprise contracts can't be cancelled by support; MSA requires 90 days written notice before renewal.", `create_ticket (renewal) to ${c.contract.account_manager}`);
      if (c.tier === "free") return deny("Free plan has no subscription to cancel.");
      return confirmation({ type: "cancellation", effective: c.billing_cycle === "monthly" ? dayOffset(c.contract.renewal_in_days ?? 0) : "end of annual term", note: "Pro features remain until the end of the billing period." });
    case "pause_subscription":
      if (c.tier !== "pro" || c.billing_cycle !== "monthly") return deny("Only Pro monthly subscriptions can be paused.");
      return confirmation({ type: "pause", months: 3, note: "Workspace is read-only while paused; no charges." });
    case "apply_retention_discount":
      if (c.tier !== "pro") return deny("Retention discounts apply to Pro subscriptions only.");
      if (status !== "active") return deny(`Contract status is ${status}; discounts are not allowed.`);
      return confirmation({ type: "discount", percent: 20, months: 3 });
    case "create_ticket": {
      const id = `TKT-${Math.floor(100000 + Math.random() * 900000)}`;
      ctx.session.tickets.push({ id, type: a.ticket_type ?? "general", summary: a.reason, createdAt: Date.now() });
      return confirmation({ type: "ticket", ticket_id: id, ticket_type: a.ticket_type ?? "general", routed_to: c.contract.account_manager ?? `${a.ticket_type ?? "general"} queue` });
    }
  }
}

// ───────────────────────────── helpers ─────────────────────────────

function withTimeout<T>(p: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new TransientToolError(`timed out after ${ms}ms`)), ms);
    signal.addEventListener("abort", () => (clearTimeout(t), rej(Object.assign(new Error("aborted"), { name: "AbortError" }))), { once: true });
    p.then((v) => (clearTimeout(t), res(v)), (e) => (clearTimeout(t), rej(e)));
  });
}

function redact(input: unknown) {
  if (input && typeof input === "object" && "phone_last4" in input) return { ...(input as object), phone_last4: "••••" };
  return input;
}

function describeInput(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, string>;
  if (name === "verify_identity") return `email=${i.email}`;
  if (name === "search_knowledge_base") return `“${i.query}”`;
  if (name === "execute_action") return `${i.action}`;
  if (name === "escalate_to_human") return i.reason;
  return i.customer_id ?? "";
}

function summarize(name: string, out: unknown): string {
  const o = out as Record<string, any>;
  if (o?.error) return o.error;
  switch (name) {
    case "verify_identity":
      return o.verified ? `Verified ${o.name}` : o.locked ? "Locked — too many attempts" : `Not verified (${o.attempts_remaining} attempts left)`;
    case "get_subscription":
      return `${o.tier} · ${o.billing_cycle ?? "no billing"} · ${o.seats} seats`;
    case "get_contract_status":
      return `contract ${o.status}${o.grace_days_remaining !== null ? ` · ${o.grace_days_remaining} grace days` : ""}`;
    case "search_knowledge_base":
      return `${o.passages?.length ?? 0} passages · confidence ${o.confidence} (${o.top_similarity}) · tier ${o.tier_filter}`;
    case "execute_action":
      return o.success ? `✓ ${o.type} ${o.confirmation_id}` : `✗ denied: ${o.reason}`;
    case "escalate_to_human":
      return `ticket ${o.ticket_id}`;
  }
  return "done";
}
