import { LiveAudio } from "./live-audio.js";
import { ScreenView } from "./screen-view.js";

const $ = (id) => document.getElementById(id);
const CODE_RE = /^[A-Z0-9]{8,32}$/;
const KIND_AUDIO = 1;
const KIND_JPEG = 2; // Android app 3.0
const KIND_VIDEO = 3;

let ws = null;
let code = "";
let audio = null;
let androidConnected = false;
let state = null;
let soundOn = true;

const screen = new ScreenView($("preview"), (msg) => sendJson(msg), (ratio) => $("previewWrap").style.setProperty("--ratio", String(ratio)));

// ---------- joining ----------

const cleanCode = (s) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
// The link shared from the Android app is https://host/#CODE. The part after #
// never reaches a server log.
$("codeInput").value = cleanCode(location.hash.slice(1)) || localStorage.getItem("vncd-code") || "";

function join() {
  code = cleanCode($("codeInput").value);
  if (!CODE_RE.test(code)) {
    $("codeError").textContent = "Enter the code shown in the Android app.";
    return;
  }
  localStorage.setItem("vncd-code", code);
  $("gate").hidden = true;
  $("gate").classList.add("hidden");
  $("remote").hidden = false;
  $("remote").classList.remove("hidden");
  audio = new LiveAudio($("audio"), `/audio.aac?code=${code}`);
  audio.start(); // inside the tap, which is what lets iOS play sound
  connect();
  setInterval(renderSound, 500);
}
$("joinBtn").addEventListener("click", join);
$("codeInput").addEventListener("keydown", (ev) => ev.key === "Enter" && join());

// ---------- connection ----------

function connect() {
  setStatus("Connecting…");
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws?role=web&code=${code}`);
  ws.binaryType = "arraybuffer";
  screen.reset();
  ws.onmessage = (ev) => (typeof ev.data === "string" ? onJson(JSON.parse(ev.data)) : onBinary(new Uint8Array(ev.data)));
  const ping = setInterval(() => sendJson({ type: "ping" }), 20000);
  ws.onclose = () => {
    clearInterval(ping);
    androidConnected = false;
    setStatus("Disconnected, retrying…", "bad");
    setTimeout(connect, 1500);
  };
}

function onJson(msg) {
  if (msg.type === "peers") {
    androidConnected = msg.androidConnected;
    if (!androidConnected) state = null;
    setStatus(androidConnected ? "Android connected" : "Android is not connected. Check the app and the code.", androidConnected ? "ok" : "warn");
  } else if (msg.type === "state") {
    state = msg;
  } else if (msg.type === "error") {
    console.warn("relay:", msg.message);
  }
  renderState();
}

function onBinary(bytes) {
  if (bytes[0] === KIND_AUDIO) audio.push(bytes.subarray(1));
  else if (bytes[0] === KIND_VIDEO) screen.pushVideo(bytes[1] === 1, bytes.subarray(2));
  else if (bytes[0] === KIND_JPEG) {
    screen.pushJpeg(bytes.subarray(1));
    sendJson({ type: "preview_shown" }); // asks the relay for the next one
  }
}

function sendJson(msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}
const send = (action, extra) => sendJson({ type: "control", action, ...extra });

// ---------- status ----------

function setStatus(text, kind) {
  $("connStatus").textContent = text;
  $("connStatus").className = `status mdc-typography--caption ${kind || ""}`;
}

function renderState() {
  $("nowTitle").textContent = state?.playerName || "Waiting for Android…";
  $("nowMeta").textContent = !state ? "" : state.playing ? "Playing on Android" : "Nothing playing";
  if (state && !state.sharing) $("preview").classList.remove("visible");
  $("previewText").textContent = !screen.supported ? "The picture needs iOS 16.4 or newer. Sound still works."
    : state?.videoError ? `Android could not send the picture: ${state.videoError}`
    : "Waiting for the picture…";
  renderSound();
}

/** Say which step the sound is stuck at. */
function soundStatus() {
  if (!soundOn) return ["Sound off. Tap to turn on.", "volume_off", ""];
  if (audio.blocked) return ["Tap here to turn on sound", "volume_up", "ask"];
  if (!androidConnected || !state) return ["Waiting for Android", "hourglass_empty", ""];
  switch (state.audio) {
    case "off": return ["Press Start sharing in the Android app", "volume_off", "warn"];
    case "no_permission": return ["Allow the microphone permission in the Android app. Android requires it for capturing sound.", "volume_off", "warn"];
    case "error": return [`Android could not capture sound: ${state.audioError || "unknown error"}`, "volume_off", "warn"];
    case "blocked": return [`${state.playerName || "This music app"} does not allow its sound to be captured. Choose Microphone in the Android app instead.`, "volume_off", "warn"];
    case "silent": return ["Connected. Nothing is playing on Android.", "volume_up", ""];
  }
  if (audio.filling && audio.mode === "fast") return ["Buffering sound…", "hourglass_empty", ""];
  if (!audio.playing) return ["Sound is arriving, starting player…", "hourglass_empty", ""];
  const delay = audio.delay;
  return [delay === null ? "Sound on" : `Sound on, ${delay.toFixed(1)} s buffered`, "volume_up", "ok"];
}

function renderSound() {
  if (!audio) return;
  const [text, icon, kind] = soundStatus();
  if ($("soundText").textContent !== text) $("soundText").textContent = text;
  $("soundIcon").textContent = icon;
  $("soundBtn").className = `sound-btn ${kind}`;
}

$("soundBtn").addEventListener("click", () => {
  if (audio.blocked || !soundOn) {
    soundOn = true;
    audio.start();
  } else {
    soundOn = false;
    audio.stop();
  }
  renderSound();
});

// ---------- controls ----------

$("playBtn").addEventListener("click", () => send("launch_player"));
$("pauseBtn").addEventListener("click", () => send("pause"));
$("nextBtn").addEventListener("click", () => send("next"));
$("prevBtn").addEventListener("click", () => send("previous"));
$("backBtn").addEventListener("click", () => send("back"));

if ("mediaSession" in navigator) {
  navigator.mediaSession.metadata = new MediaMetadata({ title: "vncd stream", artist: "Android" });
  const on = (name, fn) => {
    try { navigator.mediaSession.setActionHandler(name, fn); } catch { /* not supported here */ }
  };
  on("play", () => { audio?.play(); send("play"); });
  on("pause", () => send("pause"));
  on("nexttrack", () => send("next"));
  on("previoustrack", () => send("previous"));
}

// ---------- preview ----------

const wrap = $("previewWrap");
const clamp = (n) => Math.min(1, Math.max(0, n));
function pointAt(ev) {
  const r = wrap.getBoundingClientRect();
  return { x: clamp((ev.clientX - r.left) / r.width), y: clamp((ev.clientY - r.top) / r.height), px: ev.clientX, py: ev.clientY };
}

let down = null;
wrap.addEventListener("pointerdown", (ev) => {
  down = pointAt(ev);
  wrap.setPointerCapture(ev.pointerId);
});
wrap.addEventListener("pointercancel", () => { down = null; });
wrap.addEventListener("pointerup", (ev) => {
  if (!down) return;
  const up = pointAt(ev);
  if (Math.hypot(up.px - down.px, up.py - down.py) < 12) {
    send("tap", { x: down.x, y: down.y });
    wrap.classList.add("tapped");
    setTimeout(() => wrap.classList.remove("tapped"), 120);
  } else {
    send("swipe", { x: down.x, y: down.y, x2: up.x, y2: up.y });
  }
  down = null;
});
