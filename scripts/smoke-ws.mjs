#!/usr/bin/env node
// Protocol check against a running relay: npm run smoke:ws
import assert from "node:assert/strict";
import WebSocket from "ws";

const BASE = process.env.RELAY_URL || "http://127.0.0.1:8787";
const WS = BASE.replace(/^http/, "ws");
const CODE = "SMOKE" + Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, "0");

const open = (role, code = CODE) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`${WS}/ws?role=${role}&code=${code}`);
  ws.got = [];
  ws.on("message", (d, bin) => ws.got.push(bin ? d : JSON.parse(d)));
  ws.on("open", () => resolve(ws));
  ws.on("error", reject);
});
async function until(fn, what) {
  for (let i = 0; i < 80; i++) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out: " + what);
}

assert.equal((await (await fetch(`${BASE}/health`)).json()).version, 3);
await assert.rejects(open("web", "BAD"), "a missing or short code is refused");

const web = await open("web");
const stranger = await open("web", "OTHERCODE1");
const android = await open("android");
await until(() => web.got.find((m) => m.androidConnected), "presence");

android.send(JSON.stringify({ type: "state", playing: true, audio: "ok" }));
await until(() => web.got.find((m) => m.type === "state" && m.audio === "ok"), "state");

web.send(JSON.stringify({ type: "control", action: "swipe", x: 0.5, y: 0.8, x2: 0.5, y2: 0.2 }));
const swipe = await until(() => android.got.find((m) => m.action === "swipe"), "control");
assert.equal(swipe.y2, 0.2);

const frame = Buffer.from([1, 0xff, 0xf1, 0x4c, 0x80, 1, 0x1f, 0xfc, 9]);
android.send(frame);
assert.deepEqual(await until(() => web.got.find(Buffer.isBuffer), "audio over ws"), frame);

const delta = Buffer.from([3, 0, 7]);
const key = Buffer.from([3, 1, 8]);
android.send(delta); // a viewer cannot use video before its first key frame
android.send(key);
await until(() => web.got.some((m) => Buffer.isBuffer(m) && m.equals(key)), "video key frame");
assert.ok(!web.got.some((m) => Buffer.isBuffer(m) && m.equals(delta)), "no video before a key frame");

const http = await fetch(`${BASE}/audio.aac?code=${CODE}`);
assert.equal(http.headers.get("content-type"), "audio/aac");
const reader = http.body.getReader();
assert.deepEqual(Buffer.from((await reader.read()).value), frame.subarray(1));
await reader.cancel();

assert.ok(!stranger.got.some((m) => Buffer.isBuffer(m) || m.type === "state" || m.androidConnected), "another code sees nothing");
for (const ws of [web, stranger, android]) ws.close();
console.log("smoke OK", BASE);
