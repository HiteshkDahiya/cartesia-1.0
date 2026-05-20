// ─── Cartesia TTS Config ──────────────────────────────────────────────────────
// Change these values to match your setup

export const BACKEND_URL      = import.meta.env.VITE_BACKEND_URL ?? "http://localhost:8000";
export const VOICE_ID         = "f786b574-daa5-4673-aa0c-cbe3e8534c02";
export const MODEL_ID         = "sonic-3";
export const SAMPLE_RATE      = 44100;
export const CARTESIA_VERSION = "2026-03-01";
export const DEFAULT_TTL      = 60;   // seconds
