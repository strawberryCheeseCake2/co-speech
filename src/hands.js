// Webcam + MediaPipe HandLandmarker. Each video frame becomes a `frame`:
//   { t, hands: { left?: Hand, right?: Hand } }
// with every point already mapped into canvas pixels (mirrored like a selfie, the video center-cropped to the canvas aspect),
// so a gesture made over the stage lands exactly on the sketch underneath it.
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';

const WASM = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/wasm';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

export const FINGERS = { thumb: [1, 2, 3, 4], index: [5, 6, 7, 8], middle: [9, 10, 11, 12], ring: [13, 14, 15, 16], little: [17, 18, 19, 20] };
export const CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [0, 17], [17, 18], [18, 19], [19, 20],
];

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

export class HandTracker {
  constructor({ video, width, height, onFrame }) {
    this.video = video;
    this.W = width;
    this.H = height;
    this.onFrame = onFrame;
    this.lastVideoTime = -1;
    this.prev = {}; // side -> smoothing state
    this.running = false;
    this.fps = 0;
  }

  async openCamera() {
    this.stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }, audio: false });
    this.video.srcObject = this.stream;
    await this.video.play();
  }

  // Pausing releases the camera (its light goes off); resuming opens it again.
  pause() {
    this.running = false;
    this.paused = true;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    this.prev = {};
    this.onFrame({ t: performance.now(), hands: {} });
  }

  async resume() {
    if (!this.paused) return;
    await this.openCamera();
    this.paused = false;
    this.lastVideoTime = -1;
    this.running = true;
    this.loop();
  }

  async start() {
    await this.openCamera();
    const vision = await FilesetResolver.forVisionTasks(WASM);
    const opts = (delegate) => ({
      baseOptions: { modelAssetPath: MODEL, delegate },
      runningMode: 'VIDEO',
      numHands: 2,
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
    try {
      this.landmarker = await HandLandmarker.createFromOptions(vision, opts('GPU'));
    } catch {
      this.landmarker = await HandLandmarker.createFromOptions(vision, opts('CPU'));
    }
    this.running = true;
    this.loop();
  }

  loop = () => {
    if (!this.running) return;
    const v = this.video;
    if (v.readyState >= 2 && v.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = v.currentTime;
      const t = performance.now();
      const res = this.landmarker.detectForVideo(v, t);
      const frame = this.toFrame(res, t);
      if (this.lastT) this.fps = this.fps * 0.9 + (1000 / Math.max(1, t - this.lastT)) * 0.1;
      this.lastT = t;
      this.onFrame(frame);
    }
    requestAnimationFrame(this.loop);
  };

  // Normalized video coords -> canvas pixels: mirror x, then undo the object-fit: cover crop.
  mapper() {
    const vw = this.video.videoWidth || 640;
    const vh = this.video.videoHeight || 480;
    const va = vw / vh;
    const sa = this.W / this.H;
    let fx = 1, fy = 1;
    if (va > sa) fx = sa / va;
    else fy = va / sa;
    return (p) => [((1 - p.x) - (1 - fx) / 2) / fx * this.W, (p.y - (1 - fy) / 2) / fy * this.H];
  }

  toFrame(res, t) {
    const map = this.mapper();
    const hands = {};
    const raw = [];
    (res.landmarks || []).forEach((lm, i) => {
      // MediaPipe labels handedness as if the image were mirrored; our frames are not, so swap.
      const label = res.handednesses?.[i]?.[0]?.categoryName;
      const side = label === 'Left' ? 'right' : 'left';
      raw.push({ side, pts: lm.map(map) });
    });
    if (raw.length === 2 && raw[0].side === raw[1].side) {
      // Same label twice: the one further left on screen is the user's left hand.
      raw.sort((a, b) => a.pts[0][0] - b.pts[0][0]);
      raw[0].side = 'left';
      raw[1].side = 'right';
    }
    for (const r of raw) hands[r.side] = this.describe(r.side, r.pts, t);
    for (const side of Object.keys(this.prev)) if (!hands[side] && t - this.prev[side].t > 300) delete this.prev[side];
    return { t, hands };
  }

  describe(side, pts, t) {
    const palmSize = Math.max(1, dist(pts[0], pts[9]));
    const wrist = pts[0];
    const ext = {};
    for (const f of ['index', 'middle', 'ring', 'little']) {
      const [mcp, pip, , tip] = FINGERS[f];
      ext[f] = dist(pts[tip], wrist) > dist(pts[pip], wrist) * 1.12 && dist(pts[tip], pts[mcp]) > palmSize * 0.45;
    }
    ext.thumb = dist(pts[4], pts[17]) > dist(pts[3], pts[17]) * 1.05 && dist(pts[4], pts[5]) > palmSize * 0.45;

    const prev = this.prev[side];
    const pinchD = dist(pts[4], pts[8]) / palmSize;
    // Hysteresis so a pinch trace does not flicker on and off.
    const pinch = prev?.pinch ? pinchD < 0.42 : pinchD < 0.28;

    const nExt = ['index', 'middle', 'ring', 'little'].filter((f) => ext[f]).length;
    let shape = 'other';
    if (pinch) shape = 'pinch';
    else if (ext.index && !ext.middle && !ext.ring && !ext.little) shape = ext.thumb ? 'L' : 'point';
    else if (nExt === 0) shape = 'fist';
    else if (nExt >= 4) shape = 'open';
    else if (ext.index && ext.middle && !ext.ring && !ext.little) shape = 'peace';

    const palm = [0, 5, 9, 13, 17].reduce((a, i) => [a[0] + pts[i][0] / 5, a[1] + pts[i][1] / 5], [0, 0]);
    const rawMain = pinch ? mid(pts[4], pts[8]) : shape === 'point' || shape === 'L' ? pts[8] : palm;

    // Light smoothing of the main point; reset when the main point changes meaning.
    let main = rawMain;
    if (prev && prev.shapeKey === mainKey(shape, pinch) && t - prev.t < 200) {
      const a = 0.55;
      main = [prev.main[0] + (rawMain[0] - prev.main[0]) * a, prev.main[1] + (rawMain[1] - prev.main[1]) * a];
    }
    let speed = 0;
    let vel = [0, 0];
    if (prev && t > prev.t && t - prev.t < 200) {
      const s = (t - prev.t) / 1000;
      const v = dist(main, prev.main) / s;
      speed = prev.speed * 0.5 + v * 0.5;
      vel = [prev.vel[0] * 0.5 + ((main[0] - prev.main[0]) / s) * 0.5, prev.vel[1] * 0.5 + ((main[1] - prev.main[1]) / s) * 0.5];
    }
    const indexDir = norm([pts[8][0] - pts[5][0], pts[8][1] - pts[5][1]]);
    const angle = (Math.atan2(pts[9][1] - pts[0][1], pts[9][0] - pts[0][0]) * 180) / Math.PI;
    this.prev[side] = { t, main, speed, vel, pinch, shapeKey: mainKey(shape, pinch) };
    return { side, pts, palmSize, ext, pinch, shape, palm, main, speed, vel, indexDir, angle, thumbIndex: dist(pts[4], pts[8]) };
  }
}

function mainKey(shape, pinch) {
  return pinch ? 'pinch' : shape === 'point' || shape === 'L' ? 'tip' : 'palm';
}

function norm(v) {
  const l = Math.hypot(v[0], v[1]) || 1;
  return [v[0] / l, v[1] / l];
}
