import { HandTracker, CONNECTIONS } from './hands.js';
import { GestureSegmenter } from './gestures.js';
import { SpeechInput } from './speech.js';
import { toPhrases, align, buildPrompt, buildModePrompt, renderGestureImage, drawElement } from './fusion.js';
import { Sandbox } from './sandbox.js';
import { streamGenerate, parseOutput, parseModeOutput } from './llm.js';
import { handPayload, HandEvents, wordEvents, gestureEvent, voicePayload } from './signals.js';

const SIZE = { w: 800, h: 600 };
const BLANK = `function setup() {\n  createCanvas(${SIZE.w}, ${SIZE.h});\n}\n\nfunction draw() {\n  background(17);\n}\n`;
const GESTURE_LOOKBACK_MS = 3000; // gestures this long before the turn's first word still belong to it
const GESTURE_ONLY_WINDOW_MS = 15000;
const $ = (id) => document.getElementById(id);

// ---------- state ----------
const state = {
  code: '', // '' = nothing generated yet (a blank canvas runs)
  params: [],
  auto: true,
  pauseMs: 900,
  turnCut: 0, // everything before this belongs to an earlier turn
  manual: false,
  gen: null, // { abort, turn, fusion, elements }
  lastFrame: null,
  liveFusion: null,
  history: [],
  currentHistory: -1,
  watchUntil: 0,
  repaired: false,
  turnCount: 0,
  // Parameter modes: mapping scripts that let live hands and voice drive the piece.
  modes: [],
  // 'sketch' = turns author the sketch · 'modeEdit' = turns author the mode `id` · 'perform' = mode `id` is live, no turns
  view: { kind: 'sketch', id: null },
  recentWords: [],
};

const sandbox = new Sandbox($('sketch'), SIZE);
const segmenter = new GestureSegmenter({
  onElement: (e) => state.view.kind === 'perform' && sandbox.post({ type: 'events', events: [gestureEvent(e)] }),
});
const speech = new SpeechInput({ onChange: onSpeechChange, onStatus: onSpeechStatus });
const handEvents = new HandEvents();
let tracker = null;
let micModel = '';
let liveDirty = true;
const paramEls = new Map(); // slider name -> { input, out }

// ---------- startup ----------
restore();
runSketch(state.code);
renderParams();
renderModes();
$('code').value = state.code;
fetch('/api/config')
  .then((r) => r.json())
  .then((c) => {
    $('modelStatus').textContent = `${c.model} · ${c.effort}`;
    if (!c.hasKey) setChip('modelStatus', 'err', 'OPENAI_API_KEY missing in .env');
  });

$('startBtn').onclick = async () => {
  $('startBtn').disabled = true;
  state.turnCut = performance.now();
  try {
    tracker = new HandTracker({ video: $('video'), width: SIZE.w, height: SIZE.h, onFrame });
    await tracker.start();
    setChip('camStatus', 'ok', 'camera');
    $('camBtn').disabled = false;
  } catch (e) {
    setChip("camStatus", "err", `camera: ${e?.message || e}`);
  }
  try {
    await speech.start();
    setChip('micStatus', 'warn', 'mic: connecting');
    $('micBtn').disabled = false;
  } catch (e) {
    setChip('micStatus', 'err', `mic: ${e.message}`);
  }
  $('startPane').hidden = true;
};

function onSpeechStatus(s) {
  if (s.state === 'ready') micModel = s.model;
  if (speech.paused && s.state !== 'error') return;
  if (s.state === 'ready') setChip('micStatus', 'ok', `mic · ${s.model}`);
  else if (s.state === 'closed') setChip('micStatus', 'warn', 'mic: reconnecting');
  else if (s.state === 'error') setChip('micStatus', 'err', `speech: ${s.message.slice(0, 80)}`);
}

function setChip(id, cls, text) {
  const el = $(id);
  el.className = `chip ${cls}`;
  el.textContent = text;
  el.title = text;
}

// ---------- per video frame ----------
function onFrame(frame) {
  state.lastFrame = frame;
  segmenter.push(frame);
  // Live inputs for sketches and parameter modes.
  sandbox.post({
    type: 'hands',
    hands: Object.values(frame.hands).map((h) => handPayload(h, SIZE)),
    events: handEvents.update(frame),
  });
}

function onSpeechChange(kind, seg) {
  liveDirty = true;
  if (kind !== 'delta' && kind !== 'final') return;
  const events = wordEvents(kind, seg);
  if (!events.length) return;
  sandbox.post({ type: 'events', events });
  if (state.view.kind === 'perform') {
    for (const e of events) if (e.type === 'word') state.recentWords.push(e.text);
    state.recentWords = state.recentWords.slice(-14);
  }
}

// ---------- the turn buffer ----------
function bufferSegments() {
  return speech.segments.filter((s) => !s.used && s.t0 >= state.turnCut - 200);
}

function bufferElements(segs, now = performance.now()) {
  const els = segmenter.elements.filter((e) => !e.used && e.t1 > state.turnCut);
  const spoken = segs.filter((s) => s.words.length);
  const from = spoken.length ? Math.min(...spoken.map((s) => s.t0)) - GESTURE_LOOKBACK_MS : now - GESTURE_ONLY_WINDOW_MS;
  return els.filter((e) => e.t1 >= from);
}

