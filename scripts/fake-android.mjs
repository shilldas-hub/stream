#!/usr/bin/env node
// Stands in for the phone: streams a test tone (or a file) in real time.
//   node scripts/fake-android.mjs [CODE] [file]      needs ffmpeg on PATH
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { parseAdts } from "../public/fmp4.js";

const base = process.env.RELAY_URL || "ws://127.0.0.1:8787";
const code = process.argv[2] || "TESTCODE";
const input = process.argv[3] ? ["-stream_loop", "-1", "-i", process.argv[3]] : ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"];

const ws = new WebSocket(`${base}/ws?role=android&code=${code}`);
ws.on("message", (d) => {
  const msg = JSON.parse(d);
  if (msg.type === "control") console.log("control", JSON.stringify(msg));
});
ws.on("open", () => {
  const state = () => ws.send(JSON.stringify({ type: "state", playing: true, playerName: "Test tone", sharing: true, audio: "ok" }));
  state();
  setInterval(state, 2000);

  const shot = spawn("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=360x800", "-frames:v", "1", "-f", "mjpeg", "-"]);
  const parts = [];
  shot.stdout.on("data", (d) => parts.push(d));
  shot.on("close", () => ws.send(Buffer.concat([Buffer.from([2]), ...parts])));

  const enc = spawn("ffmpeg", ["-v", "error", "-re", ...input, "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-ar", "48000", "-flush_packets", "1", "-f", "adts", "-"]);
  enc.stderr.pipe(process.stderr);
  let rest = Buffer.alloc(0);
  enc.stdout.on("data", (d) => {
    rest = Buffer.concat([rest, d]);
    const { frames } = parseAdts(rest);
    const used = frames.reduce((n, f) => n + f.length + 7, 0);
    if (!used) return;
    ws.send(Buffer.concat([Buffer.from([1]), rest.subarray(0, used)]));
    rest = rest.subarray(used);
  });
});
ws.on("close", () => process.exit());
