import { useRef, useState, useCallback } from "react";
import {
  BACKEND_URL,
  VOICE_ID,
  MODEL_ID,
  SAMPLE_RATE,
  DEFAULT_TTL,
} from "../cartesia.config";

export function useCartesiaTTS() {
  // ── Token state
  const [accessToken, setAccessToken] = useState(null);
  const [tokenMeta, setTokenMeta]     = useState(null);

  // ── Playback state
  const [status, setStatus]   = useState("idle");
  const [metrics, setMetrics] = useState({ ttfa: null, chunks: 0, bytes: 0, total: null });
  const [log, setLog]         = useState([]);

  // ── Refs
  const wsRef            = useRef(null);
  const preWsRef         = useRef(null);
  const wsUrlRef         = useRef(null);
  const audioCtxRef      = useRef(null);
  const nextStartTimeRef = useRef(0);
  const startPerfRef     = useRef(0);
  const firstAudioRef    = useRef(false);
  const refreshTimerRef  = useRef(null);
  const statusRef        = useRef("idle");

  // ── Pending log buffer: batch log writes so they don't fire a React
  //    re-render on every audio chunk (which competes with audio scheduling)
  const pendingLogsRef   = useRef([]);
  const logFlushTimer    = useRef(null);

  const updateStatus = useCallback((s) => {
    statusRef.current = s;
    setStatus(s);
  }, []);

  // ─── Logging — batched to avoid per-chunk React re-renders ────────────────
  // Flushes are scheduled via setTimeout(0) so they never block the
  // onmessage handler. Critical path logs (token fetch, errors) call
  // flushLogs() directly to appear immediately.
  const flushLogs = useCallback(() => {
    if (logFlushTimer.current) {
      clearTimeout(logFlushTimer.current);
      logFlushTimer.current = null;
    }
    const batch = pendingLogsRef.current.splice(0);
    if (batch.length) setLog(prev => [...prev, ...batch]);
  }, []);

  const addLog = useCallback((msg, type = "info", immediate = false) => {
    const ts = new Date().toISOString().slice(11, 23);
    pendingLogsRef.current.push({ ts, msg, type });
    if (immediate) {
      flushLogs();
    } else if (!logFlushTimer.current) {
      // Coalesce all logs within the same event-loop turn
      logFlushTimer.current = setTimeout(flushLogs, 0);
    }
  }, [flushLogs]);

  const clearLog = useCallback(() => {
    pendingLogsRef.current = [];
    setLog([]);
  }, []);

  // ─── Helpers ──────────────────────────────────────────────────────────────
  const openStandbySocket = useCallback((wsUrl) => {
    if (preWsRef.current &&
        (preWsRef.current.readyState === WebSocket.OPEN ||
         preWsRef.current.readyState === WebSocket.CONNECTING)) {
      return; // already have one coming up, don't double-open
    }
    const ws = new WebSocket(wsUrl);
    ws.onopen  = () => addLog("✓ Standby WebSocket ready", "ok");
    ws.onclose = () => { preWsRef.current = null; };
    ws.onerror = () => { preWsRef.current = null; };
    preWsRef.current = ws;
  }, [addLog]);

  const sendChunks = useCallback((ws, chunks, contextId) => {
    // OPTIMISATION: send the first chunk immediately, then the rest in
    // microtasks. Cartesia starts synthesis on chunk 1 while remaining
    // JSON is still being serialised.
    const send = (chunk, i) => ws.send(JSON.stringify({
      model_id:      MODEL_ID,
      transcript:    chunk,
      voice:         { mode: "id", id: VOICE_ID },
      output_format: { container: "raw", encoding: "pcm_f32le", sample_rate: SAMPLE_RATE },
      context_id:    contextId,
      continue:      i !== chunks.length - 1,
      language:      "en",
    }));

    // First chunk goes out synchronously — lowest possible latency
    send(chunks[0], 0);

    // Rest go out as fast as possible without blocking
    for (let i = 1; i < chunks.length; i++) {
      const idx = i;
      queueMicrotask(() => send(chunks[idx], idx));
    }
  }, []);

  // ─── 1. Fetch access token ────────────────────────────────────────────────
  const fetchToken = useCallback(async (ttl = DEFAULT_TTL) => {
    addLog(`Fetching access token from ${BACKEND_URL}/token …`, "info", true);
    const t0 = performance.now();
    try {
      const resp = await fetch(`${BACKEND_URL}/token`, {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ expires_in: ttl, grant_tts: true }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      const data    = await resp.json();
      const elapsed = (performance.now() - t0).toFixed(1);

      setAccessToken(data.access_token);
      wsUrlRef.current = data.ws_url;

      // Pre-warm standby socket immediately after token arrives
      openStandbySocket(data.ws_url);

      // Create AudioContext now — no .suspend(), browser handles that.
      // .resume() in speak() (in user-gesture stack) is what unlocks it.
      if (!audioCtxRef.current || audioCtxRef.current.state === "closed") {
        audioCtxRef.current = new AudioContext({ sampleRate: SAMPLE_RATE });
      }

      setTokenMeta({ exp: data.expires_in, fetchMs: elapsed });
      addLog(`✓ Token received (expires in ${data.expires_in}s, fetch ${elapsed}ms)`, "ok", true);

      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => {
        addLog("⟳ Auto-refreshing token…", "warn", true);
        fetchToken(ttl);
      }, (ttl - 10) * 1000);

    } catch (err) {
      addLog(`✗ Token fetch failed: ${err.message}`, "error", true);
    }
  }, [addLog, openStandbySocket]);

  // ─── 2. Speak ─────────────────────────────────────────────────────────────
  const speak = useCallback(async (text) => {
    if (!wsUrlRef.current) {
      addLog("No token — fetch one first!", "warn", true);
      return;
    }

    const chunks = text.split("\n").filter(Boolean);
    if (!chunks.length) { addLog("No text to synthesise", "warn", true); return; }

    // OPTIMISATION: resume AudioContext FIRST, measure TTFA only after
    // resume() completes — so audio-stack init time is excluded from TTFA.
    if (audioCtxRef.current?.state === "suspended") {
      await audioCtxRef.current.resume();
    }

    // Reset only after resume() so nextStartTimeRef reflects the real clock
    nextStartTimeRef.current = audioCtxRef.current.currentTime;
    firstAudioRef.current    = false;
    // Clock starts AFTER resume() so we're measuring network + synthesis only
    startPerfRef.current     = performance.now();

    setMetrics({ ttfa: null, chunks: 0, bytes: 0, total: null });
    updateStatus("connecting");
    addLog("Connecting to Cartesia…", "info", true);

    let ws;
    let localChunks = 0;
    let localBytes  = 0;
    const contextId = crypto.randomUUID();

    const attachHandlers = (socket) => {
      socket.onmessage = (evt) => {
        let msg;
        try { msg = JSON.parse(evt.data); }
        catch { addLog(`Unparseable frame: ${evt.data}`, "warn"); return; }

        if (msg.type === "chunk" && msg.data) {
          const pcmBytes = base64ToUint8Array(msg.data);
          localChunks++;
          localBytes += pcmBytes.byteLength;

          if (!firstAudioRef.current) {
            firstAudioRef.current = true;
            const ttfa = (performance.now() - startPerfRef.current).toFixed(1);
            addLog(`🔊 First audio at ${ttfa} ms (TTFA)`, "ok", true);
            setMetrics(m => ({ ...m, ttfa, chunks: localChunks, bytes: localBytes }));
          } else {
            // Batch per-chunk metric updates — no immediate flush needed
            setMetrics(m => ({ ...m, chunks: localChunks, bytes: localBytes }));
          }

          scheduleAudioChunk(pcmBytes, audioCtxRef.current, nextStartTimeRef);

        } else if (msg.type === "done") {
          const total = (performance.now() - startPerfRef.current).toFixed(1);
          addLog(
            `✓ Done — ${total}ms · ${localChunks} chunks · ${(localBytes / 1024).toFixed(1)} KB`,
            "ok", true
          );
          setMetrics(m => ({ ...m, chunks: localChunks, bytes: localBytes, total }));
          updateStatus("done");
          wsRef.current = null;

        } else if (msg.type === "error") {
          addLog(`✗ Cartesia error: ${msg.error}`, "error", true);
          updateStatus("error");
        }
        // "timestamps" and "flush_done" silently ignored
      };

      socket.onerror = () => {
        addLog("✗ WebSocket error — check DevTools (F12)", "error", true);
        updateStatus("error");
      };

      socket.onclose = (e) => {
        addLog(`WebSocket closed (code ${e.code})`);
        if (statusRef.current !== "done" && statusRef.current !== "error") {
          updateStatus("idle");
        }
      };
    };

    if (preWsRef.current?.readyState === WebSocket.OPEN) {
      ws = preWsRef.current;
      preWsRef.current = null;
      wsRef.current = ws;

      // Replenish standby immediately so next speak() is also fast
      openStandbySocket(wsUrlRef.current);

      attachHandlers(ws);
      addLog("✓ Using pre-opened WebSocket", "ok", true);
      updateStatus("sending");
      sendChunks(ws, chunks, contextId);
      updateStatus("receiving");

    } else {
      addLog("Standby socket not ready — opening fresh…", "warn", true);
      ws = new WebSocket(wsUrlRef.current);
      attachHandlers(ws);

      ws.onopen = () => {
        wsRef.current = ws;
        addLog("✓ Fresh WebSocket connected", "ok", true);
        updateStatus("sending");
        sendChunks(ws, chunks, contextId);
        updateStatus("receiving");
      };
    }

  }, [addLog, updateStatus, openStandbySocket, sendChunks]);

  // ─── Stop ─────────────────────────────────────────────────────────────────
  const stop = useCallback(() => {
    if (wsRef.current)    { wsRef.current.close();    wsRef.current    = null; }
    if (preWsRef.current) { preWsRef.current.close(); preWsRef.current = null; }
    if (audioCtxRef.current) {
      audioCtxRef.current.close();
      audioCtxRef.current = null;
    }
    updateStatus("idle");
    addLog("Playback stopped", "info", true);
  }, [addLog, updateStatus]);

  return {
    accessToken, tokenMeta, fetchToken,
    speak, stop, status, metrics,
    log, clearLog,
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function base64ToUint8Array(b64) {
  const binary = atob(b64);
  const bytes  = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function scheduleAudioChunk(pcmBytes, audioCtx, nextStartTimeRef) {
  const floats = new Float32Array(
    pcmBytes.buffer,
    pcmBytes.byteOffset,
    pcmBytes.byteLength / 4
  );
  const buffer = audioCtx.createBuffer(1, floats.length, SAMPLE_RATE);
  buffer.getChannelData(0).set(floats);

  const source = audioCtx.createBufferSource();
  source.buffer = buffer;
  source.connect(audioCtx.destination);

  const LOOKAHEAD = 0.005; // 5ms hardware scheduling buffer
  const startAt = Math.max(audioCtx.currentTime + LOOKAHEAD, nextStartTimeRef.current);
  source.start(startAt);
  nextStartTimeRef.current = startAt + buffer.duration;
}