// Runs ~10 times a second: decides when a turn is over.
setInterval(() => {
  const now = performance.now();
  const segs = bufferSegments();
  // A committed segment whose transcript never came back (dropped item) must not block turns forever.
  for (const s of segs) if (!s.final && s.committedAt && now - s.committedAt > 6000) s.final = true;
  const pending = speech.speaking || segs.some((s) => !s.final);
  if (state.view.kind === 'perform') return; // performing: speech and gestures drive the mode, not the LLM
  if (state.gen) return; // the next turn waits and accumulates while a generation runs
  if (state.manual && !pending) return commitTurn();
  if (!state.auto || pending) return;
  const said = segs.filter((s) => s.final && s.text);
  if (!said.length) return;
  const lastEnd = Math.max(...said.map((s) => s.t1));
  // Let a gesture that is still moving finish (but not forever).
  const moving = segmenter.open?.label.includes('|move|');
  if (now - lastEnd >= state.pauseMs && (!moving || now - lastEnd > state.pauseMs + 2500)) commitTurn();
}, 100);

function commitTurn() {
  state.manual = false;
  const now = performance.now();
  segmenter.cut(now);
  const segs = bufferSegments().filter((s) => s.final);
  const elements = bufferElements(segs, now);
  for (const s of segs) s.used = true;
  for (const e of segmenter.elements) if (e.t1 <= now) e.used = true;
  state.turnCut = now;
  liveDirty = true;
  const spoken = segs.filter((s) => s.words.length);
  if (!spoken.length && !elements.length) return;
  const t0 = Math.min(...spoken.map((s) => s.t0), ...elements.map((e) => e.t0));
  const turn = { id: ++state.turnCount, t0, t1: now, segments: spoken, elements };
  if (state.view.kind === 'modeEdit') generateMode(turn, state.view.id);
  else generate(turn);
}

// ---------- generation ----------
async function generate(turn) {
  const phrases = toPhrases(turn.segments);
  const fusion = align(phrases, turn.elements);
  const abort = new AbortController();
  state.gen = { abort, turn, fusion, elements: turn.elements, started: performance.now() };
  setGenerating(true, 'reading gestures + speech…');

  const snapshot = state.code ? await sandbox.snapshot() : null;
  const image = await renderGestureImage({ snapshot, elements: turn.elements, fusion, size: SIZE });
  const user = buildPrompt({ turn, fusion, phrases, elements: turn.elements, code: state.code, params: state.params, size: SIZE });
  $('promptImg').src = image;
  $('promptText').textContent = user;
  const transcriptHtml = transcriptToHtml(phrases, fusion);

  try {
    const out = await streamGenerate({
      task: 'generate',
      user,
      images: [image],
      meta: { turn: turn.id, transcript: phrases.map((p) => p.text).join(' '), gestures: turn.elements.map((e) => `${e.id}:${e.category}`) },
      signal: abort.signal,
      onText: (t) => showStreaming(t),
    });
    const parsed = parseOutput(out.text);
    if (!parsed.code) throw new Error('the model returned no code');
    apply(parsed, { history: { turn: turn.id, image, transcriptHtml, prompt: user, ms: out.ms } });
    $('genStatus').textContent = `turn ${turn.id} · ${(out.ms / 1000).toFixed(1)}s (first token ${(out.firstMs / 1000).toFixed(1)}s)`;
  } catch (e) {
    if (!abort.signal.aborted) showError(`generation failed: ${e.message}`);
    $('code').value = state.code;
  } finally {
    state.gen = null;
    setGenerating(false);
    liveDirty = true;
  }
}

function showStreaming(text) {
  const p = parseOutput(text);
  if (p.note) $('note').textContent = p.note;
  if (p.hasCode) {
    const ta = $('code');
    ta.value = p.code;
    ta.scrollTop = ta.scrollHeight;
  }
  $('genBadge').textContent = p.hasCode ? `writing code… ${p.code.split('\n').length} lines` : 'thinking…';
}

function apply(parsed, { history } = {}) {
  // Keep the user's slider values for parameters that survive.
  const old = Object.fromEntries(state.params.map((p) => [p.name, p.value]));
  const params = parsed.params.map((p) => (p.name in old ? { ...p, value: clamp(old[p.name], p.min, p.max) } : p));
  state.code = parsed.code;
  state.params = params;
  $('note').textContent = parsed.note || '';
  $('code').value = state.code;
  hideError();
  runSketch(state.code);
  state.watchUntil = performance.now() + 4000;
  state.repaired = false;
  renderParams();
  if (history) {
    state.history.push({ ...history, note: parsed.note, code: state.code, params: structuredClone(state.params), modes: modesSnapshot(), time: new Date() });
    state.currentHistory = state.history.length - 1;
    renderHistory();
  }
  save();
}

sandbox.onError = (m) => {
  const msg = `${m.message}${m.line ? ` (line ${m.line})` : ''}`;
  showError(msg);
  if (state.code && performance.now() < state.watchUntil && !state.repaired && !state.gen) {
    state.repaired = true;
    repair(msg);
  }
};

