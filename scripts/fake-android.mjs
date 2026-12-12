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
let viewers = 0;
let video = null;
let videoStartedAt = 0;
let videoTimer = null;

/** A new encoder starts with a key frame. Sends one access unit per message. */
function startVideo() {
  clearTimeout(videoTimer);
  const wait = videoStartedAt + 1000 - Date.now();
  if (wait > 0) return void (videoTimer = setTimeout(startVideo, wait));
  videoStartedAt = Date.now();
  video?.kill();
  const mine = video = spawn("ffmpeg", ["-v", "error", "-re", "-f", "lavfi", "-i", "testsrc2=size=480x1072:rate=10", "-pix_fmt", "yuv420p",
    "-c:v", "libx264", "-profile:v", "baseline", "-preset", "veryfast", "-tune", "zerolatency", "-b:v", "400k", "-maxrate", "400k", "-bufsize", "400k",
    "-g", "600", "-x264-params", "aud=1:sliced-threads=0", "-f", "h264", "-flush_packets", "1", "-"]);
  const AUD = Buffer.from([0, 0, 0, 1, 9]);
  let rest = Buffer.alloc(0);
  video.stdout.on("data", (d) => {
    if (video !== mine) return;
    rest = Buffer.concat([rest, d]);
    for (let next; (next = rest.indexOf(AUD, 5)) > 0; rest = rest.subarray(next)) {
      const unit = rest.subarray(0, next);
      const key = unit.includes(Buffer.from([0, 0, 0, 1, 0x67])) ? 1 : 0;
      ws.send(Buffer.concat([Buffer.from([3, key]), unit]));
    }
  });
}

ws.on("message", (d) => {
  const msg = JSON.parse(d);
  if (msg.type === "control") console.log("control", JSON.stringify(msg));
  const joined = msg.type === "peers" && msg.webCount > viewers;
  if (msg.type === "peers") viewers = msg.webCount;
  if (joined || msg.action === "refresh_video") startVideo();
});
ws.on("open", () => {
  const state = () => ws.send(JSON.stringify({ type: "state", playing: true, playerName: "Test tone", sharing: true, audio: "ok" }));
  state();
  setInterval(state, 2000);

  startVideo();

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
