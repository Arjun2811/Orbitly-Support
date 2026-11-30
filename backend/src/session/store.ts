import { randomUUID } from "node:crypto";
import { config } from "../config.js";
import type { Channel, MessageParam, Tier, TurnTrace } from "../types.js";
import type { Customer } from "../agent/tools.js";

export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant";
  text: string;
  channel: Channel;
  ts: number;
  interrupted?: boolean;
  escalated?: boolean;
  unverified?: boolean;
  sources?: { id: string; title: string; section: string; score: number }[];
}

/**
 * One session = one customer conversation, shared by chat AND voice.
 * `messages` is the exact Claude API history (append-only, thinking blocks
 * preserved), `transcript` is the human-readable view the UI renders.
 */
export interface Session {
  id: string;
  createdAt: number;
  lastSeen: number;
  messages: MessageParam[];
  transcript: TranscriptEntry[];
  turns: TurnTrace[];
  lastChannel?: Channel;
  customer?: Customer & { verifiedAt: number };
  failedVerifications: number;
  tickets: { id: string; type: string; summary: string; createdAt: number }[];
  /** Operator notes delivered as a mid-conversation system message after the next user message. */
  pendingNotes: string[];
  /** Evidence (KB passages / tool results) from recent turns, for the grounding verifier. */
  recentEvidence: string[][];
  /** Serializes turns: a barge-in's new turn waits for the interrupted turn to persist its state. */
  lock: Promise<void>;
}

const sessions = new Map<string, Session>();

export function getOrCreateSession(id?: string): Session {
  if (id) {
    const s = sessions.get(id);
    if (s) {
      s.lastSeen = Date.now();
      return s;
    }
  }
  const s: Session = {
    id: id && /^[\w-]{8,64}$/.test(id) ? id : randomUUID(),
    createdAt: Date.now(),
    lastSeen: Date.now(),
    messages: [],
    transcript: [],
    turns: [],
    failedVerifications: 0,
    tickets: [],
    pendingNotes: [],
    recentEvidence: [],
    lock: Promise.resolve(),
  };
  sessions.set(s.id, s);
  return s;
}

export function getSession(id: string) {
  return sessions.get(id);
}

export function deleteSession(id: string) {
  sessions.delete(id);
}

/** Run fn exclusively for this session. */
export async function withSessionLock<T>(s: Session, fn: () => Promise<T>): Promise<T> {
  const prev = s.lock;
  let release!: () => void;
  s.lock = new Promise((r) => (release = r));
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export function publicSession(s: Session) {
  return {
    id: s.id,
    transcript: s.transcript,
    turns: s.turns,
    customer: s.customer ? { name: s.customer.name, tier: s.customer.tier as Tier, contractStatus: s.customer.contract.status } : null,
    tickets: s.tickets,
  };
}

setInterval(() => {
  const cutoff = Date.now() - config.sessionTtlMs;
  for (const [id, s] of sessions) if (s.lastSeen < cutoff) sessions.delete(id);
}, 60_000).unref();
