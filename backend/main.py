"""
Cartesia TTS Backend — Optimized for minimum TTFA

Architecture:
  - /token     → generates short-lived Cartesia access token (server-side, API key never leaves)
  - /stream    → legacy server-side streaming (server → Cartesia → client via ffplay)
  - /stream-sse→ NEW: streams raw PCM audio chunks back to client over SSE
                 Lets browser play audio as chunks arrive, cutting ~100-150ms of round-trip

TTFA reduction strategy:
  Server-side path:  Client → Your Backend → Cartesia   (~300 ms, your current setup)
  Browser-direct:    Client → Cartesia directly          (~40-90 ms, using access token)
  SSE hybrid:        Client → Your Backend (SSE) → Cartesia  (~150-180 ms, middle ground)
"""

from fastapi import FastAPI, HTTPException, Depends
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

import httpx
from cartesia import Cartesia
from dotenv import load_dotenv

import subprocess
import threading
import os
import time
import json

load_dotenv()

CARTESIA_API_KEY = os.getenv("CARTESIA_API_KEY")
CARTESIA_VERSION = "2026-03-01"
CARTESIA_BASE_URL = "https://api.cartesia.ai"

app = FastAPI(title="Cartesia TTS — Low Latency")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ─────────────────────────────────────────────
# Shared Cartesia client (server-side use only)
# ─────────────────────────────────────────────
client = Cartesia(api_key=CARTESIA_API_KEY)

# Default voice / format config — change as needed
VOICE_ID    = "f786b574-daa5-4673-aa0c-cbe3e8534c02"
MODEL_ID    = "sonic-3"          # sonic-3 replaces sonic-3.5 per latest docs
SAMPLE_RATE = 44100
OUTPUT_FMT  = {
    "container": "raw",
    "encoding": "pcm_f32le",
    "sample_rate": SAMPLE_RATE,
}


# ─────────────────────────────────────────────────────────────────────────────
# 1. TOKEN ENDPOINT  ← KEY for browser-direct WebSocket (lowest possible TTFA)
# ─────────────────────────────────────────────────────────────────────────────
class TokenRequest(BaseModel):
    expires_in: int = 60           # seconds; max 3600
    # Scope to only TTS — don't give the client STT/agent access unnecessarily
    grant_tts:  bool = True
    grant_stt:  bool = False
    grant_agent: bool = False


@app.post("/token")
async def generate_access_token(req: TokenRequest):
    """
    Issue a short-lived Cartesia access token scoped to the grants the client needs.

    The client uses this token to open a WebSocket directly to Cartesia:
        wss://api.cartesia.ai/tts/websocket
            ?access_token=<token>
            &cartesia_version=2026-03-01

    This bypasses your server for the actual audio stream, giving ~40-90 ms TTFA.
    The API key never leaves the server.
    """
    if not CARTESIA_API_KEY:
        raise HTTPException(status_code=500, detail="CARTESIA_API_KEY not configured")

    # Prerequisite check: only issue tokens to authenticated users.
    # Replace this stub with your real auth (JWT, session cookie, etc.)
    # e.g.: current_user = Depends(get_current_user)
    # For now we leave the guard as a clearly-marked TODO so nothing breaks.
    # TODO: add user authentication before deploying to production

    payload = {
        "grants": {
            "tts":   req.grant_tts,
            "stt":   req.grant_stt,
            "agent": req.grant_agent,
        },
        "expires_in": req.expires_in,
    }

    async with httpx.AsyncClient() as http:
        resp = await http.post(
            f"{CARTESIA_BASE_URL}/access-token",
            headers={
                "Authorization":   f"Bearer {CARTESIA_API_KEY}",
                "Cartesia-Version": CARTESIA_VERSION,
                "Content-Type":    "application/json",
            },
            json=payload,
        )

    if resp.status_code != 200:
        raise HTTPException(
            status_code=resp.status_code,
            detail=f"Cartesia token error: {resp.text}",
        )

    data = resp.json()
    return {
        "access_token":  data["token"],
        "expires_in":    req.expires_in,
        "cartesia_version": CARTESIA_VERSION,
        # Convenience: ready-to-use WebSocket URL for the browser
        "ws_url": (
            f"wss://api.cartesia.ai/tts/websocket"
            f"?access_token={data['token']}"
            f"&cartesia_version={CARTESIA_VERSION}"
        ),
    }


