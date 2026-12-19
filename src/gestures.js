// Online gesture segmentation + parametrization.
//
// Segmentation (the "strokes" of co-speech gesture): the frame stream is cut wherever the set of visible hands, the
// motion state (moving / holding) or the pinch state changes, with debouncing. Each piece becomes a gesture element.
//
// Parametrization follows JustShape's gates and functions, computed directly from the 21 landmarks:
//   Gate 1 handedness (unimanual / bimanual) → Gate 2 intent (deictic / iconic) → Gate 3 time (static / dynamic)
//   get_position, get_direction, get_length, get_trajectory, get_angle  (+ path shape descriptors for creative coding)

const KEEP_MS = 180000;
const MOVE_ON = 140; // px/s on the canvas
const MOVE_OFF = 70;

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const r0 = (v) => Math.round(v);
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
const pt = (p) => [r0(p[0]), r0(p[1])];

export class GestureSegmenter {
  constructor({ onElement } = {}) {
    this.onElement = onElement;
    this.frames = [];
    this.open = null; // { label, t0, startIndex }
    this.cand = null;
    this.moving = false;
    this.elements = [];
    this.nextId = 1;
  }

  push(frame) {
    this.frames.push(frame);
    if (this.frames.length > 10 && frame.t - this.frames[0].t > KEEP_MS) {
      const drop = this.frames.findIndex((f) => frame.t - f.t <= KEEP_MS);
      this.frames.splice(0, drop);
      if (this.open) this.open.startIndex = Math.max(0, this.open.startIndex - drop);
      if (this.cand) this.cand.index = Math.max(0, this.cand.index - drop);
    }
    const label = this.label(frame);
    const cur = this.open?.label ?? null;
    if (label === cur) {
      this.cand = null;
      return;
    }
    if (!this.cand || this.cand.label !== label) this.cand = { label, t: frame.t, index: this.frames.length - 1 };
    if (frame.t - this.cand.t >= debounce(cur, label)) {
      const { t, index } = this.cand;
      this.cand = null;
      this.close(t, index);
      if (label) this.open = { label, t0: t, startIndex: index };
    }
  }

  label(frame) {
    const sides = Object.keys(frame.hands).sort();
    if (!sides.length) {
      this.moving = false;
      return null;
    }
    const maxSpeed = Math.max(...sides.map((s) => frame.hands[s].speed));
    this.moving = this.moving ? maxSpeed > MOVE_OFF : maxSpeed > MOVE_ON;
    const handsKey = sides.length === 2 ? 'both' : sides[0];
    const pinchKey = sides.filter((s) => frame.hands[s].pinch).join('+');
    return `${handsKey}|${this.moving ? 'move' : 'hold'}|${pinchKey}`;
  }

  close(t1, endIndex) {
    const open = this.open;
    this.open = null;
    if (!open) return;
    const frames = this.frames.slice(open.startIndex, endIndex);
    const el = describeElement({ label: open.label, t0: open.t0, t1, frames });
    if (!el) return;
    el.id = `G${this.nextId++}`;
    this.elements.push(el);
    this.onElement?.(el);
  }

  // The element still being performed, described with what has been seen so far (for live feedback and for a turn
  // that is cut while the user is still gesturing).
  current(now) {
    if (!this.open) return null;
    const frames = this.frames.slice(this.open.startIndex);
    const el = describeElement({ label: this.open.label, t0: this.open.t0, t1: now ?? frames.at(-1)?.t ?? this.open.t0, frames, live: true });
    if (el) el.id = `G${this.nextId}`;
    return el;
  }

  // Close the open element at `t` so a turn can include it; a new one opens on the next frame if the hands stay.
  cut(t) {
    if (!this.open) return;
    this.close(t, this.frames.length);
  }
}

function debounce(from, to) {
  if (to === null) return 250;
  if (from === null) return 120;
  const [fh, fm, fp] = from.split('|');
  const [th, tm, tp] = to.split('|');
  if (fh !== th || fp !== tp) return 150;
  if (fm === 'move' && tm === 'hold') return 220;
  return 100;
}