async function repair(message) {
  const abort = new AbortController();
  state.gen = { abort, turn: null, fusion: null, elements: [] };
  setGenerating(true, 'fixing a runtime error…');
  const user = `# Canvas\n${SIZE.w} x ${SIZE.h} px\n\n# Sketch\n${state.code}\n\n# Sliders\n${JSON.stringify(state.params)}\n\n# Runtime error\n${message}`;
  try {
    const out = await streamGenerate({ task: 'repair', user, images: [], signal: abort.signal, onText: showStreaming });
    const parsed = parseOutput(out.text);
    if (!parsed.code) throw new Error('no code');
    apply(parsed);
    state.repaired = true;
    const h = state.history[state.currentHistory];
    if (h) Object.assign(h, { code: state.code, params: structuredClone(state.params) });
    $('genStatus').textContent = `auto-fixed: ${parsed.note}`;
  } catch (e) {
    if (!abort.signal.aborted) showError(`${message}\n(auto-fix failed: ${e.message})`);
  } finally {
    state.gen = null;
    setGenerating(false);
  }
}

function setGenerating(on, text = '') {
  $('stopBtn').disabled = !on;
  $('code').classList.toggle('streaming', on);
  $('code').readOnly = on;
  $('genBadge').hidden = !on;
  if (on) $('genBadge').textContent = text;
}

function showError(msg) {
  $('errorBox').hidden = false;
  $('errorBox').textContent = msg;
}
function hideError() {
  $('errorBox').hidden = true;
}

// ---------- controls ----------
$('autoBtn').onclick = () => {
  state.auto = !state.auto;
  $('autoBtn').classList.toggle('on', state.auto);
};
$('camBtn').onclick = toggleCamera;
$('micBtn').onclick = toggleMic;

async function toggleCamera() {
  if (!tracker?.landmarker) return;
  const btn = $('camBtn');
  btn.disabled = true;
  try {
    if (tracker.paused) {
      await tracker.resume();
      setChip('camStatus', 'ok', 'camera');
    } else {
      tracker.pause();
      setChip('camStatus', 'warn', 'camera paused');
    }
  } catch (e) {
    setChip("camStatus", "err", `camera: ${e?.message || e}`);
  }
  btn.classList.toggle('on', !tracker.paused);
  btn.textContent = tracker.paused ? 'Cam ▶' : 'Cam ⏸';
  btn.disabled = false;
}

async function toggleMic() {
  if (!speech.ctx) return;
  const btn = $('micBtn');
  btn.disabled = true;
  try {
    if (speech.paused) {
      await speech.resume();
      setChip('micStatus', 'ok', `mic · ${micModel}`);
    } else {
      await speech.pause();
      setChip('micStatus', 'warn', 'mic paused');
    }
  } catch (e) {
    setChip('micStatus', 'err', `mic: ${e.message}`);
  }
  btn.classList.toggle('on', !speech.paused);
  btn.textContent = speech.paused ? 'Mic ▶' : 'Mic ⏸';
  btn.disabled = false;
}
$('pause').oninput = (e) => {
  state.pauseMs = +e.target.value;
  $('pauseVal').textContent = `${(state.pauseMs / 1000).toFixed(1)}s`;
};
$('sens').oninput = (e) => (speech.sensitivityDb = +e.target.value);
// Canvas opacity. The camera sits underneath, so 100 = only the canvas, 0 = only the camera.
function setMix(v) {
  if (v != null) $('mix').value = v;
  $('sketch').style.opacity = $('mix').value / 100;
  try {
    localStorage.setItem('co-speech:canvasAlpha', $('mix').value);
  } catch {}
}
$('mix').oninput = () => setMix();
setMix(localStorage.getItem('co-speech:canvasAlpha') ?? undefined);
$('goBtn').onclick = () => (state.manual = true);
$('discardBtn').onclick = discard;
$('newModeBtn').onclick = newMode;
$('newBtn').onclick = clearSketch;
function clearSketch() {
  if (state.gen) return;
  if (state.view.kind !== 'sketch') setView('sketch');
  // Modes belong to the piece they were authored on, so a fresh canvas starts with none
  // (otherwise the next turn is told to keep their variables and rebuilds the old piece).
  // The old piece and its modes stay restorable from History.
  if (state.code.trim() || state.modes.length) {
    state.history.push({ turn: '—', image: '', transcriptHtml: '<span class="dim">before Clear</span>', prompt: '', ms: 0, note: '', code: state.code, params: structuredClone(state.params), modes: modesSnapshot(), time: new Date() });
  }
  state.modes = [];
  state.code = '';
  state.params = [];
  state.currentHistory = -1;
  $('code').value = '';
  $('note').textContent = '';
  hideError();
  runSketch('');
  renderParams();
  renderHistory();
  save();
}
$('stopBtn').onclick = () => state.gen?.abort.abort();
$('runBtn').onclick = runEditor;
$('code').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    runEditor();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.target.matches('textarea, input')) return;
  if (e.code === 'Space') {
    e.preventDefault();
    state.manual = true;
  } else if (e.key === 'Escape') state.view.kind === 'perform' ? setView('sketch') : discard();
  else if (e.key === 'c' || e.key === 'C') toggleCamera();
  else if (e.key === 'm' || e.key === 'M') toggleMic();
  else if (e.key === 'x' || e.key === 'X') clearSketch();
  else if (/^[1-9]$/.test(e.key)) {
    const mode = state.modes[+e.key - 1];
    if (mode) togglePerform(mode.id);
  } else if (e.key === '0') setView('sketch');
});
document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));

