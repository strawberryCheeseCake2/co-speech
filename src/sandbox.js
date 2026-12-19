// Runs generated sketches in a sandboxed iframe (scripts only, no access to the app).
// Globals given to every sketch: PARAMS (slider values), HANDS (live hand tracking), VOICE (mic level / pitch).
// It also hosts the active parameter mode: a mapping script whose step(input, state) runs before every draw() and
// changes PARAMS and the sketch's own top-level variables (its runtime state).
import p5Url from 'p5/lib/p5.min.js?url';
import p5SoundUrl from 'p5/lib/addons/p5.sound.min.js?url';

const P5_SRC = new URL(p5Url, location.href).href;
const P5_SOUND_SRC = new URL(p5SoundUrl, location.href).href;

const RUNTIME = `
window.PARAMS = __PARAMS__;
window.HANDS = [];
window.VOICE = { level: 0, speaking: false, pitch: 0, pitchNorm: 0, text: '' };
window.__events = [];
window.__mode = null;
const __post = (m) => parent.postMessage(Object.assign({ __cospeech: true }, m), '*');
window.addEventListener('error', (e) => __post({ type: 'error', message: e.message || String(e.error), line: e.lineno }));
window.addEventListener('unhandledrejection', (e) => __post({ type: 'error', message: String(e.reason) }));
window.addEventListener('message', (e) => {
  const m = e.data || {};
  if (m.type === 'hands') {
    window.HANDS = m.hands;
    if (m.events && m.events.length) __events.push(...m.events);
  } else if (m.type === 'voice') window.VOICE = m.voice;
  else if (m.type === 'events') __events.push(...m.events);
  else if (m.type === 'param') window.PARAMS[m.name] = m.value;
  else if (m.type === 'mode') {
    if (m.values) Object.assign(window.PARAMS, m.values);
    __setMode(m.code, m.id);
  }
  else if (m.type === 'snapshot') {
    const c = document.querySelector('canvas');
    let url = null;
    try { url = c ? c.toDataURL('image/jpeg', 0.8) : null; } catch (err) {}
    __post({ type: 'snapshot', id: m.id, url });
  }
});

function __setMode(src, id) {
  const old = window.__mode;
  if (old && old.exit && old.entered) { try { old.exit(old.state); } catch (e) {} }
  window.__mode = null;
  __events.length = 0;
  if (!src) return;
  try {
    // Created in global scope, so the mode can read and change the sketch's top-level variables.
    const make = new Function(src + '\\n;return { step: typeof step === "function" ? step : null, enter: typeof enter === "function" ? enter : null, exit: typeof exit === "function" ? exit : null };');
    const m = make();
    if (!m.step) throw new Error('the mode defines no step(input, state) function');
    Object.assign(m, { id, state: {}, entered: false, t0: 0, last: 0 });
    window.__mode = m;
  } catch (e) {
    __post({ type: 'modeError', id, message: e.message });
  }
}

function __hand(side) { return window.HANDS.find((h) => h.side === side) || null; }

function __input(now) {
  const m = window.__mode;
  const left = __hand('left'), right = __hand('right');
  let both = null;
  if (left && right) {
    const span = Math.hypot(right.x - left.x, right.y - left.y);
    both = { span, spanNorm: span / __W, mid: { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 }, angle: Math.atan2(right.y - left.y, right.x - left.x) * 180 / Math.PI };
  }
  return {
    t: (now - m.t0) / 1000,
    dt: m.last ? Math.min(0.1, (now - m.last) / 1000) : 0,
    hands: window.HANDS,
    left, right,
    hand: right || left,
    both,
    voice: window.VOICE,
    events: __events.slice(),
  };
}

let __W = __WIDTH__, __lastParamsPost = 0;
function __modeStep() {
  const m = window.__mode;
  if (!m) { __events.length = 0; return; }
  const now = performance.now();
  if (!m.t0) m.t0 = now;
  const input = __input(now);
  m.last = now;
  __events.length = 0;
  try {
    if (!m.entered) { m.entered = true; if (m.enter) m.enter(m.state, input); }
    m.step(input, m.state);
  } catch (e) {
    window.__mode = null;
    __post({ type: 'modeError', id: m.id, message: e.message });
    return;
  }
  // Let the app's sliders follow the mapped values.
  if (now - __lastParamsPost > 120) {
    __lastParamsPost = now;
    __post({ type: 'params', values: Object.assign({}, window.PARAMS) });
  }
}
`;

