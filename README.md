# vncd stream (v2 — preview remote)

Self-contained Node relay + Material mobile Web UI.

Android APK connects outbound as `role=android`, streams a live **screen preview**, and accepts Play / Pause / tap controls. The website is a **visual remote** — **audio plays on Android**, not via an HTML5 audio URL on the phone browser.

## Requirements

- Node.js 18+
- A GitHub account you control (any account — push from a **new** account if you want)

## Push to GitHub

From this folder (the repo root — the directory that contains `package.json`):

```bash
git init
git add .
git commit -m "vncd-stream v2 preview remote"
git branch -M main
git remote add origin https://github.com/<YOUR_USER>/vncd-stream.git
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

## Redeploy Fly.io (update live remote)

Live app used by the APK default: **`https://stream-shilldas.fly.dev`**  
WebSocket: **`wss://stream-shilldas.fly.dev/ws`**

From this package root (after unpacking the zip or using this folder):

```bash
# install flyctl once, then:
fly auth login
fly deploy --app stream-shilldas
```

If the app name in `fly.toml` differs, either edit `app = "stream-shilldas"` or always pass `--app stream-shilldas`.

Check:

```bash
curl -s https://stream-shilldas.fly.dev/health
# {"ok":true}
```

Then set the Android APK relay field to:

```
wss://stream-shilldas.fly.dev/ws
```

(and tap **Save & connect**).

### First-time Fly create (if you do not have the app yet)

```bash
fly launch --name stream-shilldas --region sin --no-deploy
# ensure fly.toml: auto_stop_machines = false, min_machines_running = 1
fly deploy
```

### Render.com alternative

Blueprint / `render.yaml`, or Web Service: build `npm install --omit=dev`, start `npm start`, health `/health`.

## DNS (optional custom domain)

| Type | Name | Value |
|------|------|--------|
| **CNAME** | `stream` | `stream-shilldas.fly.dev` |

Add the custom domain in Fly Domains settings for TLS, or proxy via Cloudflare.

## Client URLs

| Client | URL |
|--------|-----|
| Web / Safari / WebView | `https://stream-shilldas.fly.dev/` |
| Android WebSocket | `wss://stream-shilldas.fly.dev/ws?role=android` |
| Local Android | `ws://<lan-ip>:8787/ws?role=android` |

## Protocol (v2)

- `WS /ws?role=android|web`
- `hello` / `state` / `preview` (android) / `control` (web: `launch_player`, `play`, `pause`, `stop`, `tap`, …) / `ping`/`pong` / `peers`
- `GET /health` → `{ "ok": true }`
- `GET /api/state` → last state + peer counts

## UI

Material Components Web (CDN) + Material Symbols. Mobile-first: Tap to join, Android status, **live preview**, Play / Pause. Tap the preview to send a normalized tap to Android. No audio URL / title fields.

## Phone setup reminder

On Android: enable **Accessibility** for vncd + **screen capture** for preview; pick default music player; connect to the Fly WSS URL above. Sound stays on the Android speaker/BT.
