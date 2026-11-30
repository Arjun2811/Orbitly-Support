import { useCallback, useEffect, useRef, useState } from "react";

export type VoiceState = "off" | "listening" | "thinking" | "speaking";

interface Opts {
  /** A complete user utterance (after a short silence). */
  onUtterance: (text: string) => void;
  /** User started talking while the agent was thinking/speaking. */
  onBargeIn: () => void;
}

const SR: any = typeof window !== "undefined" ? (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition : undefined;
const END_OF_UTTERANCE_MS = 750;
const BARGE_IN_MIN_WORDS = 2;

/**
 * Browser-native voice loop:
 *  - STT: Web Speech API (continuous, interim results) → live transcript
 *  - TTS: speechSynthesis, fed sentence-by-sentence while tokens stream in,
 *         so the agent starts talking before the full answer exists
 *  - Waveform: getUserMedia → AnalyserNode (mic), boundary-driven pulse (agent)
 *  - Barge-in: if the user speaks ≥2 words while the agent is thinking or
 *    speaking, we cancel TTS and abort the in-flight request immediately.
 *    An overlap filter ignores the mic picking up our own TTS (echo).
 */
export function useVoice(opts: Opts) {
  const supported = !!SR && typeof window !== "undefined" && "speechSynthesis" in window;
  const [state, _setState] = useState<VoiceState>("off");
  const [interim, setInterim] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [recentlyInterrupted, setRecentlyInterrupted] = useState(false);
  const interruptTimer = useRef<number | null>(null);

  const stateRef = useRef<VoiceState>("off");
  const setState = useCallback((s: VoiceState) => {
    stateRef.current = s;
    _setState(s);
  }, []);
  const optsRef = useRef(opts);
  useEffect(() => {
    optsRef.current = opts;
  });

  const recRef = useRef<any>(null);
  const activeRef = useRef(false);
  const pendingFinal = useRef("");
  const flushTimer = useRef<number | null>(null);

  // mic analysis
  const analyserRef = useRef<AnalyserNode | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const agentPulse = useRef(0); // 0..1, decays; bumped on TTS word boundaries

  // TTS
  const ttsGen = useRef(0);
  const ttsBuffer = useRef("");
  const ttsPending = useRef(0);
  const ttsStreamEnded = useRef(true);
  const spokenWords = useRef<Set<string>>(new Set());
  const voiceRef = useRef<SpeechSynthesisVoice | null>(null);

  useEffect(() => {
    if (!supported) return;
    const pick = () => {
      const vs = speechSynthesis.getVoices().filter((v) => v.lang.startsWith("en"));
      voiceRef.current =
        vs.find((v) => /Google US English/.test(v.name)) ?? vs.find((v) => /Samantha|Ava|Natural|Neural/.test(v.name)) ?? vs.find((v) => v.lang === "en-US") ?? vs[0] ?? null;
    };
    pick();
    speechSynthesis.onvoiceschanged = pick;
  }, [supported]);

  // ───────────── TTS ─────────────
  const cancelSpeech = useCallback(() => {
    ttsGen.current++;
    ttsBuffer.current = "";
    ttsPending.current = 0;
    ttsStreamEnded.current = true;
    if (supported) speechSynthesis.cancel();
  }, [supported]);

  const maybeDoneSpeaking = useCallback(() => {
    if (ttsPending.current === 0 && ttsStreamEnded.current && activeRef.current && stateRef.current !== "listening") setState("listening");
  }, [setState]);

  const speak = useCallback((sentence: string, gen: number) => {
    const clean = toSpeech(sentence);
    if (!clean) return;
    const u = new SpeechSynthesisUtterance(clean);
    if (voiceRef.current) u.voice = voiceRef.current;
    u.rate = 1.07;
    ttsPending.current++;
    u.onstart = () => {
      if (gen !== ttsGen.current) return;
      spokenWords.current = new Set([...spokenWords.current, ...words(clean)].slice(-60));
      setState("speaking");
    };
    u.onboundary = () => {
      agentPulse.current = 1;
    };
    const done = () => {
      if (gen !== ttsGen.current) return;
      ttsPending.current = Math.max(0, ttsPending.current - 1);
      maybeDoneSpeaking();
    };
    u.onend = done;
    u.onerror = done;
    speechSynthesis.speak(u);
  }, [setState, maybeDoneSpeaking]);

  /** Bind a streaming response to the speaker. Stale responses (interrupted turns) are ignored. */
  const beginResponse = useCallback(() => {
    cancelSpeech();
    const gen = ttsGen.current;
    ttsStreamEnded.current = false;
    spokenWords.current = new Set();
    const drain = (final: boolean) => {
      // Split on sentence ends followed by whitespace (so "$1.50" or "v2.1" don't split) or newlines.
      const re = /([\s\S]*?(?:[.!?](?=\s)|\n))/;
      let m: RegExpMatchArray | null;
      while ((m = ttsBuffer.current.match(re)) && m[1].trim().length > 0) {
        ttsBuffer.current = ttsBuffer.current.slice(m[1].length);
        speak(m[1], gen);
      }
      if (final && ttsBuffer.current.trim()) {
        speak(ttsBuffer.current, gen);
        ttsBuffer.current = "";
      }
    };
    return {
      push(t: string) {
        if (gen !== ttsGen.current) return;
        ttsBuffer.current += t;
        drain(false);
      },
      reset() {
        if (gen !== ttsGen.current) return;
        speechSynthesis.cancel();
        ttsPending.current = 0;
        ttsBuffer.current = "";
      },
      end() {
        if (gen !== ttsGen.current) return;
        drain(true);
        ttsStreamEnded.current = true;
        maybeDoneSpeaking();
      },
    };
  }, [cancelSpeech, speak, maybeDoneSpeaking]);

  // ───────────── STT + barge-in ─────────────
  const isEcho = useCallback((text: string) => {
    if (stateRef.current !== "speaking") return false;
    const ws = words(text);
    if (!ws.length) return true;
    const overlap = ws.filter((w) => spokenWords.current.has(w)).length / ws.length;
    return overlap >= 0.6;
  }, []);

  const bargeIn = useCallback(() => {
    cancelSpeech();
    optsRef.current.onBargeIn();
    setRecentlyInterrupted(true);
    if (interruptTimer.current) clearTimeout(interruptTimer.current);
    interruptTimer.current = window.setTimeout(() => setRecentlyInterrupted(false), 2500);
    setState("listening");
  }, [cancelSpeech, setState]);

  const flush = useCallback(() => {
    flushTimer.current = null;
    const text = pendingFinal.current.trim();
    pendingFinal.current = "";
    setInterim("");
    if (!text) return;
    if (stateRef.current === "speaking" || stateRef.current === "thinking") bargeIn();
    setState("thinking");
    optsRef.current.onUtterance(text);
  }, [bargeIn, setState]);

  const start = useCallback(async () => {
    if (!supported) {
      setError("Voice needs the Web Speech API. Please use Chrome or Edge.");
      return;
    }
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      streamRef.current = stream;
      const ctx = new AudioContext();
      ctxRef.current = ctx;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(analyser);
      analyserRef.current = analyser;
    } catch {
      setError("Microphone permission was denied.");
      return;
    }

    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = "en-US";
    rec.onresult = (ev: any) => {
      let interimText = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const r = ev.results[i];
        const t = r[0].transcript;
        if (r.isFinal) {
          if (!isEcho(t)) pendingFinal.current += " " + t;
        } else interimText += t;
      }
      const heard = (pendingFinal.current + " " + interimText).trim();
      if (interimText && isEcho(interimText) && !pendingFinal.current) return;
      setInterim(heard);
      // Barge-in as soon as we're confident the user is talking (not at end of utterance).
      if ((stateRef.current === "speaking" || stateRef.current === "thinking") && words(heard).length >= BARGE_IN_MIN_WORDS && !isEcho(heard)) bargeIn();
      if (flushTimer.current) clearTimeout(flushTimer.current);
      if (pendingFinal.current.trim()) flushTimer.current = window.setTimeout(flush, END_OF_UTTERANCE_MS);
    };
    rec.onerror = (e: any) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        setError("Speech recognition was blocked by the browser.");
        activeRef.current = false;
        setState("off");
      }
    };
    rec.onend = () => {
      // Chrome ends continuous recognition after silence; keep it alive while voice mode is on.
      if (activeRef.current) {
        try {
          rec.start();
        } catch {
          /* already started */
        }
      }
    };
    recRef.current = rec;
    activeRef.current = true;
    rec.start();
    setState("listening");
  }, [supported, isEcho, bargeIn, flush, setState]);

  const stop = useCallback(() => {
    activeRef.current = false;
    recRef.current?.stop();
    recRef.current = null;
    cancelSpeech();
    streamRef.current?.getTracks().forEach((t) => t.stop());
    ctxRef.current?.close().catch(() => {});
    analyserRef.current = null;
    if (flushTimer.current) clearTimeout(flushTimer.current);
    pendingFinal.current = "";
    setInterim("");
    setState("off");
  }, [cancelSpeech, setState]);

  useEffect(() => () => stop(), [stop]);

  return { supported, state, interim, error, recentlyInterrupted, start, stop, beginResponse, cancelSpeech, analyserRef, agentPulse };
}

function words(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9\s']/g, " ").split(/\s+/).filter((w) => w.length > 1);
}

/** Markdown → speakable text. */
function toSpeech(s: string) {
  return s
    .replace(/\[[^\]]*›[^\]]*\]/g, "") // inline citations like [Refund Policy › Pro plan refunds]
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`#>|]/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/⚠️/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
