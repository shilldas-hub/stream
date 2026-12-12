import { parseAdts, initSegment, mediaSegment, SAMPLES_PER_FRAME } from "./fmp4.js";

const TYPE = 'audio/mp4; codecs="mp4a.40.2"';
// iPhone Safari has ManagedMediaSource (iOS 17.1+) and no plain MediaSource.
const Source = window.ManagedMediaSource || window.MediaSource;
const START_BUFFER = 0.35;
const TARGET_DELAY = 1.2;
const MAX_DELAY = 4;
const FAST_STUCK_MS = 7000;
const HTTP_STUCK_MS = 20000;

/**
 * Plays the phone's sound in one <audio> element.
 *   "fast": frames from the WebSocket through MediaSource, about a second behind.
 *   "http": the endless /audio.aac stream, several seconds behind, plays anywhere.
 * Starts fast and moves to http on its own when sound arrives but does not play.
 * start() must be called from a tap: iOS refuses to begin sound otherwise.
 */
export class LiveAudio {
  constructor(el, httpUrl) {
    this.el = el;
    this.httpUrl = httpUrl;
    this.mode = "off";
    this.blocked = false; // the browser wants another tap
    this.lastDataAt = 0;
    el.disableRemotePlayback = true; // required by ManagedMediaSource
    el.addEventListener("error", () => this.mode === "fast" && this.useHttp());
    setInterval(() => this.tick(), 500);
  }

  start() {
    this.blocked = false;
    if (Source && Source.isTypeSupported(TYPE)) this.useFast();
    else this.useHttp();
  }

  stop() {
    this.mode = "off";
    this.el.pause();
    this.el.removeAttribute("src");
    this.el.load();
  }

  useFast() {
    this.mode = "fast";
    this.queue = [];
    this.buffer = null;
    this.config = null;
    this.sequence = 1;
    this.samples = 0;
    this.stuckSince = 0;
    this.lastTime = 0;
    const source = new Source();
    this.source = source;
    source.addEventListener("sourceopen", () => {
      if (this.source !== source || this.buffer) return;
      this.buffer = source.addSourceBuffer(TYPE);
      this.buffer.addEventListener("updateend", () => this.pump());
      this.pump();
    });
    this.el.src = URL.createObjectURL(source);
    this.play();
  }

  useHttp() {
    this.mode = "http";
    this.source = null;
    this.buffer = null;
    this.stuckSince = 0;
    this.lastTime = 0;
    this.el.playbackRate = 1;
    this.el.src = `${this.httpUrl}&t=${Date.now()}`;
    this.play();
  }

  play() {
    this.el.play()?.catch((err) => {
      if (err.name === "NotAllowedError") this.blocked = true;
    });
  }

  /** Feed whole ADTS frames as they come off the WebSocket. */
  push(bytes) {
    this.lastDataAt = Date.now();
    if (this.mode !== "fast") return;
    const { config, frames } = parseAdts(bytes);
    if (!frames.length) return;
    if (!this.config) {
      this.config = config;
      this.queue.push(initSegment(config));
    }
    this.queue.push(mediaSegment(this.sequence++, this.samples, frames));
    this.samples += frames.length * SAMPLES_PER_FRAME;
    this.pump();
  }

  pump() {
    const sb = this.buffer;
    if (!sb || sb.updating || this.source?.readyState !== "open") return;
    try {
      if (this.queue.length) {
        sb.appendBuffer(this.queue[0]);
        this.queue.shift();
      } else if (sb.buffered.length && this.el.currentTime - sb.buffered.start(0) > 30) {
        sb.remove(0, this.el.currentTime - 10);
      }
    } catch (err) {
      console.warn("fast audio failed", err);
      this.useHttp();
    }
  }

  /** Seconds of sound waiting to be played, or null when unknown. */
  get delay() {
    const b = this.el.buffered;
    return this.mode === "fast" && b.length ? b.end(b.length - 1) - this.el.currentTime : null;
  }

  get receiving() {
    return Date.now() - this.lastDataAt < 2500;
  }

  get playing() {
    return this.mode !== "off" && this.advancing === true;
  }

  tick() {
    if (this.mode === "off") return;
    const now = this.el.currentTime;
    this.advancing = now !== this.lastTime && !this.el.paused;
    this.lastTime = now;

    if (this.mode === "fast" && this.delay !== null) {
      const b = this.el.buffered;
      const end = b.end(b.length - 1);
      const outside = now < b.start(b.length - 1);
      if (this.delay > MAX_DELAY || outside) this.el.currentTime = Math.max(b.start(b.length - 1), end - START_BUFFER);
      this.el.playbackRate = this.delay > TARGET_DELAY ? 1.06 : 1;
    }

    // Sound is arriving but the player is not moving.
    if (this.advancing || !this.receiving || this.blocked) {
      this.stuckSince = 0;
      return;
    }
    this.stuckSince ||= Date.now();
    if (Date.now() - this.stuckSince > (this.mode === "fast" ? FAST_STUCK_MS : HTTP_STUCK_MS)) this.useHttp();
    else if (this.el.paused) this.play();
  }
}