export function describeElement({ label, t0, t1, frames, live = false }) {
  const [handsKey, motionKey, pinchKey] = label.split('|');
  const duration = t1 - t0;
  const dynamic = motionKey === 'move';
  if (!live) {
    if (frames.length < 3) return null;
    if (dynamic && duration < 150) return null;
    if (!dynamic && duration < 300) return null;
  }
  if (!frames.length) return null;
  const sides = handsKey === 'both' ? ['left', 'right'] : [handsKey];
  const per = {};
  for (const side of sides) {
    const samples = frames.filter((f) => f.hands[side]).map((f) => ({ t: f.t, h: f.hands[side] }));
    if (samples.length) per[side] = analyzeHand(samples, dynamic);
  }
  const present = Object.keys(per);
  if (!present.length) return null;

  // An idle hand resting in view for a long time is not a gesture; dropping it keeps it from swallowing every phrase.
  if (!live && !dynamic && present.length === 1) {
    const h = per[present[0]];
    if (duration > 4000 && !['point', 'L', 'pinch'].includes(h.shape)) return null;
  }

  const bimanual = present.length === 2;
  let category;
  if (bimanual) category = dynamic ? 'bimanual_dynamic' : 'bimanual_static';
  else {
    const h = per[present[0]];
    if (h.shape === 'point' && (!dynamic || h.pathLength < 60)) category = 'unimanual_deictic';
    else category = dynamic ? 'unimanual_iconic_dynamic' : 'unimanual_iconic_static';
  }
  const el = {
    t0,
    t1,
    duration,
    label,
    live,
    category,
    motion: dynamic ? 'dynamic' : 'static',
    hands: present,
    pinchTrace: dynamic && !!pinchKey,
    per,
  };
  if (bimanual) el.bimanual = analyzeBimanual(frames);
  return el;
}

function majority(list) {
  const c = {};
  for (const v of list) c[v] = (c[v] || 0) + 1;
  return Object.entries(c).sort((a, b) => b[1] - a[1])[0]?.[0];
}

