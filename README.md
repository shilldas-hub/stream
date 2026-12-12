# vncd relay (v3: screen, control and sound)

A small Node server that connects the vncd Android app to a web page. The page shows the phone's screen, lets you control it, and plays its sound.

## Run

```bash
npm install
npm start            # http://localhost:8787
npm run smoke:ws     # protocol check, with the server running
npm run fake:android # pretend phone playing a test tone, code TESTCODE (needs ffmpeg)
```

`PORT` and `HOST` can be set in the environment. `GET /health` answers `{"ok":true,"version":3}`.

## Deploy on Cloudflare (in use)

Every push to `main` deploys to https://stream.ksshilldas.workers.dev. `wrangler.jsonc` tells Cloudflare to run `worker.js` and serve `public/`. Cloudflare cannot run `server.js`.

To try the Cloudflare version on your computer: `npm run dev:cloudflare`.

## Deploy on a Node host such as Fly.io

Run `npm start`, which uses `server.js`. Keep one machine only: the phone and the page must reach the same one.

## How it works

- The phone and the page meet through the pairing code shown in the Android app: `WS /ws?role=android|web&code=CODE`.
- Text messages are JSON: `state`, `control`, `peers`, `ping`/`pong`.
- Binary messages go from phone to page. First byte `1` is AAC sound (whole ADTS frames), `3` is H.264 video of the screen (second byte `1` marks a key frame). `2` is a JPEG, from version 3.0 of the app.
- The page plays sound through Media Source Extensions, one to three seconds behind: it keeps that much in reserve so network hiccups are not heard. Where that does not work it switches to `GET /audio.aac?code=CODE`, the same sound as a plain live stream, a few seconds behind.