export class Sandbox {
  constructor(container, size) {
    this.container = container;
    this.size = size;
    this.iframe = null;
    this.pending = new Map();
    this.ready = false;
    this.queue = [];
    this.mode = null; // { id, code } kept across sketch reloads
    this.onError = null;
    this.onModeError = null;
    this.onParams = null;
    window.addEventListener('message', (e) => {
      const m = e.data;
      if (!m?.__cospeech || e.source !== this.iframe?.contentWindow) return;
      if (m.type === 'error') this.onError?.({ ...m, line: m.line ? m.line - this.codeLineOffset : null });
      else if (m.type === 'modeError') this.onModeError?.(m);
      else if (m.type === 'params') this.onParams?.(m.values);
      else if (m.type === 'snapshot') {
        this.pending.get(m.id)?.(m.url);
        this.pending.delete(m.id);
      }
    });
  }

  run(code, params = []) {
    const values = Object.fromEntries(params.map((p) => [p.name, p.value]));
    const runtime = RUNTIME.replace('__PARAMS__', JSON.stringify(values)).replace('__WIDTH__', String(this.size.w));
    const mode = this.mode ? `<script>__setMode(${JSON.stringify(this.mode.code)}, ${JSON.stringify(this.mode.id)});</script>` : '';
    const html = `<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;padding:0;background:#111;overflow:hidden}canvas{display:block}</style>
<script>${runtime}</script>
<script src="${P5_SRC}" crossorigin="anonymous"></script>
<script src="${P5_SOUND_SRC}" crossorigin="anonymous"></script>
<script>p5.prototype.registerMethod('pre', __modeStep);</script>
</head><body><script>
p5.disableFriendlyErrors = true;
${code.replace(/<\/script/gi, '<\\/script')}
</script>${mode}</body></html>`;
    // Line numbers in errors are counted from the top of this document; make them relative to the sketch code.
    this.codeLineOffset = html.slice(0, html.indexOf('p5.disableFriendlyErrors')).split('\n').length;
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('allow', 'autoplay');
    iframe.width = this.size.w;
    iframe.height = this.size.h;
    iframe.srcdoc = html;
    this.ready = false;
    this.queue = [];
    iframe.onload = () => {
      if (this.iframe !== iframe) return;
      this.ready = true;
      for (const m of this.queue.splice(0)) this.post(m);
    };
    this.container.replaceChildren(iframe);
    this.iframe = iframe;
  }

  // Turns a parameter mode on (code) or off (null) without reloading the sketch. `values` are written to PARAMS first:
  // the piece's defaults overlaid with the mode's own parameter values.
  setMode(mode, values = null) {
    this.mode = mode?.code ? { id: mode.id, code: mode.code } : null;
    this.post({ type: 'mode', code: mode?.code || null, id: mode?.id || null, values });
  }

  post(msg) {
    if (!this.iframe) return;
    if (!this.ready) {
      // Live streams (hands, voice) are simply dropped until the sketch is up; state changes wait for it.
      if (msg.type === 'mode' || msg.type === 'param' || msg.type === 'snapshot') this.queue.push(msg);
      return;
    }
    this.iframe.contentWindow?.postMessage(msg, '*');
  }

  setParam(name, value) {
    this.post({ type: 'param', name, value });
  }

  snapshot(timeout = 400) {
    if (!this.iframe) return Promise.resolve(null);
    const id = Math.random().toString(36).slice(2);
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.post({ type: 'snapshot', id });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          resolve(null);
        }
      }, timeout);
    });
  }
}