function discard() {
  const now = performance.now();
  segmenter.cut(now);
  for (const s of speech.segments) if (s.final || s.t1) s.used = true;
  for (const e of segmenter.elements) e.used = true;
  state.turnCut = now;
  state.manual = false;
  liveDirty = true;
}

function runEditor() {
  if (state.gen) return;
  state.code = $('code').value;
  hideError();
  runSketch(state.code);
  state.watchUntil = 0; // the user's own edit: report errors, don't auto-fix
  save();
}

// ---------- parameter values ----------
// What PARAMS holds right now: the piece's defaults, overlaid in a mode view with that mode's own combination.
function effectiveValues() {
  const values = Object.fromEntries(state.params.map((p) => [p.name, p.value]));
  const mode = state.view.kind === 'sketch' ? null : currentMode();
  for (const p of modeParams(mode)) values[p.name] = p.value;
  return values;
}

// A mode's parameters that still exist in the piece (an edit of the sketch may have removed some).
function modeParams(mode) {
  return (mode?.params || []).filter((p) => state.params.some((q) => q.name === p.name));
}

function runSketch(code) {
  const values = effectiveValues();
  sandbox.run(code || BLANK, Object.entries(values).map(([name, value]) => ({ name, value })));
}

// There is no global slider panel: each mode's parameter combination lives on its card in the Modes tab.
function renderParams() {
  renderModes();
}

// One mode's parameter combination: a slider per parameter and the gesture that plays it.
function renderModeParams(box, mode, live) {
  for (const p of modeParams(mode)) {
    addSlider(
      box,
      p,
      (v) => {
        p.value = v;
        if (live) sandbox.setParam(p.name, v);
        save();
      },
      live,
    );
    const maps = mode.mappings.filter((m) => targetsParam(m, p.name));
    const line = document.createElement('div');
    line.className = 'mapLine span3';
    line.textContent = maps.length ? maps.map((m) => `← ${m.source}${m.metaphor ? ` · ${m.metaphor}` : ''}`).join('   ') : '← (no gesture; fixed in this mode)';
    box.append(line);
  }
}

function addSlider(box, p, onChange, track = true) {
  const label = document.createElement('label');
  label.textContent = p.label || p.name;
  label.title = p.name;
  const input = document.createElement('input');
  Object.assign(input, { type: 'range', min: p.min, max: p.max, step: p.step || 'any', value: p.value });
  const out = document.createElement('output');
  out.textContent = fmt(p.value);
  input.oninput = () => {
    out.textContent = fmt(+input.value);
    onChange(+input.value);
  };
  if (track) paramEls.set(p.name, { input, out }); // follows the performance
  box.append(label, input, out);
}

function targetsParam(mapping, name) {
  return new RegExp(`(^|[^\\w])(PARAMS\\.)?${name}([^\\w]|$)`).test(mapping.target || '');
}

function renderHistory() {
  const list = $('history');
  list.replaceChildren();
  state.history.forEach((h, i) => {
    const li = document.createElement('li');
    li.className = i === state.currentHistory ? 'current' : '';
    li.innerHTML = `${h.image ? `<img src="${h.image}" alt="">` : '<div></div>'}<div><div class="meta">turn ${h.turn} · ${h.time.toLocaleTimeString()} · ${(h.ms / 1000).toFixed(1)}s</div><div class="transcript-mini">${h.transcriptHtml}</div><div class="note">${escapeHtml(h.note || '')}</div></div>`;
    li.onclick = () => {
      if (state.gen) return;
      state.currentHistory = i;
      state.code = h.code;
      state.params = structuredClone(h.params);
      if (h.modes) {
        if (state.view.kind !== 'sketch') setView('sketch');
        state.modes = structuredClone(h.modes).map((m) => ({ params: [], ...m }));
      }
      $('code').value = h.code;
      $('note').textContent = h.note || '';
      runSketch(h.code);
      renderParams();
      renderHistory();
      save();
    };
    list.append(li);
  });
}

// ---------- live rendering ----------
function liveSnapshot() {
  const now = performance.now();
  const segs = bufferSegments();
  const elements = bufferElements(segs, now);
  const open = segmenter.current(now);
  const all = open && open.t1 - open.t0 > 150 ? [...elements, open] : elements;
  const phrases = toPhrases(segs);
  return { phrases, elements: all, fusion: align(phrases, all) };
}

let lastLive = 0;
let lastVoice = 0;
function animate(now) {
  requestAnimationFrame(animate);
  if (liveDirty || now - lastLive > 120) {
    state.liveFusion = liveSnapshot();
    renderTranscript(state.liveFusion);
    lastLive = now;
    liveDirty = false;
  }
  drawOverlay(now);
  drawTimeline(now);
  const lv = $('micLevel');
  lv.style.width = `${Math.round(speech.level * 100)}%`;
  lv.classList.toggle('speaking', speech.speaking);
  if (now - lastVoice > 33) {
    lastVoice = now;
    sandbox.post({ type: 'voice', voice: voicePayload(speech) });
  }
}
requestAnimationFrame(animate);

