import { DurableObject } from "cloudflare:workers";

/*
 * The vncd relay on Cloudflare. Speaks the same protocol as server.js.
 * Each pairing code gets its own Room, which holds one phone and its viewers.
 */

const KIND_AUDIO = 1;
const KIND_PREVIEW = 2; // one JPEG, from Android app 3.0
const KIND_VIDEO = 3; // [3][1 if key frame][H.264]
const CODE_RE = /^[A-Z0-9]{8,32}$/;
const CONTROL_ACTIONS = new Set([
  "launch_player", "play", "pause", "next", "previous", "back", "tap", "swipe", "refresh_video",
]);
const COORDS = ["x", "y", "x2", "y2"];
const BURST_CHUNKS = 10; // roughly 1.7 s of sound, so HTTP players start quickly
const MAX_HTTP_BACKLOG = 1024 * 1024;
const PREVIEW_ACK_MS = 3000;
// Video frames a viewer may fall behind (it reports every 5) before it is cut
// off until the next key frame. Keeps a slow connection free for sound.
const MAX_VIDEO_BEHIND = 15;
const VIDEO_CAUGHT_UP = 5;
const PHONE_TIMEOUT_MS = 20000; // the phone reports every 1.5 s
const VIEWER_TIMEOUT_MS = 70000; // the page pings every 20 s

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, version: 3 }, { headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname !== "/ws" && url.pathname !== "/audio.aac") return new Response("Not found", { status: 404 });

    const code = url.searchParams.get("code") || "";
    if (!CODE_RE.test(code)) return new Response("Missing pairing code", { status: 400 });
    if (url.pathname === "/ws") {
      if (!["android", "web"].includes(url.searchParams.get("role"))) return new Response("Missing role", { status: 400 });
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    }
    return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(request);
  },
};

export class Room extends DurableObject {
  phone = null; // { ws, seenAt }
  viewers = new Map(); // ws -> see addViewer
  listeners = new Set(); // stream controllers of /audio.aac
  state = null;
  preview = null;
  recent = [];

  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/audio.aac") return this.openAudio();

    const [client, ws] = Object.values(new WebSocketPair());
    ws.binaryType = "arraybuffer";
    ws.accept();
    if (url.searchParams.get("role") === "android") this.addPhone(ws);
    else this.addViewer(ws);
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- phone ----------

  addPhone(ws) {
    // A phone that changed network reconnects before its old socket times out.
    const old = this.phone;
    const phone = { ws, seenAt: Date.now() };
    this.phone = phone;
    this.recent = [];
    if (old) close(old.ws);

    ws.addEventListener("message", ({ data }) => {
      if (this.phone !== phone) return;
      phone.seenAt = Date.now();
      if (typeof data === "string") this.onPhoneText(data);
      else this.onPhoneBinary(new Uint8Array(data));
    });
    const gone = () => this.dropPhone(phone);
    ws.addEventListener("close", gone);
    ws.addEventListener("error", gone);
    this.sendPeers();
  }

  dropPhone(phone) {
    close(phone.ws);
    if (this.phone !== phone) return;
    this.phone = null;
    this.state = null;
    this.preview = null;
    this.recent = [];
    this.sendPeers();
  }

  onPhoneText(raw) {
    const msg = parse(raw);
    if (msg?.type === "ping") return send(this.phone.ws, { type: "pong" });
    if (msg?.type !== "state") return;
    this.state = msg;
    for (const ws of this.viewers.keys()) send(ws, msg);
    this.dropSilentViewers();
  }

  onPhoneBinary(bytes) {
    if (bytes.length < 2) return;
    if (bytes[0] === KIND_PREVIEW) {
      this.preview = bytes;
      for (const [ws, viewer] of this.viewers) this.sendPreview(ws, viewer);
    } else if (bytes[0] === KIND_VIDEO) {
      for (const [ws, viewer] of this.viewers) this.sendVideo(ws, viewer, bytes);
    } else if (bytes[0] === KIND_AUDIO) {
      for (const ws of this.viewers.keys()) send(ws, bytes);
      const aac = bytes.slice(1);
      this.recent.push(aac);
      if (this.recent.length > BURST_CHUNKS) this.recent.shift();
      for (const listener of this.listeners) this.feed(listener, aac);
    }
  }

  // ---------- viewers ----------

