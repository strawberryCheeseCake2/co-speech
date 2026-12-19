// Microphone -> local voice-activity detection -> realtime transcription (via /ws/transcribe).
//
// A speech segment starts when the voice rises above the noise floor and ends after 650 ms of silence (SketchAloud's
// pause threshold). Audio is streamed only inside segments (plus 300 ms of lead-in), and each pause commits the buffer,
// so each transcription item is exactly one segment. Words stream in while the user talks; each word's time on the
// shared clock (performance.now) is estimated from when it arrived and refined when the segment's transcript is final.

const PAUSE_MS = 650;
const PREROLL_CHUNKS = 3; // 300 ms
const MAX_SEGMENT_MS = 20000;
const LIVE_LAG_MS = 1100; // typical delay between saying a word and receiving it

export class SpeechInput {
  constructor({ onChange, onStatus } = {}) {
    this.onChange = onChange;
    this.onStatus = onStatus;
    this.segments = [];
    this.nextId = 1;
    this.enabled = true;
    this.speaking = false;
    this.level = 0; // 0..1 for meters and the VOICE global
    this.pitch = 0; // Hz, 0 when not voiced
    this.floorDb = -60;
    this.sensitivityDb = 12;
    this.minDb = -44;
    this.recent = []; // last voiced flags
    this.ring = [];
    this.seg = null;
    this.lastVoiced = 0;
  }

  async start() {
    this.connect();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.ctx = new AudioContext({ sampleRate: 24000 });
    await this.ctx.audioWorklet.addModule('/pcm-worklet.js');
    this.node = new AudioWorkletNode(this.ctx, 'pcm-capture');
    this.node.port.onmessage = (e) => this.onChunk(e.data);
    this.node.connect(this.ctx.destination); // outputs silence; keeps the node pulled by the graph
    this.attach();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
  }

  attach() {
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.source.connect(this.node);
  }

  // Pausing finishes the current segment and releases the microphone; resuming opens it again.
  async pause() {
    if (this.paused) return;
    this.paused = true;
    this.setEnabled(false);
    this.source?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.ring = [];
    this.level = 0;
    await this.ctx?.suspend();
  }

  async resume() {
    if (!this.paused) return;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.attach();
    await this.ctx.resume();
    this.recent = [];
    this.paused = false;
    this.setEnabled(true);
  }