const overlayCtx = $('overlay').getContext('2d');
function drawOverlay() {
  const ctx = overlayCtx;
  ctx.clearRect(0, 0, SIZE.w, SIZE.h);
  // The turn being generated stays visible until its code arrives.
  if (state.gen?.fusion) for (const e of state.gen.elements) drawElement(ctx, e, state.gen.fusion.colorOf.get(e.id), { alpha: 0.55, width: 5 });
  const live = state.view.kind === 'perform' ? null : state.liveFusion;
  if (live) for (const e of live.elements) drawElement(ctx, e, live.fusion.colorOf.get(e.id) || ['white', '#ffffff'], { alpha: e.live ? 0.95 : 0.85, width: 5 });
  const f = state.lastFrame;
  if (!f || performance.now() - f.t > 300) return;
  for (const h of Object.values(f.hands)) {
    ctx.strokeStyle = 'rgba(255,255,255,0.6)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (const [a, b] of CONNECTIONS) {
      ctx.moveTo(h.pts[a][0], h.pts[a][1]);
      ctx.lineTo(h.pts[b][0], h.pts[b][1]);
    }
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.8)';
    for (const p of h.pts) ctx.fillRect(p[0] - 1.5, p[1] - 1.5, 3, 3);
    ctx.beginPath();
    ctx.arc(h.main[0], h.main[1], h.pinch ? 9 : 6, 0, Math.PI * 2);
    ctx.fillStyle = h.pinch ? '#ffa500' : 'rgba(255,255,255,0.9)';
    ctx.fill();
    ctx.font = '12px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.fillText(`${h.side} · ${h.shape}`, h.pts[0][0] + 8, h.pts[0][1] + 16);
  }
}

const tl = $('timeline');
const tlCtx = tl.getContext('2d');
const WINDOW_MS = 12000;
function drawTimeline(now) {
  const dpr = devicePixelRatio || 1;
  const W = tl.clientWidth;
  const H = tl.clientHeight;
  if (tl.width !== Math.round(W * dpr)) {
    tl.width = Math.round(W * dpr);
    tl.height = Math.round(H * dpr);
  }
  const ctx = tlCtx;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const x = (t) => W - ((now - t) / WINDOW_MS) * W;
  ctx.font = '11px system-ui, sans-serif';
  ctx.fillStyle = '#8b93a5';
  ctx.fillText('speech', 6, 14);
  ctx.fillText('gesture', 6, 66);
  for (let s = 0; s <= WINDOW_MS / 1000; s += 2) {
    ctx.fillStyle = '#2a2f3a';
    ctx.fillRect(x(now - s * 1000), 0, 1, H);
  }
  // Turn boundary
  ctx.fillStyle = '#7aa2ff';
  ctx.fillRect(x(state.turnCut), 0, 2, H);
  const live = state.liveFusion;
  const colorOf = live?.fusion.colorOf || new Map();
  // Speech: every segment, words placed at their estimated times.
  for (const seg of speech.segments) {
    const t1 = seg.t1 ?? now;
    if (now - t1 > WINDOW_MS) continue;
    ctx.fillStyle = seg.used ? '#232834' : '#2f3646';
    ctx.fillRect(x(seg.t0), 20, Math.max(2, x(t1) - x(seg.t0)), 26);
    for (const w of seg.words) {
      const wx = x(w.t0);
      const ww = Math.max(2, x(w.t1) - wx - 1);
      if (wx + ww < 0) continue;
      if (w.color && !seg.used) {
        ctx.fillStyle = w.color[1];
        ctx.fillRect(wx, 42, ww, 4);
      }
      // Each word is clipped to its own time slot so fast speech stays readable.
      ctx.save();
      ctx.beginPath();
      ctx.rect(wx, 20, ww, 26);
      ctx.clip();
      ctx.fillStyle = seg.used ? '#6b7385' : seg.final ? '#e6e8ee' : '#aab2c4';
      ctx.fillText(w.text, wx + 1, 37);
      ctx.restore();
    }
  }
  // Gestures
  const els = [...segmenter.elements.filter((e) => now - e.t1 < WINDOW_MS), ...(live?.elements.filter((e) => e.live) || [])];
  for (const e of els) {
    const c = colorOf.get(e.id);
    ctx.fillStyle = e.used ? '#3a4150' : c ? c[1] : '#9aa3b5';
    const y = e.motion === 'dynamic' ? 54 : 74;
    ctx.fillRect(x(e.t0), y, Math.max(2, x(e.t1) - x(e.t0)), 16);
    ctx.fillStyle = '#000';
    if (x(e.t1) - x(e.t0) > 22) ctx.fillText(e.id, x(e.t0) + 3, y + 12);
  }
}

