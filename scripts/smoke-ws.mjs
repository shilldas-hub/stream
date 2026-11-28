#!/usr/bin/env node
/** Manual/CI-style WebSocket protocol smoke against a running relay. */
import WebSocket from "ws";

const BASE = process.env.RELAY_URL || "http://127.0.0.1:8787";
const wsBase = BASE.replace(/^http/, "ws");

function waitFor(ws, pred, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), timeoutMs);
    const handler = (data) => {
      try {
        const msg = JSON.parse(String(data));
        if (pred(msg)) {
          clearTimeout(t);
          ws.off("message", handler);
          resolve(msg);
        }
      } catch {
        /* ignore */
      }
    };
    ws.on("message", handler);
  });
}

const health = await fetch(`${BASE}/health`).then((r) => r.json());
if (!health.ok) throw new Error("/health failed");

const android = new WebSocket(`${wsBase}/ws?role=android`);
const web = new WebSocket(`${wsBase}/ws?role=web`);
await Promise.all([
  new Promise((r) => android.once("open", r)),
  new Promise((r) => web.once("open", r)),
]);

android.send(JSON.stringify({ type: "hello", role: "android", deviceId: "smoke-android" }));
web.send(JSON.stringify({ type: "hello", role: "web", deviceId: "smoke-web" }));
await waitFor(web, (m) => m.type === "peers" && m.androidConnected === true);

const stateP = waitFor(web, (m) => m.type === "state" && m.playerPackage === "com.example.music");
android.send(
  JSON.stringify({
    type: "state",
    title: "Smoke Player",
    playing: true,
    playerPackage: "com.example.music",
    previewEnabled: true,
    updatedAt: Date.now(),
  }),
);
await stateP;

const controlP = waitFor(android, (m) => m.type === "control" && m.action === "launch_player");
web.send(JSON.stringify({ type: "control", action: "launch_player" }));
await controlP;

const tapP = waitFor(android, (m) => m.type === "control" && m.action === "tap" && m.x === 0.5);
web.send(JSON.stringify({ type: "control", action: "tap", x: 0.5, y: 0.25 }));
await tapP;

const previewP = waitFor(web, (m) => m.type === "preview" && m.data === "aaa");
android.send(
  JSON.stringify({
    type: "preview",
    mime: "image/jpeg",
    width: 10,
    height: 10,
    ts: Date.now(),
    data: "aaa",
  }),
);
await previewP;

web.send(JSON.stringify({ type: "ping" }));
await waitFor(web, (m) => m.type === "pong");

android.close();
web.close();
console.log("smoke-ws OK against", BASE);
