// Captures mono audio (the AudioContext runs at 24 kHz) as PCM16 in 100 ms chunks,
// with one RMS value per 20 ms sub-frame for voice-activity detection on the main thread.
const CHUNK = 2400;
const SUB = 480;

class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Int16Array(CHUNK);
    this.n = 0;
    this.rms = [];
    this.acc = 0;
    this.accN = 0;
    this.t0 = null;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    if (this.n === 0 && this.t0 === null) this.t0 = currentTime;
    for (let i = 0; i < ch.length; i++) {
      const s = Math.max(-1, Math.min(1, ch[i]));
      this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      this.acc += s * s;
      if (++this.accN === SUB) {
        this.rms.push(Math.sqrt(this.acc / SUB));
        this.acc = 0;
        this.accN = 0;
      }
      if (this.n === CHUNK) {
        this.port.postMessage({ pcm: this.buf.buffer, t: this.t0, rms: this.rms }, [this.buf.buffer]);
        this.buf = new Int16Array(CHUNK);
        this.n = 0;
        this.rms = [];
        this.t0 = currentTime + (i + 1) / sampleRate;
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