function renderTranscript(live) {
  const box = $('live');
  if (state.view.kind === 'perform') {
    const words = state.recentWords.map((w) => `<span class="w">${escapeHtml(w)}</span>`).join(' ');
    box.innerHTML = `<span class="tag perform">▶ ${escapeHtml(currentMode()?.name || '')}</span> ${words || `<span class="dim">손과 목소리가 작품을 직접 조종합니다. 인식된 단어가 여기 보입니다.</span>`}`;
    return;
  }
  if (!live.phrases.length && !live.elements.length) {
    box.innerHTML = `<span class="dim">${speech.speaking ? '…' : '말하면서 손으로 보여주세요. 잠깐 멈추면 코드가 생성됩니다 (Space = 지금 생성).'}</span>`;
    return;
  }
  box.innerHTML = transcriptToHtml(live.phrases, live.fusion);
}

function transcriptToHtml(phrases, fusion) {
  const parts = [];
  for (const en of fusion.entries) {
    if (en.kind === 'gesture') {
      parts.push(`<span class="tag" style="background:${en.color[1]}">${en.element.id}</span>`);
      continue;
    }
    const g = en.group;
    if (en.kind === 'aligned') parts.push(`<span class="tag" style="background:${g.color[1]}">${g.elements.map((e) => e.id).join(' ')}</span>`);
    for (const p of g.phrases)
      for (const w of p.words) {
        const style = w.emph ? ` style="background:${w.color[1]}"` : '';
        parts.push(`<span class="w${w.emph ? ' emph' : ''}${p.final ? '' : ' partial'}"${style}>${escapeHtml(w.text)}</span>`);
      }
  }
  return parts.join(' ');
}

// ---------- parameter modes ----------
function currentMode() {
  return state.modes.find((m) => m.id === state.view.id) || null;
}

// Switches between authoring the sketch, authoring a mode, and performing a mode.
function setView(kind, id = null) {
  const prev = state.view;
  const leaving = prev.kind === 'modeEdit' && prev.id !== id ? state.modes.find((m) => m.id === prev.id) : null;
  // A mode that was opened for authoring but never got a mapping is dropped.
  if (leaving && !leaving.code && !(state.gen && state.gen.modeId === leaving.id)) state.modes = state.modes.filter((m) => m !== leaving);
  state.view = { kind, id };
  const mode = currentMode();
  if (kind === 'perform' && mode?.code) {
    mode.autoFixed = false;
    mode.error = null;
    state.recentWords = [];
  }
  // Entering a mode applies its own parameter values (everything else at the piece's defaults); leaving restores them.
  sandbox.setMode(kind === 'perform' ? mode : null, effectiveValues());
  if (prev.kind === 'perform') save(); // the mode remembers where the performance left its parameters
  renderParams();
  discard(); // nothing said or gestured in the previous view leaks into the next one
  if (kind !== 'sketch') showTab('modes');
  renderModes();
  liveDirty = true;
}

function togglePerform(id) {
  if (state.view.kind === 'perform' && state.view.id === id) setView('sketch');
  else if (state.modes.find((m) => m.id === id)?.code) setView('perform', id);
}

function newMode() {
  const n = state.modes.length + 1;
  const mode = { id: `m${Date.now().toString(36)}`, name: `Mode ${n}`, params: [], mappings: [], code: '', note: '' };
  state.modes.push(mode);
  setView('modeEdit', mode.id);
}

function deleteMode(id) {
  if (state.view.id === id) setView('sketch');
  state.modes = state.modes.filter((m) => m.id !== id);
  renderModes();
  save();
}

async function generateMode(turn, modeId, error = null) {
  const mode = state.modes.find((m) => m.id === modeId);
  if (!mode) return;
  const phrases = turn ? toPhrases(turn.segments) : [];
  const fusion = turn ? align(phrases, turn.elements) : null;
  const elements = turn?.elements || [];
  const abort = new AbortController();
  state.gen = { abort, turn, fusion, elements, modeId };
  setGenerating(true, error ? `fixing mode “${mode.name}”…` : `authoring mode “${mode.name}”…`);
  let image = null;
  if (turn) {
    const snapshot = state.code ? await sandbox.snapshot() : null;
    image = await renderGestureImage({ snapshot, elements, fusion, size: SIZE });
    $('promptImg').src = image;
  }
  const user = buildModePrompt({
    turn,
    fusion,
    phrases,
    elements,
    code: state.code,
    params: state.params,
    size: SIZE,
    mode,
    otherModes: state.modes.filter((m) => m !== mode && m.code),
    error,
  });
  $('promptText').textContent = user;
  const transcriptHtml = turn ? transcriptToHtml(phrases, fusion) : '';
  try {
    const out = await streamGenerate({
      task: 'mode',
      user,
      images: image ? [image] : [],
      meta: { mode: mode.name, turn: turn?.id ?? null, transcript: phrases.map((p) => p.text).join(' '), error },
      signal: abort.signal,
      onText: (t) => {
        const p = parseModeOutput(t);
        $('modeStream').hidden = false;
        $('modeStream').textContent = (p.note ? `${p.note}\n\n` : '') + (p.code || '');
        $('genBadge').textContent = p.sketch ? 'updating the piece for this mode…' : p.hasCode ? `writing mapping… ${p.code.split('\n').length} lines` : 'thinking…';
      },
    });
    const p = parseModeOutput(out.text);
    if (!p.code) throw new Error('the model returned no mapping script');
    new Function(`${p.code}\n;return typeof step;`); // syntax check before it reaches the piece
    mode.prev = structuredClone({ name: mode.name, params: mode.params || [], mappings: mode.mappings, code: mode.code, note: mode.note });
    Object.assign(mode, { name: p.name || mode.name, mappings: p.mappings, code: p.code, note: p.note, error: null });
    const pieceParams = p.sketch && p.params.length ? p.params : state.params;
    mode.params = cleanModeParams(p.modeParams, pieceParams);
    if (p.sketch) apply({ note: p.note, params: p.params.length ? p.params : state.params, code: p.sketch }, { history: { turn: turn?.id ?? '-', image: image || '', transcriptHtml, prompt: user, ms: out.ms } });
    if (state.view.id === mode.id) {
      sandbox.setMode(state.view.kind === 'perform' ? mode : null, effectiveValues());
      renderParams();
    }
    $('genStatus').textContent = `mode “${mode.name}” · ${(out.ms / 1000).toFixed(1)}s${p.sketch ? ' · piece updated' : ''}`;
    save();
  } catch (e) {
    if (!abort.signal.aborted) {
      mode.error = `authoring failed: ${e.message}`;
      showError(mode.error);
    }
  } finally {
    state.gen = null;
    $('modeStream').hidden = true;
    setGenerating(false);
    renderModes();
    liveDirty = true;
  }
}

