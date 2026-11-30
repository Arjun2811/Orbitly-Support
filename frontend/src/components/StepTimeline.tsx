import { useState } from "react";
import type { StepEvent } from "../types";

const ICON: Record<StepEvent["status"], string> = { running: "", retrying: "↻", done: "✓", error: "✕", skipped: "–" };
const KIND: Record<StepEvent["kind"], string> = { guardrail: "🛡", llm: "✦", tool: "⚙", retrieval: "⌕", system: "●" };

/** Live agent progress, rendered inline above the assistant's answer. */
export function StepTimeline({ steps, streaming }: { steps: StepEvent[]; streaming?: boolean }) {
  const [open, setOpen] = useState(true);
  if (!steps.length) return null;
  const doneCount = steps.filter((s) => s.status === "done").length;
  const collapsed = !streaming && !open;
  return (
    <div className="timeline">
      <button className="timeline-toggle" onClick={() => setOpen((o) => !o)}>
        {streaming ? <span className="spinner" /> : "▸"} {streaming ? "Working…" : `${doneCount}/${steps.length} steps`}
        <span className="muted"> {collapsed ? "show" : "hide"}</span>
      </button>
      {!collapsed && (
        <ol>
          {steps.map((s) => (
            <li key={s.id} className={`step step-${s.status}`}>
              <span className="step-icon">{s.status === "running" ? <span className="spinner" /> : ICON[s.status]}</span>
              <span className="step-kind">{KIND[s.kind]}</span>
              <span className="step-label">{s.label}</span>
              {s.detail && <span className="step-detail">{s.detail}</span>}
              {s.ms !== undefined && <span className="step-ms">{s.ms < 1000 ? `${s.ms}ms` : `${(s.ms / 1000).toFixed(1)}s`}</span>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
