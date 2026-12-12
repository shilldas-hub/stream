import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

/*
 * vncd relay v3
 *
 * One Android phone and any number of web pages meet in a "room" named by the
 * pairing code shown in the Android app.
 *
 * Text frames are JSON (state, control, peers, ping/pong).
 * Binary frames go android -> web; the first byte is the kind:
 *   1 = audio   (whole ADTS AAC frames)
 *   2 = preview (one JPEG, from Android app 3.0)
 *   3 = video   (second byte 1 for a key frame, then H.264)
 *
 * GET /audio.aac?code=... is the same audio as an endless HTTP stream, for
 * browsers that cannot play it through Media Source Extensions.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";

const KIND_AUDIO = 1;
const KIND_PREVIEW = 2;
const KIND_VIDEO = 3;
const CODE_RE = /^[A-Z0-9]{8,32}$/;
const CONTROL_ACTIONS = new Set([
  "launch_player", "play", "pause", "next", "previous", "back", "tap", "swipe", "refresh_video",
]);
const COORDS = ["x", "y", "x2", "y2"];

// A slow viewer loses preview pictures first and sound only as a last resort.
const MAX_PREVIEW_BACKLOG = 256 * 1024;
const MAX_VIDEO_BACKLOG = 64 * 1024;
const MAX_AUDIO_BACKLOG = 1024 * 1024;
const BURST_CHUNKS = 10; // roughly 1.7 s of sound, so HTTP players start quickly

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

/** @type {Map<string, {android: any, webs: Set<any>, listeners: Set<any>, state: any, preview: Buffer|null, recent: Buffer[]}>} */
const rooms = new Map();

function getRoom(code) {
  let room = rooms.get(code);
  if (!room) {
    room = { android: null, webs: new Set(), listeners: new Set(), state: null, preview: null, recent: [] };
    rooms.set(code, room);
  }
  return room;
}

function dropRoomIfEmpty(code) {
  const room = rooms.get(code);
  if (room && !room.android && !room.webs.size && !room.listeners.size) rooms.delete(code);
}

function sendJson(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcastPeers(room) {
  const msg = { type: "peers", androidConnected: !!room.android, webCount: room.webs.size + room.listeners.size };
  sendJson(room.android, msg);
  for (const ws of room.webs) sendJson(ws, msg);
}

function onAndroidBinary(room, data) {
  const kind = data[0];
  if (data.length < 2 || ![KIND_AUDIO, KIND_PREVIEW, KIND_VIDEO].includes(kind)) return;
  if (kind === KIND_VIDEO) {
    for (const ws of room.webs) sendVideo(room, ws, data);
    return;
  }
  const limit = kind === KIND_AUDIO ? MAX_AUDIO_BACKLOG : MAX_PREVIEW_BACKLOG;
  for (const ws of room.webs) {
    if (ws.readyState === 1 && ws.bufferedAmount < limit) ws.send(data, { binary: true });
  }
  if (kind === KIND_PREVIEW) {
    room.preview = data;
    return;
  }
  const aac = data.subarray(1);
  room.recent.push(aac);
  if (room.recent.length > BURST_CHUNKS) room.recent.shift();
  for (const res of room.listeners) {
    if (res.writableLength > MAX_AUDIO_BACKLOG) res.destroy();
    else res.write(aac);
  }
}

/** A viewer that falls behind gets no video until a key frame after it caught up. */
function sendVideo(room, ws, data) {
  if (ws.readyState !== 1) return;
  if (ws.bufferedAmount > MAX_VIDEO_BACKLOG) ws.videoCut = true;
  if (ws.videoCut) {
    if (ws.bufferedAmount > 0) return;
    if (data[1] !== 1) return sendJson(room.android, { type: "control", action: "refresh_video" });
    ws.videoCut = false;
  }
  ws.send(data, { binary: true });
}

function onText(ws, room, raw) {
  let msg;
  try {
    msg = JSON.parse(String(raw));
  } catch {
    return sendJson(ws, { type: "error", message: "invalid JSON" });
  }
  if (msg?.type === "ping") return sendJson(ws, { type: "pong" });

  if (msg?.type === "state" && ws.role === "android") {
    room.state = msg;
    for (const web of room.webs) sendJson(web, msg);
    return;
  }

  if (msg?.type === "control" && ws.role === "web") {
    if (!CONTROL_ACTIONS.has(msg.action)) return sendJson(ws, { type: "error", message: "invalid control action" });
    const out = { type: "control", action: msg.action };
    for (const key of COORDS) {
      const n = Number(msg[key]);
      if (msg[key] != null && n >= 0 && n <= 1) out[key] = n;
    }
    sendJson(room.android, out);
  }
}

function serveAudio(req, res, code) {
  const room = getRoom(code);
  res.writeHead(200, {
    "Content-Type": "audio/aac",
    "Cache-Control": "no-store, no-transform",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  for (const chunk of room.recent) res.write(chunk);
  room.listeners.add(res);
  broadcastPeers(room);
  res.on("close", () => {
    room.listeners.delete(res);
    broadcastPeers(room);
    dropRoomIfEmpty(code);
  });
}

function serveStatic(pathname, res) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return res.writeHead(400).end("Bad request");
  }
  const full = path.join(PUBLIC_DIR, rel === "/" ? "index.html" : rel);
  if (!full.startsWith(PUBLIC_DIR + path.sep)) return res.writeHead(403).end("Forbidden");
  fs.readFile(full, (err, data) => {
    if (err) return res.writeHead(404).end("Not found");
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(full).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method !== "GET") return res.writeHead(405).end("Method not allowed");
  if (url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ ok: true, version: 3 }));
  }
  if (url.pathname === "/audio.aac") {
    const code = url.searchParams.get("code") || "";
    if (!CODE_RE.test(code)) return res.writeHead(400).end("Missing pairing code");
    return serveAudio(req, res, code);
  }
  serveStatic(url.pathname, res);
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url || "/", "http://localhost");
  const role = url.searchParams.get("role");
  const code = url.searchParams.get("code") || "";
  if (url.pathname !== "/ws" || !["android", "web"].includes(role) || !CODE_RE.test(code)) {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    return;
  }
  socket.setNoDelay(true);
  wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, role, code));
});

function onConnection(ws, role, code) {
  const room = getRoom(code);
  ws.role = role;
  ws.alive = true;
  if (role === "android") {
    // A phone that changed network reconnects before its old socket times out.
    const old = room.android;
    room.android = ws;
    room.recent = [];
    if (old) old.terminate();
  } else {
    ws.videoCut = true;
    room.webs.add(ws);
    if (room.state) sendJson(ws, room.state);
    if (room.preview) ws.send(room.preview, { binary: true });
  }
  broadcastPeers(room);

  ws.on("pong", () => { ws.alive = true; });
  ws.on("message", (data, isBinary) => {
    ws.alive = true;
    if (!isBinary) onText(ws, room, data);
    else if (ws.role === "android" && room.android === ws) onAndroidBinary(room, data);
  });
  ws.on("error", () => {});
  ws.on("close", () => {
    room.webs.delete(ws);
    if (room.android === ws) {
      room.android = null;
      room.state = null;
      room.preview = null;
      room.recent = [];
    }
    broadcastPeers(room);
    dropRoomIfEmpty(code);
  });
}

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) ws.terminate();
    else {
      ws.alive = false;
      ws.ping();
    }
  }
}, 25000);

server.listen(PORT, HOST, () => console.log(`vncd relay v3 on http://${HOST}:${PORT}`));
