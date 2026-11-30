import { useEffect, useRef } from "react";
import type { VoiceState } from "../hooks/useVoice";

/**
 * Live mic waveform (time-domain from the AnalyserNode) while the user can
 * talk, plus a pulsing bar visualizer while the agent speaks (speechSynthesis
 * audio can't be tapped, so it's driven by word-boundary events).
 */
export function Waveform({ analyserRef, agentPulse, state }: { analyserRef: React.RefObject<AnalyserNode | null>; agentPulse: React.RefObject<number>; state: VoiceState }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    const canvas = canvasRef.current!;
    const g = canvas.getContext("2d")!;
    let raf = 0;
    const data = new Uint8Array(1024);
    const bars = new Array(48).fill(0);
    let t = 0;

    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== w * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      t += 1;

      const s = stateRef.current;
      const an = analyserRef.current;
      if (s === "speaking") {
        agentPulse.current = Math.max(0.25, (agentPulse.current ?? 0) * 0.94);
        const bw = w / bars.length;
        for (let i = 0; i < bars.length; i++) {
          const target = agentPulse.current * (0.35 + 0.65 * Math.abs(Math.sin(t / 9 + i * 0.55) * Math.cos(t / 23 + i * 0.21)));
          bars[i] += (target - bars[i]) * 0.25;
          const bh = Math.max(3, bars[i] * h * 0.9);
          g.fillStyle = "#7c5cff";
          g.beginPath();
          g.roundRect(i * bw + bw * 0.2, (h - bh) / 2, bw * 0.6, bh, 3);
          g.fill();
        }
      } else if (an) {
        an.getByteTimeDomainData(data);
        let rms = 0;
        for (let i = 0; i < data.length; i++) rms += ((data[i] - 128) / 128) ** 2;
        rms = Math.sqrt(rms / data.length);
        g.lineWidth = 2.5;
        g.strokeStyle = s === "thinking" ? "#9aa3b2" : rms > 0.04 ? "#16a34a" : "#3b82f6";
        g.beginPath();
        const step = data.length / w;
        for (let x = 0; x < w; x++) {
          const v = (data[Math.floor(x * step)] - 128) / 128;
          const y = h / 2 + v * h * 1.6;
          if (x === 0) g.moveTo(x, y);
          else g.lineTo(x, y);
        }
        g.stroke();
      } else {
        g.strokeStyle = "#cbd2dc";
        g.beginPath();
        g.moveTo(0, h / 2);
        g.lineTo(w, h / 2);
        g.stroke();
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [analyserRef, agentPulse]);

  return <canvas ref={canvasRef} className="waveform" />;
}
