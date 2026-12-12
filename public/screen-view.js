const ACK_EVERY = 5;

/** Draws the phone's screen on a canvas from H.264 frames (or JPEGs from app version 3.0). */
export class ScreenView {
  /**
   * @param send posts a JSON message to the relay
   * @param onSize called with width / height when the shape of the screen changes
   */
  constructor(canvas, send, onSize) {
    this.canvas = canvas;
    this.context = canvas.getContext("2d");
    this.send = send;
    this.onSize = onSize;
    this.decoder = null;
    this.received = 0;
    this.askedAt = 0;
    this.supported = "VideoDecoder" in window;
    // Phones drop the decoder of a page in the background.
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && this.received) this.restart();
    });
  }

  /** A new connection counts frames from zero. */
  reset() {
    this.received = 0;
    this.closeDecoder();
  }

  pushVideo(isKey, data) {
    // Tells the relay how far this viewer has got, so it can skip pictures
    // on a slow connection instead of delaying the sound behind them.
    if (++this.received % ACK_EVERY === 0) this.send({ type: "video_ack", count: this.received });
    if (!this.supported || document.hidden) return;

    if (isKey) {
      const codec = codecOf(data);
      if (!codec) return;
      if (this.codec !== codec || this.decoder?.state !== "configured") this.openDecoder(codec);
    }
    if (this.decoder?.state !== "configured") return this.askForKeyFrame();
    if (!isKey && this.decoder.decodeQueueSize > 10) return this.restart();
    try {
      this.decoder.decode(new EncodedVideoChunk({
        type: isKey ? "key" : "delta",
        timestamp: Math.round(performance.now() * 1000),
        data,
      }));
    } catch (err) {
      console.warn("video", err);
      this.restart();
    }
  }

  async pushJpeg(data) {
    this.draw(await createImageBitmap(new Blob([data], { type: "image/jpeg" })));
  }

  openDecoder(codec) {
    this.closeDecoder();
    this.codec = codec;
    const decoder = new VideoDecoder({
      output: (frame) => this.draw(frame),
      error: (err) => {
        console.warn("video", err);
        if (this.decoder === decoder) this.restart();
      },
    });
    decoder.configure({ codec, optimizeForLatency: true });
    this.decoder = decoder;
  }

  closeDecoder() {
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = null;
  }

  restart() {
    this.closeDecoder();
    this.askForKeyFrame();
  }

  askForKeyFrame() {
    if (Date.now() - this.askedAt < 2000) return;
    this.askedAt = Date.now();
    this.send({ type: "control", action: "refresh_video" });
  }

  draw(picture) {
    const width = picture.displayWidth ?? picture.width;
    const height = picture.displayHeight ?? picture.height;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.onSize(width / height);
    }
    this.context.drawImage(picture, 0, 0, width, height);
    picture.close();
    this.canvas.classList.add("visible");
  }
}

/** "avc1.42C01F" from the parameter set at the start of every key frame. */
function codecOf(data) {
  for (let i = 0; i + 6 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && (data[i + 3] & 31) === 7) {
      return "avc1." + [4, 5, 6].map((n) => data[i + n].toString(16).padStart(2, "0")).join("");
    }
  }
  return null;
}
