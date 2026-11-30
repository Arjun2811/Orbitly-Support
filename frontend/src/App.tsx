import { useEffect, useState } from "react";
import { useAgent } from "./hooks/useAgent";
import { useVoice } from "./hooks/useVoice";
import { MessageList } from "./components/MessageList";
import { VoicePanel } from "./components/VoicePanel";
import { ObservabilityDrawer } from "./components/ObservabilityDrawer";
import { fetchJson } from "./lib/api";
import type { ChaosSettings } from "./types";

interface Health {
  llmConfigured: boolean;
  models: { primary: string; fast: string };
  rag: { store: string; chunks: number };
}
interface DemoAccount {
  name: string;
  email: string;
  last4: string;
  note: string;
}

export default function App() {
  const agent = useAgent();
  const [input, setInput] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [chaos, setChaos] = useState<ChaosSettings>({ llmFailure: "none", toolFailureRate: 0, breakTool: "" });
  const [health, setHealth] = useState<Health | null | "down">(null);
  const [accounts, setAccounts] = useState<DemoAccount[]>([]);
  const [showAccounts, setShowAccounts] = useState(false);

  useEffect(() => {
    fetchJson<Health>("/api/health").then((h) => setHealth(h ?? "down"));
    fetchJson<DemoAccount[]>("/api/demo-accounts").then((a) => a && setAccounts(a));
  }, []);

  const voice = useVoice({
    onUtterance: (text) => {
      const speaker = voice.beginResponse();
      agent.send(text, "voice", chaos, {
        onToken: speaker.push,
        onReset: speaker.reset,
        onEnd: speaker.end,
      });
    },
    // User talked over the agent: stop audio (done in the hook) and cancel the in-flight turn.
    onBargeIn: () => agent.stop(),
  });
  const voiceOn = voice.state !== "off";

  const sendText = (text: string) => {
    if (!text.trim()) return;
    voice.cancelSpeech();
    agent.send(text.trim(), "chat", chaos);
    setInput("");
  };

  const lastAssistant = [...agent.messages].reverse().find((m) => m.role === "assistant");
  const chaosActive = chaos.llmFailure !== "none" || chaos.toolFailureRate > 0 || !!chaos.breakTool;

  return (
    <div className={`app ${drawerOpen ? "with-drawer" : ""}`}>
      <header className="topbar">
        <div className="brand">
          <span className="logo">◐</span> Orbitly <span className="muted">Support</span>
        </div>
        {agent.customer && (
          <div className="customer-chip" title="Verified customer for this session">
            ✓ {agent.customer.name} · <b className={`tier tier-${agent.customer.tier}`}>{agent.customer.tier}</b> · contract {agent.customer.contractStatus}
          </div>
        )}
        <div className="spacer" />
        {health === "down" && <span className="badge badge-warn">Backend unreachable</span>}
        {health && health !== "down" && !health.llmConfigured && <span className="badge badge-warn">No API key: degraded mode</span>}
        {chaosActive && (
          <button className="badge badge-warn" onClick={() => setDrawerOpen(true)}>
            Chaos on
          </button>
        )}
        <div className="popover-wrap">
          <button className="btn-ghost" onClick={() => setShowAccounts((s) => !s)}>
            Test accounts
          </button>
          {showAccounts && (
            <div className="popover">
              <p className="muted small">Mock customers, verified with email + last 4 of phone.</p>
              {accounts.map((a) => (
                <button
                  key={a.email}
                  className="account"
                  onClick={() => {
                    setInput(`Hi, I'm ${a.name}: ${a.email}, last 4 digits ${a.last4}. `);
                    setShowAccounts(false);
                  }}
                >
                  <b>{a.name}</b> <span className="muted">{a.note}</span>
                  <code>
                    {a.email} · {a.last4}
                  </code>
                </button>
              ))}
            </div>
          )}
        </div>
        <button className="btn-ghost" onClick={agent.reset} title="Start a new session">
          New session
        </button>
        <button className={`btn-ghost ${drawerOpen ? "active" : ""}`} onClick={() => setDrawerOpen((o) => !o)}>
          ◫ Observability
        </button>
      </header>

      <main className="chat">
        <MessageList messages={agent.messages} onSuggestion={sendText} />

        {voiceOn && (
          <VoicePanel
            state={voice.state}
            interim={voice.interim}
            agentText={lastAssistant?.channel === "voice" ? lastAssistant.text : ""}
            recentlyInterrupted={voice.recentlyInterrupted}
            analyserRef={voice.analyserRef}
            agentPulse={voice.agentPulse}
            onEnd={voice.stop}
            onInterrupt={() => {
              voice.cancelSpeech();
              agent.stop();
            }}
          />
        )}

        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            sendText(input);
          }}
        >
          <button
            type="button"
            className={`mic ${voiceOn ? "mic-on" : ""}`}
            onClick={() => (voiceOn ? voice.stop() : voice.start())}
            title={voice.supported ? (voiceOn ? "End voice mode" : "Start voice mode") : "Voice requires Chrome or Edge"}
          >
            {voiceOn ? "■" : "🎙"}
          </button>
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={voiceOn ? "Voice is on. You can still type." : "Ask about billing, refunds, security, SSO…"}
            autoFocus
          />
          {agent.busy ? (
            <button type="button" className="btn-stop" onClick={agent.stop}>
              Stop
            </button>
          ) : (
            <button type="submit" className="btn-primary" disabled={!input.trim()}>
              Send
            </button>
          )}
        </form>
        {voice.error && <div className="msg-error center">{voice.error}</div>}
      </main>

      <ObservabilityDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        turns={agent.turns}
        liveCalls={agent.liveCalls}
        busy={agent.busy}
        chaos={chaos}
        setChaos={setChaos}
        sessionId={agent.sessionId}
      />
    </div>
  );
}