// The mode's combination, kept to parameters the piece has and to the piece's slider ranges.
function cleanModeParams(list, pieceParams) {
  const out = [];
  for (const p of list) {
    const base = pieceParams.find((q) => q.name === p.name);
    if (!base || out.some((q) => q.name === p.name)) continue;
    let min = Number.isFinite(+p.min) ? Math.max(+p.min, base.min) : base.min;
    let max = Number.isFinite(+p.max) ? Math.min(+p.max, base.max) : base.max;
    if (min >= max) [min, max] = [base.min, base.max];
    const value = clamp(Number.isFinite(+p.value) ? +p.value : base.value, min, max);
    out.push({ name: p.name, label: p.label || base.label || p.name, min, max, step: base.step || (max - min) / 100, value });
  }
  return out;
}

sandbox.onModeError = (m) => {
  const mode = state.modes.find((x) => x.id === m.id);
  if (!mode) return;
  mode.error = m.message;
  renderModes();
  // One automatic fix while performing; the mode is off until it returns.
  if (state.view.kind === 'perform' && state.view.id === mode.id && !mode.autoFixed && !state.gen) {
    mode.autoFixed = true;
    generateMode(null, mode.id, m.message);
  }
};

// Mapped values flow back so the sliders move with the performance.
sandbox.onParams = (values) => {
  const mode = state.view.kind === 'perform' ? currentMode() : null;
  for (const p of modeParams(mode)) {
    const v = values[p.name];
    if (typeof v !== 'number' || v === p.value) continue;
    p.value = v;
    const el = paramEls.get(p.name);
    if (el && document.activeElement !== el.input) {
      el.input.value = v;
      el.out.textContent = fmt(v);
    }
  }
};

function showTab(name) {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => (p.hidden = p.dataset.panel !== name));
}

