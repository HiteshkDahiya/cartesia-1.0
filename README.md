# Cartesia TTS — Minimum TTFA Setup

## TTFA comparison

| Path | TTFA |
|---|---|
| Basic: Client → Backend → Cartesia (ffplay) | ~300 ms |
| SSE hybrid: Client → Backend SSE → Cartesia | ~150–180 ms |
| **Browser direct: Browser → Cartesia (access token)** | **~40–90 ms** |

---

## How it works

### Why browser-direct is fastest

When audio goes through your server, each PCM chunk must travel:

```
Cartesia → Your server → Network → Browser
```

With browser-direct WebSocket, it's:

```
Cartesia → Browser  (directly)
```

That removes one full network hop *plus* server processing time.

### Keeping the API key safe

Browsers can't set headers on WebSocket handshakes, so you can't pass your API key that way.  
Cartesia's **access token system** solves this:

1. Your backend calls `POST /access-token` (with your API key in the header)
2. Cartesia returns a **short-lived token** (max 1 hour, scoped to TTS only)
3. Browser uses the token as a query param: `?access_token=<token>`
4. API key never leaves your server

---

## Files

main.py — FastAPI backend

  /token
    → issues short-lived Cartesia access tokens
    → API key remains server-side only

  /stream-sse
    → SSE-based streaming endpoint
    → alternative architecture where backend forwards audio chunks to client

  /stream
    → legacy ffplay-based streaming endpoint
    → kept for reference/testing


src/

  App.jsx / CartesiaTTS.jsx
    → React/Vite frontend UI

  useCartesiaTTS.js
    → browser-direct Cartesia WebSocket streaming
    → handles token fetching, realtime audio streaming,
      playback scheduling, metrics, and TTFA optimizations

  cartesia.config.js
    → shared frontend configuration

---

## Quickstart

### 1. Install dependencies

```bash
pip install fastapi uvicorn cartesia httpx python-dotenv "cartesia[websockets]"
```

### 2. Configure

```bash
# .env
CARTESIA_API_KEY=your_key_here
```

### 3. Run the backend

```bash
uvicorn main:app --host 0.0.0.0 --port 8000 --reload
```

### Run the frontend (Vite React)

Start the Vite development server:

```bash
npm install
npm run dev
```
---

## Prerequisites (Cartesia grants system)

Before deploying to production, complete these three prerequisites:

### 1. Server holds the API key

Done. Your FastAPI backend reads `CARTESIA_API_KEY` from `.env` and never exposes it.

### 2. User authentication before token issuance

The `/token` endpoint currently has a `TODO` for auth. Add your real auth guard there:

```python
# Example with FastAPI + JWT
from fastapi.security import OAuth2PasswordBearer
from jose import jwt

oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/login")

@app.post("/token")
async def generate_access_token(
    req: TokenRequest,
    current_user = Depends(verify_jwt_token)   # ← add this
):
    ...
```

Without this, any caller can mint tokens. Add it before going live.

### 3. Secure client-server communication

Current implementation is intended for local development/testing.

Before deploying to production:

- restrict CORS origins to your frontend domain
- use HTTPS
- avoid exposing unrestricted `/token` access

---

## Token TTL guidance

| Use case | Recommended TTL |
|---|---|
| Single voice response | 30–60 s |
| Conversation session | 300–600 s |
| Long-running UI session | 1800 s + auto-refresh |

The React/Vite frontend automatically refreshes the access token 10 seconds before expiry inside `useCartesiaTTS.js`.

---

## Model note

`sonic-3.5` → use `sonic-3` (current latest per Cartesia docs as of 2026-03-01).  
The voice ID in the code (`f786b574…`) is unchanged from your original.
