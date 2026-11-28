const PING_MS = 20000;
const RECONNECT_MS = 1500;

const gate = document.getElementById("gate");
const remote = document.getElementById("remote");
const joinBtn = document.getElementById("joinBtn");
const connStatus = document.getElementById("connStatus");
const nowTitle = document.getElementById("nowTitle");
const nowMeta = document.getElementById("nowMeta");
const playBtn = document.getElementById("playBtn");
const pauseBtn = document.getElementById("pauseBtn");
const previewWrap = document.getElementById("previewWrap");
const previewImg = document.getElementById("previewImg");
const previewPlaceholder = document.getElementById("previewPlaceholder");

let ws = null;
let pingTimer = null;
let reconnectTimer = null;
let joined = false;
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

function applyState(state) {
  if (!state) return;
  lastState = state;
  const pkg = state.playerPackage || "";
  const title = state.title || (pkg ? pkg : "Android remote");
  nowTitle.textContent = title;
  const bits = [];
  bits.push(state.playing ? "Playing" : "Idle");
  bits.push(state.previewEnabled ? "Preview on" : "Preview off");
  if (pkg) bits.push(pkg);
  nowMeta.textContent = bits.join(" · ");
}

function showPreview(msg) {
  if (!msg || !msg.data) return;
  const mime = msg.mime || "image/jpeg";
  previewImg.src = `data:${mime};base64,${msg.data}`;
  previewImg.classList.add("visible");
  previewPlaceholder.classList.add("hidden");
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
      applyState(msg);
      break;
    }
    case "preview": {
      showPreview(msg);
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

function normalizedTap(clientX, clientY) {
  const rect = previewImg.getBoundingClientRect();
  if (!previewImg.classList.contains("visible") || rect.width <= 0 || rect.height <= 0) {
    return null;
  }
  const x = (clientX - rect.left) / rect.width;
  const y = (clientY - rect.top) / rect.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x, y };
}

function onPreviewPointer(ev) {
  ev.preventDefault();
  const point = ev.changedTouches ? ev.changedTouches[0] : ev;
  const coords = normalizedTap(point.clientX, point.clientY);
  if (!coords) return;
  sendControl("tap", { x: coords.x, y: coords.y });
  previewWrap.classList.add("tapped");
  setTimeout(() => previewWrap.classList.remove("tapped"), 120);
}

joinBtn.addEventListener("click", () => {
  if (joined) return;
  joined = true;
  joinBtn.disabled = true;
  gate.hidden = true;
  gate.classList.add("hidden");
  remote.hidden = false;
  remote.classList.remove("hidden");
  connect();
});

playBtn.addEventListener("click", () => {
  sendControl("launch_player");
  sendControl("play");
});

pauseBtn.addEventListener("click", () => {
  sendControl("pause");
});

let lastTouchTapMs = 0;
previewWrap.addEventListener(
  "touchend",
  (ev) => {
    lastTouchTapMs = Date.now();
    onPreviewPointer(ev);
  },
  { passive: false },
);
previewWrap.addEventListener("click", (ev) => {
  // Ignore the synthetic click that follows touchend on mobile.
  if (Date.now() - lastTouchTapMs < 500) return;
  onPreviewPointer(ev);
});

setInterval(async () => {
  if (!joined) return;
  if (ws && ws.readyState === WebSocket.OPEN) return;
  try {
    const res = await fetch("/api/state", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    if (data.androidConnected) setStatus("Android connected (poll)", "ok");
    else setStatus("Waiting for Android…", "warn");
    applyState(data);
  } catch {
    /* offline */
  }
}, 4000);