  addViewer(ws) {
    const viewer = { seenAt: Date.now(), previewSentAt: 0, videoSent: 0, videoSeen: 0, videoCut: true };
    this.viewers.set(ws, viewer);
    ws.addEventListener("message", ({ data }) => {
      viewer.seenAt = Date.now();
      if (typeof data === "string") this.onViewerText(ws, viewer, data);
    });
    const gone = () => this.dropViewer(ws);
    ws.addEventListener("close", gone);
    ws.addEventListener("error", gone);
    if (this.state) send(ws, this.state);
    if (this.preview) this.sendPreview(ws, viewer);
    this.sendPeers();
  }

  dropViewer(ws) {
    close(ws);
    if (this.viewers.delete(ws)) this.sendPeers();
  }

  onViewerText(ws, viewer, raw) {
    const msg = parse(raw);
    if (msg?.type === "preview_shown") {
      viewer.previewSentAt = 0;
    } else if (msg?.type === "video_ack") {
      viewer.videoSeen = Number(msg.count) || 0;
      if (viewer.videoCut && viewer.videoSent - viewer.videoSeen < VIDEO_CAUGHT_UP) this.refreshVideo();
    } else if (msg?.type === "ping") {
      send(ws, { type: "pong" });
      if (this.phone && Date.now() - this.phone.seenAt > PHONE_TIMEOUT_MS) this.dropPhone(this.phone);
    } else if (msg?.type === "control" && CONTROL_ACTIONS.has(msg.action)) {
      const out = { type: "control", action: msg.action };
      for (const key of COORDS) {
        const n = Number(msg[key]);
        if (msg[key] != null && n >= 0 && n <= 1) out[key] = n;
      }
      if (this.phone) send(this.phone.ws, out);
    }
  }

  /** One picture in flight per viewer, so a slow connection keeps room for sound. */
  sendPreview(ws, viewer) {
    const now = Date.now();
    if (now - viewer.previewSentAt < PREVIEW_ACK_MS) return;
    viewer.previewSentAt = now;
    send(ws, this.preview);
  }

  sendVideo(ws, viewer, bytes) {
    const behind = viewer.videoSent - viewer.videoSeen;
    if (behind > MAX_VIDEO_BEHIND) viewer.videoCut = true;
    if (viewer.videoCut) {
      if (bytes[1] !== 1 || behind >= VIDEO_CAUGHT_UP) return;
      viewer.videoCut = false;
    }
    viewer.videoSent++;
    send(ws, bytes);
  }

  /** The phone answers with a fresh key frame. */
  refreshVideo() {
    if (this.phone) send(this.phone.ws, { type: "control", action: "refresh_video" });
  }

  /** Otherwise the phone would keep streaming to a viewer that vanished. */
  dropSilentViewers() {
    for (const [ws, viewer] of this.viewers) {
      if (Date.now() - viewer.seenAt > VIEWER_TIMEOUT_MS) this.dropViewer(ws);
    }
  }

  sendPeers() {
    const msg = { type: "peers", androidConnected: !!this.phone, webCount: this.viewers.size + this.listeners.size };
    if (this.phone) send(this.phone.ws, msg);
    for (const ws of this.viewers.keys()) send(ws, msg);
  }

  // ---------- /audio.aac ----------

  openAudio() {
    let listener;
    const stream = new ReadableStream({
      start: (controller) => {
        listener = controller;
        for (const chunk of this.recent) controller.enqueue(chunk);
        this.listeners.add(controller);
      },
      cancel: () => {
        this.listeners.delete(listener);
        this.sendPeers();
      },
    }, new ByteLengthQueuingStrategy({ highWaterMark: MAX_HTTP_BACKLOG }));
    this.sendPeers();
    return new Response(stream, {
      headers: { "Content-Type": "audio/aac", "Cache-Control": "no-store, no-transform", "Content-Encoding": "identity" },
    });
  }

  feed(listener, aac) {
    try {
      if (listener.desiredSize > 0) return listener.enqueue(aac);
      listener.error(new Error("too slow"));
    } catch { /* already closed */ }
    this.listeners.delete(listener);
    this.sendPeers();
  }
}

function parse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function send(ws, data) {
  try {
    ws.send(data instanceof Uint8Array ? data : JSON.stringify(data));
  } catch { /* the close event cleans up */ }
}

function close(ws) {
  try {
    ws.close(1000);
  } catch { /* already closed */ }
}
