# vncd stream

Self-contained Node relay + Material mobile WebView UI.

Android APK connects outbound as `role=android`. Safari / WebView opens this site as `role=web` and mirrors the same audio URL while sending play/pause/seek/stop controls.

## Requirements

- Node.js 18+
- A GitHub account you control (any account — this repo is meant to be pushed from a **new** account, not tied to any previous one)

## Push to a new GitHub account

From this folder (the repo root — the directory that contains `package.json`):

```bash
git init
git add .
git commit -m "Initial vncd-stream relay + Material web UI"
git branch -M main
git remote add origin https://github.com/<THEIR_NEW_USER>/vncd-stream.git
git push -u origin main
```

Replace `<THEIR_NEW_USER>` with the GitHub username that owns the empty `vncd-stream` repository (create it first on github.com with **no** README / .gitignore / license so the first push is clean).

SSH alternative:

```bash
git remote add origin git@github.com:<THEIR_NEW_USER>/vncd-stream.git
git push -u origin main
```

## Run locally

```bash
npm install
npm start
```

Default: `http://0.0.0.0:8787`

| Variable | Default | Meaning |
|----------|---------|---------|
| `PORT` | `8787` | Listen port (PaaS sets this for you) |
| `HOST` | `0.0.0.0` | Bind address |

Smoke:

```bash
curl -s http://127.0.0.1:8787/health
# {"ok":true}

# with the server already running:
npm run smoke:ws
```

Open `http://127.0.0.1:8787/` → **Tap to join**.

## Deploy for 24/7 (free tiers)

The app is a single Node process. Set `HOST=0.0.0.0` and use the platform `$PORT`. WebSockets must stay open (disable “sleep after idle” if you need continuous Android ↔ web sessions).

### Option A — Render.com (Blueprint)

1. Push this repo to GitHub (steps above).
2. [Render Dashboard](https://dashboard.render.com/) → **New** → **Blueprint** → connect the `vncd-stream` repo (uses `render.yaml`).
3. Or **New** → **Web Service** → connect the repo:
   - Runtime: **Node**
   - Build: `npm install --omit=dev`
   - Start: `npm start`
   - Health check path: `/health`
   - Plan: **Free** (note: free web services spin down after idle; upgrade or use Fly if you need true always-on)
4. After deploy, copy the service hostname (e.g. `vncd-stream.onrender.com`).

### Option B — Fly.io

1. Install [flyctl](https://fly.io/docs/hands-on/install-flyctl/) and `fly auth login`.
2. From this repo root:

```bash
fly launch --name vncd-stream --region sin --no-deploy
# edit fly.toml app name if the name is taken
fly deploy
```

3. `auto_stop_machines = false` and `min_machines_running = 1` in `fly.toml` keep one machine up (subject to Fly free allowance).
4. Hostname: `vncd-stream.fly.dev` (or your chosen app name).

### Option C — Procfile hosts (Railway / Heroku-compatible)

`Procfile` contains `web: node server.js`. Connect the GitHub repo and deploy as a Node web service; ensure WebSockets are enabled.

## DNS: `stream.shilldas.online` → your host

At the DNS panel for zone **`shilldas.online`**, point the **`stream`** name at the PaaS hostname (no A/AAAA on `stream` when using CNAME):

| Type | Name | Value |
|------|------|--------|
| **CNAME** | `stream` | `vncd-stream.onrender.com` **or** `vncd-stream.fly.dev` (your real hostname) |

Then either:

- **Render / Fly custom domain:** add `stream.shilldas.online` in the service’s Domains settings so they issue TLS for it, **or**
- **Cloudflare proxy:** orange-cloud the CNAME and use Full (strict) once origin TLS is valid.

Check:

```bash
dig +short CNAME stream.shilldas.online
curl -s https://stream.shilldas.online/health
# {"ok":true}
```

## Client URLs

| Client | URL |
|--------|-----|
| Web / Safari / WebView | `https://stream.shilldas.online/` |
| Android WebSocket | `wss://stream.shilldas.online/ws?role=android` |
| Local Android | `ws://<lan-ip>:8787/ws?role=android` |

## Protocol (unchanged)

- `WS /ws?role=android|web`
- `hello` / `state` (android) / `control` (web) / `ping`/`pong` / `peers`
- `GET /health` → `{ "ok": true }`
- `GET /api/state` → last playback state + peer counts

## UI

Material Components Web (CDN) + Material Symbols. Mobile-first for WebView: Tap to join, Android status, URL/title, Play / Pause / Seek / Stop, local audio mirror.
