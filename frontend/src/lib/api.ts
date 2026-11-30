import type { AgentEvent, Channel, ChaosSettings } from "../types";

export const API_URL = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, "") || "http://localhost:8787";

/**
 * POST + Server-Sent Events. EventSource can't POST a body or be aborted
 * per-request, so we read the stream with fetch and parse `data:` frames.
 * Aborting the signal closes the connection, which the server treats as an
 * interruption.
 */
export async function streamChat(
  body: { sessionId: string; message: string; channel: Channel; chaos: Partial<ChaosSettings> },
  onEvent: (e: AgentEvent) => void,
  signal: AbortSignal,
) {
  const res = await fetch(`${API_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const data = frame
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (data) onEvent(JSON.parse(data) as AgentEvent);
    }
  }
}

export async function fetchSession(id: string) {
  const r = await fetch(`${API_URL}/api/session/${id}`);
  if (!r.ok) return null;
  return r.json();
}

export async function fetchJson<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${API_URL}${path}`);
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}