# ─────────────────────────────────────────────────────────────────────────────
# 2. SSE STREAMING ENDPOINT  ← Best TTFA when browser-direct is not possible
#    Client → Your Backend (SSE) → Cartesia WebSocket
#    Audio chunks are forwarded to the browser as base64-encoded SSE events
#    the moment they arrive from Cartesia — no buffering, no temp files.
# ─────────────────────────────────────────────────────────────────────────────
class ChunkRequest(BaseModel):
    chunks: list[str]


@app.post("/stream-sse")
def stream_sse(data: ChunkRequest):
    """
    Streams PCM audio back to the client via Server-Sent Events.

    Browser decodes each `audio` event (base64 PCM) and feeds it to a
    Web Audio API AudioContext for gapless real-time playback.

    TTFA improvement over the ffplay approach:
      - No subprocess launch overhead (~30-50 ms saved)
      - Audio starts playing in the browser before all chunks are synthesised
      - Uses the same persistent WebSocket context for prosody continuity
    """

    def event_stream():
        start = time.perf_counter()
        first_audio = False

        with client.tts.websocket_connect() as connection:
            ctx = connection.context(
                model_id=MODEL_ID,
                voice={"mode": "id", "id": VOICE_ID},
                output_format=OUTPUT_FMT,
            )

            # Receiver runs in thread — forwards chunks immediately via SSE
            ttfa_holder = [None]

            def receive_audio():
                for response in ctx.receive():
                    if response.type == "chunk" and response.audio:
                        if not first_audio:
                            ttfa_holder[0] = (time.perf_counter() - start) * 1000
                            print(f"TTFA (SSE): {ttfa_holder[0]:.2f} ms")

                        import base64
                        encoded = base64.b64encode(response.audio).decode()
                        # Yield is not thread-safe; use a queue instead
                        audio_queue.put(encoded)

                    elif response.type == "done":
                        audio_queue.put(None)   # sentinel
                        break

            import queue
            audio_queue = queue.Queue()

            receiver = threading.Thread(target=receive_audio)
            receiver.start()

            for chunk in data.chunks:
                ctx.push(chunk)
            ctx.no_more_inputs()

            # Drain the queue and yield SSE events
            while True:
                item = audio_queue.get()
                if item is None:
                    break
                yield f"data: {json.dumps({'type': 'audio', 'audio': item})}\n\n"

            receiver.join()

        ttfa = ttfa_holder[0]
        yield f"data: {json.dumps({'type': 'done', 'ttfa_ms': round(ttfa, 2) if ttfa else None})}\n\n"

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",   # disables nginx buffering if behind a proxy
        },
    )


# ─────────────────────────────────────────────────────────────────────────────
# 3. ORIGINAL SERVER-SIDE FFPLAY ENDPOINT (unchanged — kept for reference)
# ─────────────────────────────────────────────────────────────────────────────
@app.post("/stream")
def realtime_stream(data: ChunkRequest):
    """
    Original implementation: audio plays on the server via ffplay.
    TTFA ~300 ms.  Use /stream-sse or the browser-direct token approach instead.
    """
    player = subprocess.Popen(
        ["ffplay", "-f", "f32le", "-ar", str(SAMPLE_RATE),
         "-nodisp", "-autoexit", "-loglevel", "quiet", "-"],
        stdin=subprocess.PIPE,
        bufsize=0,
    )

    start_time   = time.perf_counter()
    first_audio  = False
    ttfa_ms      = None

    with client.tts.websocket_connect() as connection:
        ctx = connection.context(
            model_id=MODEL_ID,
            voice={"mode": "id", "id": VOICE_ID},
            output_format=OUTPUT_FMT,
        )

        def receive_audio():
            nonlocal first_audio, ttfa_ms
            for response in ctx.receive():
                if response.type == "chunk" and response.audio:
                    if not first_audio:
                        first_audio = True
                        ttfa_ms = (time.perf_counter() - start_time) * 1000
                        print(f"TTFA (ffplay): {ttfa_ms:.2f} ms")
                    player.stdin.write(response.audio)
                elif response.type == "done":
                    break

        receiver = threading.Thread(target=receive_audio)
        receiver.start()

        for chunk in data.chunks:
            ctx.push(chunk)
        ctx.no_more_inputs()

        receiver.join()

    player.stdin.close()
    player.wait()

    return {"ttfa_ms": round(ttfa_ms, 2)}
