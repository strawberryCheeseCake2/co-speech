// Live input signals for sketches and parameter modes: continuous hand / voice features and discrete events.
import { tokenize } from './speech.js';

const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;
const clamp01 = (v) => Math.max(0, Math.min(1, v));

// One tracked hand as sketches and modes see it (canvas pixels).
export function handPayload(h, size) {
  const extended = ['thumb', 'index', 'middle', 'ring', 'little'].filter((f) => h.ext[f]).length;
  return {
    side: h.side,
    x: r1(h.main[0]),
    y: r1(h.main[1]),
    nx: r3(h.main[0] / size.w),
    ny: r3(h.main[1] / size.h),
    index: { x: r1(h.pts[8][0]), y: r1(h.pts[8][1]) },
    thumb: { x: r1(h.pts[4][0]), y: r1(h.pts[4][1]) },
    palm: { x: r1(h.palm[0]), y: r1(h.palm[1]) },
    pinch: h.pinch,
    pinchAmount: r3(clamp01((h.thumbIndex / h.palmSize - 0.15) / 1.0)),
    openness: extended / 5,
    shape: h.shape,
    vx: r1(h.vel[0]),
    vy: r1(h.vel[1]),
    speed: r1(h.speed),
    angle: r1(h.angle),
    size: r1(h.palmSize),
    landmarks: h.pts.map((p) => [Math.round(p[0]), Math.round(p[1])]),
  };
}

// Turns the frame stream into discrete hand events, debounced so tracking flicker doesn't fire them.
export class HandEvents {
  constructor() {
    this.sides = {}; // side -> { present, pinch, shape, cand, candT, lostT }
  }

  update(frame) {
    const events = [];
    const t = frame.t;
    for (const side of ['left', 'right']) {
      const h = frame.hands[side];
      let s = this.sides[side];
      if (h) {
        if (!s || !s.present) {
          if (!s || t - (s.lostT ?? 0) > 200 || !s.wasPresent) events.push({ type: 'handEnter', side });
          s = this.sides[side] = { present: true, wasPresent: true, pinch: h.pinch, shape: h.shape, cand: h.shape, candT: t, lostT: null };
          if (h.pinch) events.push({ type: 'pinchStart', side, x: r1(h.main[0]), y: r1(h.main[1]) });
          continue;
        }
        s.lostT = null;
        if (h.pinch !== s.pinch) {
          events.push({ type: h.pinch ? 'pinchStart' : 'pinchEnd', side, x: r1(h.main[0]), y: r1(h.main[1]) });
          s.pinch = h.pinch;
        }
        if (h.shape !== s.cand) {
          s.cand = h.shape;
          s.candT = t;
        } else if (s.cand !== s.shape && t - s.candT > 150) {
          events.push({ type: 'shapeChange', side, shape: s.cand, prev: s.shape });
          s.shape = s.cand;
        }
      } else if (s?.present) {
        s.lostT ??= t;
        if (t - s.lostT > 200) {
          s.present = false;
          if (s.pinch) events.push({ type: 'pinchEnd', side });
          s.pinch = false;
          events.push({ type: 'handLeave', side });
        }
      }
    }
    return events;
  }
}

export const normalizeWord = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// New recognized words (and a finished phrase) for a speech segment update.
export function wordEvents(kind, seg) {
  const events = [];
  const text = kind === 'final' ? seg.text : seg.partial;
  const words = tokenize(text);
  seg._sentWords ??= 0;
  // While streaming, the last token may still grow unless the text ends at a boundary.
  const ready = kind === 'final' || /[\s.,!?。！？]$/.test(seg.partial) ? words.length : words.length - 1;
  for (let i = seg._sentWords; i < ready; i++) {
    const word = normalizeWord(words[i]);
    if (word) events.push({ type: 'word', text: words[i], word });
  }
  seg._sentWords = Math.max(seg._sentWords, ready);
  if (kind === 'final' && seg.text) events.push({ type: 'phrase', text: seg.text });
  return events;
}

// A finished gesture element, summarized as an event.
export function gestureEvent(e) {
  const h = e.per[e.hands[0]];
  return {
    type: 'gesture',
    id: e.id,
    category: e.category,
    motion: e.motion,
    hands: e.hands,
    handshape: h.shape,
    shape: h.shapeGuess || 'hold',
    center: h.center || h.position,
    radius: h.meanRadius ?? null,
    start: h.start || h.position,
    end: h.end || h.position,
    bbox: h.bbox || null,
    heading: h.netMovement?.heading || null,
    duration: Math.round(e.duration) / 1000,
    span: e.bimanual?.span.mean ?? null,
  };
}

export function voicePayload(speech) {
  const pitch = speech.pitch || 0;
  return {
    level: r3(speech.level),
    speaking: speech.speaking,
    pitch: r1(pitch),
    pitchNorm: pitch ? r3(clamp01(Math.log(pitch / 80) / Math.log(400 / 80))) : 0,
    text: (speech.seg?.partial || '').trim(),
  };
}
