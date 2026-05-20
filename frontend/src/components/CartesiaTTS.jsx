import { useState, useEffect } from "react";
import { useCartesiaTTS } from "../hooks/useCartesiaTTS";
import { DEFAULT_TTL } from "../cartesia.config";
import styles from "./CartesiaTTS.module.css";

// ─── Sub-components ───────────────────────────────────────────────────────────



function StatusDot({ status }) {
  return <span className={`${styles.dot} ${styles[`dot_${status}`]}`} />;
}

function MetricCard({ value, label }) {
  return (
    <div className={styles.metric}>
      <div className={styles.metricVal}>{value ?? "–"}</div>
      <div className={styles.metricLbl}>{label}</div>
    </div>
  );
}

function LogPanel({ entries, onClear }) {
  return (
    <div className={styles.card}>
      <div className={styles.logHeader}>
        <span className={styles.fieldLabel}>Event log</span>
        <button className={styles.btnGhost} onClick={onClear}>Clear</button>
      </div>
      <div className={styles.log}>
        {entries.map((e, i) => (
          <span key={i} className={`${styles.logLine} ${styles[`log_${e.type}`]}`}>
            [{e.ts}] {e.msg}{"\n"}
          </span>
        ))}
      </div>
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

export default function CartesiaTTS() {
  
  const [ttl, setTtl]   = useState(DEFAULT_TTL);
  const [text, setText] = useState(
    "The quick brown fox jumps over the lazy dog.\nThis is streamed chunk by chunk, just like an LLM would send it."
  );

  const {
    accessToken, tokenMeta, fetchToken,
    speak, stop, status, metrics,
    log, clearLog,
  } = useCartesiaTTS();
  useEffect(() => {
    fetchToken(ttl);
  }, []);
  const isIdle      = status === "idle" || status === "done" || status === "error";
  const isBusy      = status === "connecting" || status === "sending" || status === "receiving";
  const canSpeak    = !!accessToken && isIdle;
  const canStop     = isBusy;

  const statusLabel = {
    idle:       "Idle",
    connecting: "Connecting…",
    sending:    "Sending…",
    receiving:  "Receiving audio…",
    done:       "Done",
    error:      "Error",
  }[status] ?? "Idle";

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1 className={styles.title}>Cartesia TTS</h1>
        <p className={styles.subtitle}>
          Browser → Cartesia direct WebSocket · Minimum TTFA
        </p>
      </header>

      {/* ── Token card ── */}
      <section className={styles.card}>
        <h2 className={styles.cardTitle}>1 · Access Token</h2>

        <label className={styles.fieldLabel}>Token TTL (seconds, max 3600)</label>
        <input
          className={styles.input}
          type="number"
          min={5}
          max={3600}
          value={ttl}
          onChange={e => setTtl(Number(e.target.value))}
          style={{ width: 120 }}
        />

        <div className={styles.row}>
          <button
            className={styles.btnPrimary}
            onClick={() => fetchToken(ttl)}
          >
            🔑 {accessToken ? "Refresh Token" : "Get Access Token"}
          </button>
        </div>

        {tokenMeta && (
          <div className={styles.metrics}>
            <MetricCard value={`${tokenMeta.exp}s`}    label="Token TTL" />
            <MetricCard value={`${tokenMeta.fetchMs}ms`} label="Fetch time" />
            <div className={`${styles.metric} ${styles.metricGreen}`}>
              <div className={styles.metricVal}>✓</div>
              <div className={styles.metricLbl}>Token active</div>
            </div>
          </div>
        )}
      </section>

      {/* ── TTS card ── */}
      <section className={styles.card}>
        <h2 className={styles.cardTitle}>2 · Synthesise</h2>

        <label className={styles.fieldLabel}>
          Text chunks — one per line (mirrors LLM streaming output)
        </label>
        <textarea
          className={styles.textarea}
          value={text}
          onChange={e => setText(e.target.value)}
        />

        <div className={styles.statusRow}>
          <StatusDot status={status} />
          <span className={styles.statusText}>{statusLabel}</span>
        </div>

        <div className={styles.row}>
          <button
            className={styles.btnPrimary}
            onClick={() => speak(text)}
            disabled={!canSpeak}
          >
            ▶ Speak
          </button>
          <button
            className={styles.btnSecondary}
            onClick={stop}
            disabled={!canStop}
          >
            ■ Stop
          </button>
        </div>

        <div className={styles.metrics}>
          <MetricCard value={metrics.ttfa   ? `${metrics.ttfa}ms`           : null} label="TTFA" />
          <MetricCard value={metrics.chunks || null}                                label="Audio chunks" />
          <MetricCard value={metrics.bytes  ? `${(metrics.bytes/1024).toFixed(1)}KB` : null} label="Bytes received" />
          <MetricCard value={metrics.total  ? `${metrics.total}ms`          : null} label="Total time" />
        </div>
      </section>

      {/* ── Log ── */}
      <LogPanel entries={log} onClear={clearLog} />
    </div>
  );
}