function analyzeHand(samples, dynamic) {
  const shape = majority(samples.map((s) => s.h.shape));
  const path = samples.map((s) => s.h.main);
  const t0 = samples[0].t;
  const t1 = samples.at(-1).t;
  const out = {
    shape,
    pinch: samples.filter((s) => s.h.pinch).length > samples.length / 2,
    samples: samples.length,
    drawPath: decimate(path, 90).map(pt),
  };
  const mean = (f) => {
    let x = 0, y = 0;
    for (const s of samples) {
      const p = f(s.h);
      x += p[0];
      y += p[1];
    }
    return [x / samples.length, y / samples.length];
  };
  out.position = pt(mean((h) => h.main)); // get_position
  out.indexTip = pt(mean((h) => h.pts[8]));
  out.thumbTip = pt(mean((h) => h.pts[4]));
  const dir = mean((h) => h.indexDir);
  const dl = Math.hypot(dir[0], dir[1]) || 1;
  out.direction = [r2(dir[0] / dl), r2(dir[1] / dl)]; // get_direction (index finger)
  out.directionDeg = r0((Math.atan2(dir[1], dir[0]) * 180) / Math.PI);
  out.thumbIndexSpan = r0(samples.reduce((a, s) => a + s.h.thumbIndex, 0) / samples.length); // get_length
  out.handSize = r0(samples.reduce((a, s) => a + s.h.palmSize, 0) / samples.length);
  const angles = unwrap(samples.map((s) => s.h.angle));
  out.twistDeg = r0(angles.at(-1) - angles[0]); // get_angle over time
  out.peakSpeed = r0(Math.max(...samples.map((s) => s.h.speed)));

  const len = pathLength(path);
  out.pathLength = r0(len);
  if (!dynamic) return out;

  const net = [path.at(-1)[0] - path[0][0], path.at(-1)[1] - path[0][1]];
  const netLen = Math.hypot(net[0], net[1]);
  const dur = Math.max(1, t1 - t0) / 1000;
  const bb = bbox(path);
  const res = resample(path, 32);
  const turning = totalTurning(res);
  const closed = len > 120 && dist(path[0], path.at(-1)) < Math.max(30, 0.2 * len);
  const centroid = res.reduce((a, p) => [a[0] + p[0] / res.length, a[1] + p[1] / res.length], [0, 0]);
  const radii = res.map((p) => dist(p, centroid));
  const rMean = radii.reduce((a, b) => a + b, 0) / radii.length;
  const rStd = Math.sqrt(radii.reduce((a, b) => a + (b - rMean) ** 2, 0) / radii.length);
  const reversals = countReversals(res, bb);
  const corners = countCorners(resample(path, 16));

  let shapeGuess = 'curve';
  const straightness = len ? netLen / len : 0;
  if (len < 40) shapeGuess = 'small jiggle';
  else if (Math.abs(turning) > 560 && rStd / (rMean || 1) > 0.25) shapeGuess = 'spiral';
  else if (Math.abs(turning) > 560) shapeGuess = 'repeated loops (circling)';
  else if (closed && Math.abs(turning) > 250 && corners <= 1) shapeGuess = bb.w / Math.max(1, bb.h) > 0.7 && bb.w / Math.max(1, bb.h) < 1.4 ? 'circle' : 'ellipse';
  else if (closed && corners >= 2) shapeGuess = corners === 3 ? 'triangle-like closed shape' : corners === 4 ? 'rectangle-like closed shape' : `closed polygon (~${corners} corners)`;
  else if (straightness > 0.88) shapeGuess = 'straight line';
  else if (reversals >= 3) shapeGuess = 'zigzag / back-and-forth oscillation';
  else if (Math.abs(turning) > 100) shapeGuess = 'arc';

  Object.assign(out, {
    shapeGuess,
    trajectory: resample(path, 24).map(pt), // get_trajectory
    start: pt(path[0]),
    end: pt(path.at(-1)),
    bbox: { x: r0(bb.x), y: r0(bb.y), w: r0(bb.w), h: r0(bb.h) },
    netMovement: { dx: r0(net[0]), dy: r0(net[1]), heading: headingWord(net), straightness: r2(straightness) },
    turningDeg: r0(turning),
    rotationSense: Math.abs(turning) > 90 ? (turning > 0 ? 'clockwise' : 'counter-clockwise') : 'none',
    closed,
    center: pt(centroid),
    meanRadius: r0(rMean),
    corners,
    // Reversals are only an oscillation when the path is not simply going around a loop.
    oscillations: reversals >= 2 && !closed && Math.abs(turning) < 300 ? { reversals, frequencyHz: r1(reversals / 2 / dur) } : null,
    meanSpeed: r0(len / dur),
    durationS: r1(dur),
  });
  return out;
}

function analyzeBimanual(frames) {
  const both = frames.filter((f) => f.hands.left && f.hands.right);
  if (!both.length) return null;
  const spans = both.map((f) => dist(f.hands.left.main, f.hands.right.main));
  const indexSpans = both.map((f) => dist(f.hands.left.pts[8], f.hands.right.pts[8]));
  const mids = both.map((f) => [(f.hands.left.main[0] + f.hands.right.main[0]) / 2, (f.hands.left.main[1] + f.hands.right.main[1]) / 2]);
  const angles = unwrap(both.map((f) => (Math.atan2(f.hands.right.main[1] - f.hands.left.main[1], f.hands.right.main[0] - f.hands.left.main[0]) * 180) / Math.PI));
  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const first = both[0];
  const last = both.at(-1);
  const startSpan = spans[0];
  const endSpan = spans.at(-1);
  const dirs = both.map((f) => {
    const a = f.hands.left.indexDir, b = f.hands.right.indexDir;
    return (Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1]))) * 180) / Math.PI;
  });
  return {
    span: { start: r0(startSpan), mean: r0(avg(spans)), end: r0(endSpan), change: r2(endSpan / Math.max(1, startSpan)) }, // get_length
    indexTipSpan: r0(avg(indexSpans)),
    midpoint: pt(mids.reduce((a, p) => [a[0] + p[0] / mids.length, a[1] + p[1] / mids.length], [0, 0])), // get_position
    lineAngleDeg: r0(avg(angles)),
    lineRotationDeg: r0(angles.at(-1) - angles[0]),
    angleBetweenIndexFingersDeg: r0(avg(dirs)), // get_angle
    startPoints: { left: pt(first.hands.left.main), right: pt(first.hands.right.main) },
    endPoints: { left: pt(last.hands.left.main), right: pt(last.hands.right.main) },
    meanPoints: {
      left: pt(both.reduce((a, f) => [a[0] + f.hands.left.main[0] / both.length, a[1] + f.hands.left.main[1] / both.length], [0, 0])),
      right: pt(both.reduce((a, f) => [a[0] + f.hands.right.main[0] / both.length, a[1] + f.hands.right.main[1] / both.length], [0, 0])),
    },
  };
}

