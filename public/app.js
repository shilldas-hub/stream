const DRIFT_SEC = 1.5;
const PING_MS = 20000;
const RECONNECT_MS = 1500;

const gate = document.getElementById("gate");
const remote = document.getElementById("remote");
const joinBtn = document.getElementById("joinBtn");
const connStatus = document.getElementById("connStatus");
const nowTitle = document.getElementById("nowTitle");
const nowUrl = document.getElementById("nowUrl");
const loadForm = document.getElementById("loadForm");
const trackUrlInput = document.getElementById("trackUrl");
const trackTitleInput = document.getElementById("trackTitle");
const playBtn = document.getElementById("playBtn");
const pauseBtn = document.getElementById("pauseBtn");
const stopBtn = document.getElementById("stopBtn");
const seekRange = document.getElementById("seekRange");
const posLabel = document.getElementById("posLabel");
const durLabel = document.getElementById("durLabel");
const mirror = document.getElementById("mirror");

let ws = null;
let pingTimer = null;
let reconnectTimer = null;
let joined = false;
let seekingLocal = false;
let lastState = null;
let deviceId = localStorage.getItem("vncd-device-id");
if (!deviceId) {
  deviceId = crypto.randomUUID();
  localStorage.setItem("vncd-device-id", deviceId);
}

function wsUrl() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/ws?role=web`;
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r.toString().padStart(2, "0")}`;
}

function setStatus(text, kind) {
  connStatus.textContent = text;
  connStatus.classList.remove("ok", "warn", "bad");
  if (kind) connStatus.classList.add(kind);
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function sendControl(action, extra = {}) {
  send({ type: "control", action, ...extra });
}

async function unlockAudio() {
  // iOS requires a user gesture to allow playback later.
  mirror.src = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=";
  try {
    await mirror.play();
  } catch {
    // ignore — gesture still counts for later load
  }
  mirror.pause();
  mirror.removeAttribute("src");
  mirror.load();
}

function applyMirror(state) {
  if (!state) return;
  const url = state.trackUrl || "";
  const wantPlay = Boolean(state.playing);
  const targetPos = Number(state.positionSec) || 0;
  const duration = state.durationSec == null ? null : Number(state.durationSec);

  if (url && mirror.getAttribute("data-url") !== url) {
    mirror.setAttribute("data-url", url);
    mirror.src = url;
    mirror.load();
  } else if (!url && mirror.src) {
    mirror.removeAttribute("data-url");
    mirror.removeAttribute("src");
    mirror.load();
  }

  const syncSeek = () => {
    if (!url) return;
    const drift = Math.abs((mirror.currentTime || 0) - targetPos);
    if (drift > DRIFT_SEC) {
      try {
        mirror.currentTime = targetPos;
      } catch {
        /* not seekable yet */
      }
    }
  };

  if (url) {
    if (mirror.readyState >= 1) syncSeek();
    else {
      const once = () => {
        syncSeek();
        mirror.removeEventListener("loadedmetadata", once);
      };
      mirror.addEventListener("loadedmetadata", once);
    }
  }

  if (wantPlay && url) {
    const p = mirror.play();
    if (p && typeof p.catch === "function") p.catch(() => {});
  } else {
    mirror.pause();
  }

  nowTitle.textContent = state.title || (url ? "Playing" : "Nothing playing");
  nowUrl.textContent = url || "";

  if (!seekingLocal) {
    const max = duration && duration > 0 ? duration : Math.max(targetPos, mirror.duration || 0, 0);
    seekRange.max = String(max > 0 ? max : 0);
    seekRange.value = String(Math.min(targetPos, max || targetPos));
    seekRange.disabled = !(url && max > 0);
    posLabel.textContent = formatTime(targetPos);
    durLabel.textContent = formatTime(max);
  }
}

function handleMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }

  switch (msg.type) {
    case "peers": {
      if (msg.androidConnected) {
        setStatus("Android connected", "ok");
      } else {
        setStatus("Waiting for Android…", "warn");
      }
      break;
    }
    case "state": {
      lastState = msg;
      applyMirror(msg);
      break;
    }
    case "pong":
      break;
    case "error":
      console.warn("relay error:", msg.message);
      break;
    default:
      break;
  }
}

function clearTimers() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function connect() {
  clearTimers();
  if (ws) {
    try {
      ws.onclose = null;
      ws.close();
    } catch {
      /* ignore */
    }
  }

  setStatus("Connecting…");
  ws = new WebSocket(wsUrl());

  ws.onopen = () => {
    send({ type: "hello", role: "web", deviceId });
    pingTimer = setInterval(() => send({ type: "ping" }), PING_MS);
  };

  ws.onmessage = (ev) => handleMessage(ev.data);

  ws.onclose = () => {
    setStatus("Disconnected — retrying…", "bad");
    clearTimers();
    reconnectTimer = setTimeout(connect, RECONNECT_MS);
  };

  ws.onerror = () => {
    // onclose will fire
  };
}

joinBtn.addEventListener("click", async () => {
  if (joined) return;
  joined = true;
  joinBtn.disabled = true;
  await unlockAudio();
  gate.hidden = true;
  gate.classList.add("hidden");
  remote.hidden = false;
  remote.classList.remove("hidden");
  connect();
});

loadForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const trackUrl = trackUrlInput.value.trim();
  if (!trackUrl) return;
  const title = trackTitleInput.value.trim() || undefined;
  sendControl("load", { trackUrl, ...(title ? { title } : {}), positionSec: 0 });
  // Optimistic local mirror so Safari starts under the same gesture chain when possible
  applyMirror({
    trackUrl,
    title: title || null,
    positionSec: 0,
    durationSec: lastState?.durationSec ?? null,
    playing: true,
    updatedAt: Date.now(),
  });
  sendControl("play");
});

playBtn.addEventListener("click", () => {
  sendControl("play");
  const p = mirror.play();
  if (p && typeof p.catch === "function") p.catch(() => {});
});

pauseBtn.addEventListener("click", () => {
  sendControl("pause");
  mirror.pause();
});

stopBtn.addEventListener("click", () => {
  sendControl("stop");
  mirror.pause();
  try {
    mirror.currentTime = 0;
  } catch {
    /* ignore */
  }
});

seekRange.addEventListener("pointerdown", () => {
  seekingLocal = true;
});

seekRange.addEventListener("pointerup", () => {
  seekingLocal = false;
  const positionSec = Number(seekRange.value) || 0;
  sendControl("seek", { positionSec });
  try {
    mirror.currentTime = positionSec;
  } catch {
    /* ignore */
  }
});

seekRange.addEventListener("change", () => {
  seekingLocal = false;
  const positionSec = Number(seekRange.value) || 0;
  sendControl("seek", { positionSec });
  try {
    mirror.currentTime = positionSec;
  } catch {
    /* ignore */
  }
});

seekRange.addEventListener("input", () => {
  posLabel.textContent = formatTime(Number(seekRange.value) || 0);
});

// Polling fallback if WS state is stale (optional soft sync)
setInterval(async () => {
  if (!joined) return;
  if (ws && ws.readyState === WebSocket.OPEN) return;
  try {
    const res = await fetch("/api/state", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    if (data.androidConnected) setStatus("Android connected (poll)", "ok");
    else setStatus("Waiting for Android…", "warn");
    applyMirror(data);
  } catch {
    /* offline */
  }
}, 4000);
