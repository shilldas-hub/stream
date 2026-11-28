import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";

/** @type {{ trackUrl: string|null, title: string|null, positionSec: number, durationSec: number|null, playing: boolean, playerPackage: string|null, previewEnabled: boolean, updatedAt: number }} */
let lastState = {
  trackUrl: null,
  title: null,
  positionSec: 0,
  durationSec: null,
  playing: false,
  playerPackage: null,
  previewEnabled: false,
  updatedAt: Date.now(),
};

/** @type {Set<import('ws').WebSocket>} */
const androidPeers = new Set();
/** @type {Set<import('ws').WebSocket>} */
const webPeers = new Set();

const CONTROL_ACTIONS = new Set([
  "load",
  "play",
  "pause",
  "seek",
  "stop",
  "launch_player",
  "tap",
]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(data);
}

function safeJoinPublic(urlPath) {
  const decoded = decodeURIComponent((urlPath || "/").split("?")[0]);
  const rel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const full = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!full.startsWith(PUBLIC_DIR)) return null;
  return full;
}

function serveStatic(req, res) {
  const filePath = safeJoinPublic(req.url || "/");
  if (!filePath) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      if (err.code === "ENOENT") {
        res.writeHead(404).end("Not found");
        return;
      }
      res.writeHead(500).end("Error");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=3600",
    });
    res.end(data);
  });
}

function peersPayload() {
  return {
    type: "peers",
    androidConnected: androidPeers.size > 0,
    webCount: webPeers.size,
  };
}

function broadcast(peers, msg) {
  const raw = typeof msg === "string" ? msg : JSON.stringify(msg);
  for (const ws of peers) {
    if (ws.readyState === 1) ws.send(raw);
  }
}

function broadcastPeers() {
  const payload = peersPayload();
  broadcast(androidPeers, payload);
  broadcast(webPeers, payload);
}

function roleOf(ws) {
  return ws.__role || null;
}

function removePeer(ws) {
  const role = roleOf(ws);
  if (role === "android") androidPeers.delete(ws);
  if (role === "web") webPeers.delete(ws);
}

function assignRole(ws, role) {
  removePeer(ws);
  ws.__role = role;
  if (role === "android") androidPeers.add(ws);
  else if (role === "web") webPeers.add(ws);
}

function handleMessage(ws, raw) {
  let msg;
  try {
    msg = JSON.parse(String(raw));
  } catch {
    ws.send(JSON.stringify({ type: "error", message: "invalid JSON" }));
    return;
  }

  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
    ws.send(JSON.stringify({ type: "error", message: "missing type" }));
    return;
  }

  switch (msg.type) {
    case "hello": {
      const role = msg.role === "android" || msg.role === "web" ? msg.role : null;
      if (!role) {
        ws.send(JSON.stringify({ type: "error", message: "hello requires role android|web" }));
        return;
      }
      if (ws.__role && ws.__role !== role) {
        assignRole(ws, role);
      } else if (!ws.__role) {
        assignRole(ws, role);
      }
      ws.__deviceId = typeof msg.deviceId === "string" ? msg.deviceId : null;
      ws.send(JSON.stringify(peersPayload()));
      if (role === "web") {
        ws.send(JSON.stringify({ type: "state", ...lastState }));
      }
      broadcastPeers();
      break;
    }
    case "state": {
      if (roleOf(ws) !== "android") {
        ws.send(JSON.stringify({ type: "error", message: "state only from android" }));
        return;
      }
      lastState = {
        trackUrl: msg.trackUrl ?? null,
        title: msg.title ?? null,
        positionSec: Number(msg.positionSec) || 0,
        durationSec: msg.durationSec == null ? null : Number(msg.durationSec),
        playing: Boolean(msg.playing),
        playerPackage: msg.playerPackage ?? null,
        previewEnabled: Boolean(msg.previewEnabled),
        updatedAt: Number(msg.updatedAt) || Date.now(),
      };
      broadcast(webPeers, { type: "state", ...lastState });
      break;
    }
    case "preview": {
      if (roleOf(ws) !== "android") {
        ws.send(JSON.stringify({ type: "error", message: "preview only from android" }));
        return;
      }
      if (typeof msg.data !== "string" || !msg.data) {
        ws.send(JSON.stringify({ type: "error", message: "preview requires data" }));
        return;
      }
      const out = {
        type: "preview",
        mime: typeof msg.mime === "string" ? msg.mime : "image/jpeg",
        width: Number(msg.width) || 0,
        height: Number(msg.height) || 0,
        ts: Number(msg.ts) || Date.now(),
        data: msg.data,
      };
      broadcast(webPeers, out);
      break;
    }
    case "control": {
      if (roleOf(ws) !== "web") {
        ws.send(JSON.stringify({ type: "error", message: "control only from web" }));
        return;
      }
      const action = msg.action;
      if (!CONTROL_ACTIONS.has(action)) {
        ws.send(JSON.stringify({ type: "error", message: "invalid control action" }));
        return;
      }
      const out = {
        type: "control",
        action,
        ...(msg.trackUrl != null ? { trackUrl: msg.trackUrl } : {}),
        ...(msg.title != null ? { title: msg.title } : {}),
        ...(msg.positionSec != null ? { positionSec: Number(msg.positionSec) } : {}),
        ...(msg.x != null ? { x: Number(msg.x) } : {}),
        ...(msg.y != null ? { y: Number(msg.y) } : {}),
      };
      broadcast(androidPeers, out);
      break;
    }
    case "ping": {
      ws.send(JSON.stringify({ type: "pong" }));
      break;
    }
    case "pong":
      break;
    default:
      ws.send(JSON.stringify({ type: "error", message: `unknown type: ${msg.type}` }));
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    sendJson(res, 200, {
      ...lastState,
      androidConnected: androidPeers.size > 0,
      webCount: webPeers.size,
    });
    return;
  }

  if (req.method === "GET") {
    serveStatic(req, res);
    return;
  }

  res.writeHead(405).end("Method not allowed");
});

const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (url.pathname !== "/ws") {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }

  const roleParam = url.searchParams.get("role");
  if (roleParam !== "android" && roleParam !== "web") {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    assignRole(ws, roleParam);
    wss.emit("connection", ws, req);
  });
});

wss.on("connection", (ws) => {
  ws.send(JSON.stringify(peersPayload()));
  if (roleOf(ws) === "web") {
    ws.send(JSON.stringify({ type: "state", ...lastState }));
  }
  broadcastPeers();

  ws.on("message", (data) => handleMessage(ws, data));
  ws.on("close", () => {
    removePeer(ws);
    broadcastPeers();
  });
  ws.on("error", () => {
    removePeer(ws);
    broadcastPeers();
  });
});

server.listen(PORT, HOST, () => {
  console.log(`vncd stream relay listening on http://${HOST}:${PORT}`);
  console.log(`  health:  GET /health`);
  console.log(`  state:   GET /api/state`);
  console.log(`  ws:      WS /ws?role=android|web`);
  console.log(`  ui:      GET /`);
});