// ---------- geometry helpers ----------
export function pathLength(p) {
  let l = 0;
  for (let i = 1; i < p.length; i++) l += dist(p[i - 1], p[i]);
  return l;
}

export function resample(p, n) {
  if (p.length < 2) return p.slice();
  const L = pathLength(p);
  if (L === 0) return Array.from({ length: n }, () => p[0]);
  const step = L / (n - 1);
  const out = [p[0]];
  let acc = 0;
  for (let i = 1; i < p.length && out.length < n; i++) {
    let a = p[i - 1];
    const b = p[i];
    let d = dist(a, b);
    while (acc + d >= step && out.length < n) {
      const k = (step - acc) / d;
      const q = [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
      out.push(q);
      a = q;
      d = dist(a, b);
      acc = 0;
    }
    acc += d;
  }
  while (out.length < n) out.push(p.at(-1));
  return out;
}

function decimate(p, max) {
  if (p.length <= max) return p;
  const out = [];
  for (let i = 0; i < max; i++) out.push(p[Math.round((i * (p.length - 1)) / (max - 1))]);
  return out;
}

function bbox(p) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of p) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function totalTurning(p) {
  let sum = 0;
  let prev = null;
  for (let i = 1; i < p.length; i++) {
    const dx = p[i][0] - p[i - 1][0];
    const dy = p[i][1] - p[i - 1][1];
    if (Math.hypot(dx, dy) < 1e-6) continue;
    const a = Math.atan2(dy, dx);
    if (prev !== null) {
      let d = a - prev;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      sum += d;
    }
    prev = a;
  }
  return (sum * 180) / Math.PI; // y grows downward, so positive = clockwise on screen
}

function countReversals(p, bb) {
  const axis = bb.w >= bb.h ? 0 : 1;
  let last = 0;
  let n = 0;
  for (let i = 1; i < p.length; i++) {
    const d = p[i][axis] - p[i - 1][axis];
    if (Math.abs(d) < 3) continue;
    const s = Math.sign(d);
    if (last && s !== last) n++;
    last = s;
  }
  return n;
}

function countCorners(p) {
  let n = 0;
  for (let i = 1; i < p.length - 1; i++) {
    const a = Math.atan2(p[i][1] - p[i - 1][1], p[i][0] - p[i - 1][0]);
    const b = Math.atan2(p[i + 1][1] - p[i][1], p[i + 1][0] - p[i][0]);
    let d = Math.abs(b - a);
    if (d > Math.PI) d = 2 * Math.PI - d;
    if (d > (55 * Math.PI) / 180) n++;
  }
  return n;
}

function unwrap(deg) {
  const out = [deg[0]];
  for (let i = 1; i < deg.length; i++) {
    let d = deg[i] - deg[i - 1];
    while (d > 180) d -= 360;
    while (d < -180) d += 360;
    out.push(out[i - 1] + d);
  }
  return out;
}

function headingWord([dx, dy]) {
  if (Math.hypot(dx, dy) < 25) return 'returns near its start';
  const a = (Math.atan2(-dy, dx) * 180) / Math.PI; // math convention, up = +90
  const words = ['right', 'up-right', 'up', 'up-left', 'left', 'down-left', 'down', 'down-right'];
  return words[((Math.round(a / 45) % 8) + 8) % 8];
}