function renderModes() {
  const { kind, id } = state.view;
  // Mode bar under the stage
  const bar = $('modeBar');
  bar.replaceChildren();
  const sketchBtn = button(`✎ Sketch`, () => setView('sketch'), kind === 'sketch' ? 'on' : '');
  sketchBtn.title = '0: author the piece with speech + gestures';
  bar.append(sketchBtn);
  state.modes.forEach((m, i) => {
    const performing = kind === 'perform' && id === m.id;
    const editing = kind === 'modeEdit' && id === m.id;
    const b = button(`${performing ? '■' : '▶'} ${i + 1} · ${m.name}`, () => togglePerform(m.id), performing ? 'perform' : editing ? 'editing' : '');
    b.disabled = !m.code;
    b.title = m.code ? `${i + 1}: perform this mode` : 'not authored yet';
    const e = button('✎', () => setView('modeEdit', m.id), editing ? 'on' : '');
    e.title = 'author this mode with speech + gestures';
    const wrap = document.createElement('span');
    wrap.className = 'modeChip';
    wrap.append(b, e);
    bar.append(wrap);
  });
  bar.append(button('+ Mode', newMode));

  // Banner on the stage
  const banner = $('modeBanner');
  const mode = currentMode();
  banner.hidden = kind === 'sketch';
  banner.className = kind;
  if (kind === 'modeEdit') banner.textContent = `✎ 모드 저작: “${mode?.name}” — 어떤 동작·목소리가 무엇을 바꿀지 말하면서 보여주세요`;
  if (kind === 'perform') banner.textContent = `▶ 퍼포밍: “${mode?.name}” — 손과 목소리가 작품을 조종합니다 · Esc 종료`;
  $('goBtn').disabled = kind === 'perform';

  // Modes panel
  const list = $('modeList');
  list.replaceChildren();
  paramEls.clear();
  if (!state.modes.length) {
    list.innerHTML = '<li class="dim">아직 모드가 없습니다. “+ Mode”를 누르고, 말과 제스처로 어떤 동작이 작품의 무엇을 바꿀지 설명하세요.<br>예: “이렇게 핀치를 벌리면 원이 커지고, 목소리가 높으면 색이 밝아지게”</li>';
  }
  state.modes.forEach((m, i) => {
    const li = document.createElement('li');
    li.className = id === m.id ? `current ${kind}` : '';
    const head = document.createElement('div');
    head.className = 'row';
    const title = document.createElement('strong');
    title.textContent = `${i + 1} · ${m.name}`;
    const play = button(kind === 'perform' && id === m.id ? '■ Stop' : '▶ Perform', () => togglePerform(m.id));
    play.disabled = !m.code;
    const edit = button('✎ Author', () => setView('modeEdit', m.id), kind === 'modeEdit' && id === m.id ? 'on' : '');
    const undo = button('↶', () => {
      if (!m.prev) return;
      Object.assign(m, m.prev, { prev: null });
      if (id === m.id) sandbox.setMode(kind === 'perform' ? m : null, effectiveValues());
      renderModes();
      renderParams();
      save();
    });
    undo.title = 'undo the last authoring of this mode';
    undo.disabled = !m.prev;
    const del = button('🗑', () => confirm(`Delete mode “${m.name}”?`) && deleteMode(m.id));
    head.append(title, play, edit, undo, del);
    li.append(head);
    if (modeParams(m).length) {
      const box = document.createElement('div');
      box.className = 'modeParams';
      // Only the mode on screen (authoring or performing) touches the running piece.
      renderModeParams(box, m, id === m.id && kind !== 'sketch');
      li.append(box);
    }
    if (m.mappings.length) {
      const ul = document.createElement('ul');
      ul.className = 'mappings';
      for (const x of m.mappings) {
        const row = document.createElement('li');
        row.innerHTML = `<b>${escapeHtml(x.source)}</b> → <b>${escapeHtml(x.target)}</b>${x.metaphor ? ` <span class="metaphor">${escapeHtml(x.metaphor)}</span>` : ''}${x.how ? ` <span class="dim">${escapeHtml(x.how)}</span>` : ''}`;
        ul.append(row);
      }
      li.append(ul);
    } else if (!m.code) {
      const p = document.createElement('div');
      p.className = 'dim';
      p.textContent = '아직 매핑이 없습니다 — 말과 제스처로 설명하세요.';
      li.append(p);
    }
    if (m.error) {
      const err = document.createElement('div');
      err.className = 'error';
      err.textContent = m.error;
      li.append(err);
    }
    if (m.code) {
      const det = document.createElement('details');
      det.innerHTML = '<summary>mapping script</summary>';
      const ta = document.createElement('textarea');
      ta.className = 'modeCode';
      ta.spellcheck = false;
      ta.value = m.code;
      const applyBtn = button('Apply', () => {
        try {
          new Function(`${ta.value}\n;return typeof step;`);
        } catch (e) {
          m.error = `syntax: ${e.message}`;
          return renderModes();
        }
        m.prev = structuredClone({ name: m.name, params: m.params || [], mappings: m.mappings, code: m.code, note: m.note });
        m.code = ta.value;
        m.error = null;
        if (id === m.id) sandbox.setMode(kind === 'perform' ? m : null, effectiveValues());
        renderModes();
        save();
      });
      det.append(ta, applyBtn);
      li.append(det);
    }
    list.append(li);
  });
}

function button(text, onclick, cls = '') {
  const b = document.createElement('button');
  b.textContent = text;
  b.onclick = onclick;
  if (cls) b.className = cls;
  return b;
}

function modesSnapshot() {
  return state.modes.map(({ id, name, params, mappings, code, note }) => structuredClone({ id, name, params, mappings, code, note }));
}

// ---------- persistence ----------
function save() {
  try {
    localStorage.setItem('co-speech:current', JSON.stringify({ code: state.code, params: state.params }));
    localStorage.setItem('co-speech:modes', JSON.stringify(state.modes.map(({ id, name, params, mappings, code, note }) => ({ id, name, params, mappings, code, note }))));
  } catch {
    /* storage full or disabled */
  }
}
function restore() {
  try {
    const v = JSON.parse(localStorage.getItem('co-speech:current') || 'null');
    if (v?.code) {
      state.code = v.code;
      state.params = v.params || [];
    }
    state.modes = (JSON.parse(localStorage.getItem('co-speech:modes') || '[]') || []).filter((m) => m?.code).map((m) => ({ params: [], ...m }));
  } catch {
    /* ignore */
  }
}

function clamp(v, a, b) {
  return Math.min(b, Math.max(a, v));
}
function fmt(v) {
  return Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2);
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

// Scale the 800x600 sketch iframe to the stage.
new ResizeObserver(() => {
  const k = $('stage').clientWidth / SIZE.w;
  $('sketch').style.transform = `scale(${k})`;
}).observe($('stage'));

// Handy from the devtools console.
window.coSpeech = { state, speech, segmenter, sandbox, onFrame, setView, newMode, togglePerform, runEditor, get tracker() { return tracker; } };
