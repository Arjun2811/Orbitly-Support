import type { VoiceState } from "../hooks/useVoice";
import { Waveform } from "./Waveform";

const LABEL: Record<VoiceState, string> = {
  off: "Voice off",
  listening: "Listening…",
  thinking: "Thinking… (speak to interrupt)",
  speaking: "Speaking (talk anytime to interrupt)",
};

export function VoicePanel(props: {
  state: VoiceState;
  interim: string;
  agentText: string;
  recentlyInterrupted: boolean;
  analyserRef: React.RefObject<AnalyserNode | null>;
  agentPulse: React.RefObject<number>;
  onEnd: () => void;
  onInterrupt: () => void;
}) {
  return (
    <div className={`voice-panel voice-${props.state}`}>
      <div className="voice-head">
        <span className={`voice-dot dot-${props.state}`} />
        <strong>{LABEL[props.state]}</strong>
        {props.recentlyInterrupted && <span className="badge badge-accent">Interrupted, listening</span>}
        <div className="spacer" />
        {(props.state === "speaking" || props.state === "thinking") && (
          <button className="btn-ghost" onClick={props.onInterrupt}>
            Interrupt
          </button>
        )}
        <button className="btn-danger" onClick={props.onEnd}>
          End voice
        </button>
      </div>
      <Waveform analyserRef={props.analyserRef} agentPulse={props.agentPulse} state={props.state} />
      <div className="voice-transcripts">
        <div className="vt-row">
          <span className="vt-who">You</span>
          <span className={props.interim ? "" : "muted"}>{props.interim || (props.state === "listening" ? "Say something…" : "")}</span>
        </div>
        {props.agentText && (
          <div className="vt-row">
            <span className="vt-who agent">Orbi</span>
            <span>{props.agentText.replace(/[*#>`]/g, "").slice(-280)}</span>
          </div>
        )}
      </div>
    </div>
  );
}
