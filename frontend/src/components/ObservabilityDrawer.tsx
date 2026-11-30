import { useMemo, useState } from "react";
import type { ChaosSettings, LlmCallTrace, TurnTrace } from "../types";

const fmtMs = (ms?: number) => (ms === undefined ? "–" : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`);
const fmtUsd = (n: number) => (n < 0.01 ? `$${n.toFixed(5)}` : `$${n.toFixed(4)}`);
const fmtK = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

export function ObservabilityDrawer(props: {
  open: boolean;
  onClose: () => void;
  turns: TurnTrace[];
  liveCalls: LlmCallTrace[];
  busy: boolean;
  chaos: ChaosSettings;
  setChaos: (c: ChaosSettings) => void;
  sessionId: string;
}) {
  const [tab, setTab] = useState<"turn" | "session" | "chaos">("turn");
  // A manual selection only sticks until the next turn arrives; then we follow the latest turn again.
  const [selection, setSelection] = useState<{ id: string; atCount: number } | null>(null);
  const turns = props.turns;
  const latest = turns.at(-1);
  const turn = (selection && selection.atCount === turns.length && turns.find((t) => t.turnId === selection.id)) || latest;
  const setSelected = (id: string) => setSelection({ id, atCount: turns.length });

  const session = useMemo(() => {
    const calls = turns.flatMap((t) => t.llmCalls);
    const agentCalls = calls.filter((c) => c.purpose === "agent");
    const input = calls.reduce((s, c) => s + c.inputTokens + c.cacheReadTokens + c.cacheWriteTokens, 0);
    const cached = calls.reduce((s, c) => s + c.cacheReadTokens, 0);
    const ttfts = turns.map((t) => t.ttftMs).filter((x): x is number => x !== undefined);
    return {
      cost: calls.reduce((s, c) => s + c.costUsd, 0),
      input,
      output: calls.reduce((s, c) => s + c.outputTokens, 0),
      cacheHit: input ? cached / input : 0,
      calls: calls.length,
      agentCalls: agentCalls.length,
      avgTtft: ttfts.length ? ttfts.reduce((a, b) => a + b, 0) / ttfts.length : undefined,
      p50Turn: median(turns.filter((t) => t.endedAt).map((t) => t.endedAt! - t.startedAt)),
      escalations: turns.filter((t) => t.status === "escalated").length,
      degraded: turns.filter((t) => t.status === "degraded").length,
    };
  }, [turns]);

  return (
    <aside className={`drawer ${props.open ? "drawer-open" : ""}`} aria-hidden={!props.open}>
      <div className="drawer-head">
        <strong>Observability</strong>
        <div className="tabs">
          {(["turn", "session", "chaos"] as const).map((t) => (
            <button key={t} className={tab === t ? "tab-active" : ""} onClick={() => setTab(t)}>
              {t === "turn" ? "Turn trace" : t === "session" ? "Session" : "Resilience lab"}
            </button>
          ))}
        </div>
        <button className="btn-ghost" onClick={props.onClose} aria-label="Close">
          ✕
        </button>
      </div>

      <div className="drawer-body">
        {tab === "turn" && (
          <>
            {props.busy && props.liveCalls.length > 0 && (
              <section>
                <h4>Live (in-flight turn)</h4>
                <CallsTable calls={props.liveCalls} />
              </section>
            )}
            {!turn ? (
              <p className="muted">Send a message to see its trace.</p>
            ) : (
              <>
                <div className="turn-picker">
                  <select value={turn.turnId} onChange={(e) => setSelected(e.target.value)}>
                    {turns.map((t, i) => (
                      <option key={t.turnId} value={t.turnId}>
                        #{i + 1} [{t.channel}] {t.userText.slice(0, 50)}
                      </option>
                    ))}
                  </select>
                  <span className={`badge status-${turn.status}`}>{turn.status}</span>
                </div>

                <div className="kpis">
                  <Kpi label="Time to first token" value={fmtMs(turn.ttftMs)} />
                  <Kpi label="Total latency" value={fmtMs(turn.endedAt ? turn.endedAt - turn.startedAt : undefined)} />
                  <Kpi label="Tokens in / out" value={`${fmtK(turn.totals.inputTokens + turn.totals.cacheReadTokens)} / ${fmtK(turn.totals.outputTokens)}`} />
                  <Kpi label="Est. cost" value={fmtUsd(turn.totals.costUsd)} />
                </div>

                <section>
                  <h4>Execution waterfall</h4>
                  <Waterfall turn={turn} />
                </section>

                <section>
                  <h4>Guardrails</h4>
                  {turn.guardrails.length === 0 && <p className="muted">None recorded.</p>}
                  <ul className="guardrails">
                    {turn.guardrails.map((g, i) => (
                      <li key={i} className={`gr gr-${g.result}`}>
                        <span className="gr-result">{g.result}</span>
                        <span className="gr-name">{g.name}</span>
                        <span className="gr-detail">{g.detail}</span>
                      </li>
                    ))}
                  </ul>
                </section>

                {turn.retrievals.length > 0 && (
                  <section>
                    <h4>Retrieval</h4>
                    {turn.retrievals.map((r, i) => (
                      <div key={i} className="retrieval">
                        <div className="retrieval-head">
                          <code>“{r.query}”</code> tier=<b>{r.tier ?? "any"}</b> · {r.store} · {fmtMs(r.latencyMs)} ·{" "}
                          <span className={`band band-${r.confidenceBand}`}>
                            {r.confidenceBand} ({r.confidence.toFixed(3)})
                          </span>
                        </div>
                        <table>
                          <thead>
                            <tr>
                              <th>Chunk</th>
                              <th>cosine</th>
                              <th>bm25</th>
                              <th>rrf</th>
                            </tr>
                          </thead>
                          <tbody>
                            {r.hits.map((h) => (
                              <tr key={h.id} title={h.body}>
                                <td>
                                  {h.title} › {h.section}
                                </td>
                                <td>{h.dense ? h.dense.toFixed(3) : "–"}</td>
                                <td>{h.bm25 ? h.bm25.toFixed(2) : "–"}</td>
                                <td>{h.fused.toFixed(4)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ))}
                  </section>
                )}

                <section>
                  <h4>Model calls</h4>
                  <CallsTable calls={turn.llmCalls} />
                </section>

                <section>
                  <h4>Prompt trace</h4>
                  {turn.llmCalls.map((c) => (
                    <details key={c.id} className="trace">
                      <summary>
                        {c.purpose}
                        {c.iteration !== undefined ? ` #${c.iteration + 1}` : ""} · {c.model} · stop={String(c.stopReason)}
                      </summary>
                      {c.thinkingSummary && (
                        <>
                          <h5>Reasoning summary</h5>
                          <pre>{c.thinkingSummary}</pre>
                        </>
                      )}
                      <h5>Request</h5>
                      <pre>{JSON.stringify(c.request, null, 2)}</pre>
                      <h5>Response</h5>
                      <pre>{JSON.stringify(c.response, null, 2)}</pre>
                    </details>
                  ))}
                </section>
              </>
            )}
          </>
        )}

        {tab === "session" && (
          <>
            <div className="kpis">
              <Kpi label="Session cost" value={fmtUsd(session.cost)} />
              <Kpi label="Tokens in / out" value={`${fmtK(session.input)} / ${fmtK(session.output)}`} />
              <Kpi label="Prompt-cache hit" value={`${Math.round(session.cacheHit * 100)}%`} />
              <Kpi label="Avg TTFT" value={fmtMs(session.avgTtft)} />
              <Kpi label="Median turn" value={fmtMs(session.p50Turn)} />
              <Kpi label="Model calls" value={`${session.calls} (${session.agentCalls} agent)`} />
              <Kpi label="Escalations" value={String(session.escalations)} />
              <Kpi label="Degraded turns" value={String(session.degraded)} />
            </div>
            <section>
              <h4>Turns</h4>
              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>ch</th>
                    <th>status</th>
                    <th>TTFT</th>
                    <th>total</th>
                    <th>cost</th>
                  </tr>
                </thead>
                <tbody>
                  {turns.map((t, i) => (
                    <tr
                      key={t.turnId}
                      className="clickable"
                      onClick={() => {
                        setSelected(t.turnId);
                        setTab("turn");
                      }}
                    >
                      <td>{i + 1}</td>
                      <td>{t.channel === "voice" ? "🎙" : "💬"}</td>
                      <td>{t.status}</td>
                      <td>{fmtMs(t.ttftMs)}</td>
                      <td>{fmtMs(t.endedAt ? t.endedAt - t.startedAt : undefined)}</td>
                      <td>{fmtUsd(t.totals.costUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
            <p className="muted small">Session {props.sessionId}</p>
          </>
        )}

        {tab === "chaos" && <ChaosPanel chaos={props.chaos} setChaos={props.setChaos} />}
      </div>
    </aside>
  );
}

function ChaosPanel({ chaos, setChaos }: { chaos: ChaosSettings; setChaos: (c: ChaosSettings) => void }) {
  return (
    <div className="chaos">
      <p className="muted">Inject failures into the next turns to exercise retries, model fallback and degraded mode. Settings apply to every message until reset.</p>
      <label>
        Upstream LLM failure (first agent call)
        <select value={chaos.llmFailure} onChange={(e) => setChaos({ ...chaos, llmFailure: e.target.value as ChaosSettings["llmFailure"] })}>
          <option value="none">None</option>
          <option value="rate_limit">429 rate limit → retry with backoff</option>
          <option value="overloaded">529 overloaded → retry with backoff</option>
          <option value="timeout">Timeout → retry</option>
          <option value="outage">Full outage → retries → fallback model → degraded mode</option>
        </select>
      </label>
      <label>
        Random tool failure rate: <b>{Math.round(chaos.toolFailureRate * 100)}%</b>
        <input type="range" min={0} max={0.9} step={0.1} value={chaos.toolFailureRate} onChange={(e) => setChaos({ ...chaos, toolFailureRate: Number(e.target.value) })} />
      </label>
      <label>
        Hard-fail a tool (every retry fails)
        <select value={chaos.breakTool} onChange={(e) => setChaos({ ...chaos, breakTool: e.target.value })}>
          <option value="">None</option>
          <option value="verify_identity">verify_identity</option>
          <option value="get_subscription">get_subscription</option>
          <option value="get_contract_status">get_contract_status</option>
          <option value="search_knowledge_base">search_knowledge_base</option>
          <option value="execute_action">execute_action</option>
        </select>
      </label>
      <button className="btn-ghost" onClick={() => setChaos({ llmFailure: "none", toolFailureRate: 0, breakTool: "" })}>
        Reset all
      </button>
    </div>
  );
}

function CallsTable({ calls }: { calls: LlmCallTrace[] }) {
  if (!calls.length) return <p className="muted">No model calls.</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>call</th>
          <th>model</th>
          <th>TTFT</th>
          <th>latency</th>
          <th>in</th>
          <th>cached</th>
          <th>out</th>
          <th>cost</th>
        </tr>
      </thead>
      <tbody>
        {calls.map((c) => (
          <tr key={c.id}>
            <td>
              {c.purpose}
              {c.iteration !== undefined ? ` #${c.iteration + 1}` : ""}
              {c.attempts > 1 ? <span className="badge badge-warn">×{c.attempts}</span> : null}
            </td>
            <td title={c.fallbackFrom ? `fallback from ${c.fallbackFrom}` : ""}>
              {c.model.replace("claude-", "")}
              {c.fallbackFrom ? " ⤵" : ""}
            </td>
            <td>{fmtMs(c.ttftMs)}</td>
            <td>{fmtMs(c.latencyMs)}</td>
            <td>{fmtK(c.inputTokens + c.cacheWriteTokens)}</td>
            <td>{fmtK(c.cacheReadTokens)}</td>
            <td>{fmtK(c.outputTokens)}</td>
            <td>{fmtUsd(c.costUsd)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Gantt-style view of the turn: each step positioned at its server-stamped start offset. */
function Waterfall({ turn }: { turn: TurnTrace }) {
  const lastStepEnd = Math.max(0, ...turn.steps.map((s) => (s.at ?? 0) + (s.ms ?? 0)));
  const total = Math.max(1, turn.endedAt ? turn.endedAt - turn.startedAt : lastStepEnd);
  return (
    <div className="waterfall">
      {turn.steps.map((s) => {
        const start = s.at ?? 0;
        const ms = s.ms ?? 0;
        return (
          <div key={s.id} className={`wf-row wf-${s.status}`} title={s.detail}>
            <span className="wf-label">{s.label}</span>
            <span className="wf-track">
              <span className={`wf-bar wf-kind-${s.kind}`} style={{ left: `${(start / total) * 100}%`, width: `${Math.max(0.8, (ms / total) * 100)}%` }} />
            </span>
            <span className="wf-ms">{fmtMs(s.ms)}</span>
          </div>
        );
      })}
    </div>
  );
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="kpi">
      <div className="kpi-value">{value}</div>
      <div className="kpi-label">{label}</div>
    </div>
  );
}

function median(xs: number[]) {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