  connect() {
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/transcribe`;
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => this.onStatus?.({ state: 'connecting' });
    ws.onmessage = (e) => this.onEvent(JSON.parse(e.data));
    ws.onclose = () => {
      this.onStatus?.({ state: 'closed' });
      // Reconnect; the realtime session also expires on its own after a while.
      setTimeout(() => this.connect(), 1500);
    };
  }

  send(data) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
  }

  setEnabled(on) {
    this.enabled = on;
    if (!on && this.seg) {
      // Close what was being said so its transcript still arrives.
      this.endSegment(performance.now());
      this.send(JSON.stringify({ type: 'commit' }));
    }
  }

  onChunk({ pcm, t, rms }) {
    const startPerf = performance.now() - (this.ctx.currentTime - t) * 1000;
    let peak = 0;
    let startedHere = false;
    let endedHere = false;
    rms.forEach((r, k) => {
      const tf = startPerf + k * 20;
      peak = Math.max(peak, r);
      if (!this.enabled) return;
      const ev = this.vadStep(r, tf);
      if (ev === 'start') startedHere = true;
      if (ev === 'end') endedHere = true;
    });
    const db = 20 * Math.log10(peak + 1e-9);
    this.level = Math.max(0, Math.min(1, (db + 60) / 50));
    // Voice pitch, for parameter modes. Held briefly across unvoiced chunks so it doesn't flicker to 0.
    const hz = this.level > 0.35 ? detectPitch(new Int16Array(pcm), 24000) : 0;
    if (hz) {
      this.pitch = this.pitch ? this.pitch * 0.4 + hz * 0.6 : hz;
      this.pitchAt = performance.now();
    } else if (performance.now() - (this.pitchAt || 0) > 250) this.pitch = 0;

    if (startedHere) {
      for (const c of this.ring.splice(0)) this.send(c);
    }
    if (this.seg || endedHere) this.send(pcm);
    else {
      this.ring.push(pcm);
      if (this.ring.length > PREROLL_CHUNKS) this.ring.shift();
    }
    if (endedHere) {
      this.send(JSON.stringify({ type: 'commit' }));
    }
  }

  vadStep(rms, tf) {
    const db = 20 * Math.log10(rms + 1e-9);
    if (!this.seg) {
      // Track the noise floor while nobody speaks; fast down, slow up.
      if (db < this.floorDb) this.floorDb = this.floorDb * 0.7 + db * 0.3;
      else if (db < this.floorDb + 6) this.floorDb = this.floorDb * 0.98 + db * 0.02;
      else this.floorDb += 0.01;
      this.floorDb = Math.max(-85, Math.min(-30, this.floorDb));
    }
    const thr = Math.max(this.floorDb + this.sensitivityDb, this.minDb);
    const voiced = db > thr;
    this.recent.push({ voiced, tf });
    if (this.recent.length > 8) this.recent.shift();

    if (!this.seg) {
      const n = this.recent.filter((r) => r.voiced).length;
      if (n >= 4) {
        const first = this.recent.find((r) => r.voiced).tf;
        this.startSegment(first - 100);
        this.lastVoiced = tf;
        return 'start';
      }
      return null;
    }
    if (voiced) this.lastVoiced = tf;
    if (tf - this.lastVoiced > PAUSE_MS) {
      this.endSegment(this.lastVoiced + 60);
      return 'end';
    }
    if (tf - this.seg.t0 > MAX_SEGMENT_MS) {
      // Very long monologue: close this segment and keep going in a new one.
      this.endSegment(tf);
      this.send(JSON.stringify({ type: 'commit' }));
      this.startSegment(tf);
    }
    return null;
  }

  startSegment(t0) {
    this.seg = { id: `S${this.nextId++}`, t0, t1: null, itemId: null, committed: false, partial: '', tokens: [], text: '', final: false, words: [] };
    this.segments.push(this.seg);
    this.speaking = true;
    this.onChange?.('start', this.seg);
  }

  endSegment(t1) {
    const seg = this.seg;
    if (!seg) return;
    seg.t1 = Math.max(seg.t0 + 100, t1);
    seg.committed = true;
    seg.committedAt = performance.now();
    this.seg = null;
    this.speaking = false;
    this.recent = [];
    retime(seg);
    this.onChange?.('end', seg);
  }

  segmentFor(itemId, { onCommit = false } = {}) {
    let seg = this.segments.find((s) => s.itemId === itemId);
    if (seg) return seg;
    // Items arrive in the same order the segments were opened.
    seg = this.segments.find((s) => !s.itemId && !s.final && (!onCommit || s.committed));
    if (!seg) return null;
    seg.itemId = itemId;
    return seg;
  }

  onEvent(evt) {
    const now = performance.now();
    switch (evt.type) {
      case 'proxy.ready':
        this.onStatus?.({ state: 'ready', model: evt.model });
        break;
      case 'conversation.item.input_audio_transcription.delta': {
        const seg = this.segmentFor(evt.item_id);
        if (!seg) return;
        seg.partial += evt.delta;
        const words = tokenize(seg.partial);
        // Each newly completed word gets this arrival time (the last token may still grow).
        while (seg.tokens.length < words.length) seg.tokens.push({ arrival: now });
        retime(seg);
        this.onChange?.('delta', seg);
        break;
      }
      case 'input_audio_buffer.committed':
        this.segmentFor(evt.item_id, { onCommit: true });
        break;
      case 'conversation.item.input_audio_transcription.completed': {
        const seg = this.segmentFor(evt.item_id, { onCommit: true });
        if (!seg) return;
        seg.text = (evt.transcript || '').trim();
        seg.final = true;
        retime(seg);
        this.onChange?.('final', seg);
        break;
      }
      case 'conversation.item.input_audio_transcription.failed': {
        const seg = this.segmentFor(evt.item_id, { onCommit: true });
        if (seg) {
          seg.final = true;
          seg.text = '';
          retime(seg);
          this.onChange?.('final', seg);
        }
        break;
      }
      case 'error':
        this.onStatus?.({ state: 'error', message: evt.error?.message || 'transcription error' });
        break;
    }
  }
}

export function tokenize(text) {
  return (text || '').trim().split(/\s+/).filter(Boolean);
}

// Gives every word of a segment a [t0, t1] on the shared clock.
// Final: spread over the segment in proportion to word length, blended with the live arrival times when they line up.
// Live: arrival time minus the typical transcription lag.
function retime(seg) {
  const final = seg.final;
  const words = tokenize(final ? seg.text : seg.partial);
  const t0 = seg.t0;
  const t1 = seg.t1 ?? performance.now();
  const span = Math.max(1, t1 - t0);
  const weights = words.map((w) => w.length + 1);
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  let acc = 0;
  const prop = weights.map((w) => {
    const s = t0 + (acc / total) * span;
    acc += w;
    return s;
  });
  const arrivals = seg.tokens.map((k) => k.arrival);
  const useArrivals = arrivals.length === words.length && arrivals.length > 1 && (!seg.committedAt || arrivals[0] < seg.committedAt);
  const starts = words.map((_, i) => {
    if (!useArrivals) return prop[i];
    const live = Math.min(t1, Math.max(t0, arrivals[i] - LIVE_LAG_MS));
    return final ? (prop[i] + live) / 2 : live;
  });
  for (let i = 1; i < starts.length; i++) starts[i] = Math.max(starts[i], starts[i - 1] + 40);
  seg.words = words.map((text, i) => ({ text, t0: starts[i], t1: i + 1 < words.length ? starts[i + 1] : Math.max(t1, starts[i] + 120) }));
}

// Autocorrelation pitch estimate (70–500 Hz) on the middle of a 100 ms chunk. Returns 0 when there is no clear period.
export function detectPitch(pcm, rate) {
  const n = 1200;
  const off = Math.max(0, Math.floor((pcm.length - n) / 2));
  const x = new Float32Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) mean += x[i] = pcm[off + i] / 32768;
  mean /= n;
  let energy = 0;
  for (let i = 0; i < n; i++) {
    x[i] -= mean;
    energy += x[i] * x[i];
  }
  if (energy < 1e-4) return 0;
  const minLag = Math.floor(rate / 500);
  const maxLag = Math.floor(rate / 70);
  const rs = new Float32Array(maxLag + 1);
  let best = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let c = 0, e1 = 0, e2 = 0;
    for (let i = 0; i + lag < n; i++) {
      c += x[i] * x[i + lag];
      e1 += x[i] * x[i];
      e2 += x[i + lag] * x[i + lag];
    }
    rs[lag] = c / Math.sqrt(e1 * e2 + 1e-12);
    best = Math.max(best, rs[lag]);
  }
  if (best < 0.6) return 0;
  // The shortest lag that is (nearly) as periodic as the best one is the period; longer ones are its multiples.
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    if (rs[lag] >= 0.9 * best && rs[lag] >= rs[lag - 1] && rs[lag] >= rs[lag + 1]) return rate / lag;
  }
  return 0;
}
