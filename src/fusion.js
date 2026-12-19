// Speech-gesture fusion.
//
// SketchAloud's time alignment, with gestures in the role of sketch strokes:
//   1. speech segments -> phrases (pause, ≤18 words, or sentence-ending punctuation)
//   2. consecutive phrases whose top-overlapping gesture is the same are merged; each gesture joins the phrase group
//      it overlaps most; every group that holds gestures gets a color (HTML color name + hex)
//   3. words spoken during a group's gestures are emphasised with **...**; speech that overlaps no gesture is kept and
//      placed before / between / after the gestures
//   4. gestures are re-drawn in their group colors over the (dimmed) current canvas
// JustShape's gesture parameters are listed per gesture after the timeline.

export const COLORS = [
  ['Orange', '#FFA500'],
  ['DodgerBlue', '#1E90FF'],
  ['LimeGreen', '#32CD32'],
  ['Magenta', '#FF00FF'],
  ['Red', '#FF0000'],
  ['Gold', '#FFD700'],
  ['Cyan', '#00FFFF'],
  ['BlueViolet', '#8A2BE2'],
  ['DeepPink', '#FF1493'],
  ['Chocolate', '#D2691E'],
  ['Teal', '#008080'],
  ['Navy', '#000080'],
];

const MAX_WORDS = 18;
const PHRASE_GAP_MS = 650;
const NEAR_MS = 250; // a gesture that misses its phrase by less than this still counts as overlapping it

const overlap = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

export function toPhrases(segments) {
  const phrases = [];
  for (const seg of segments) {
    let cur = null;
    const flush = () => {
      if (cur?.words.length) phrases.push(cur);
      cur = null;
    };
    seg.words.forEach((w, i) => {
      const prev = seg.words[i - 1];
      if (cur && (cur.words.length >= MAX_WORDS || (prev && w.t0 - prev.t1 > PHRASE_GAP_MS))) flush();
      if (!cur) cur = { segId: seg.id, words: [], final: seg.final };
      cur.words.push(w);
      if (/[.!?。！？]$/.test(w.text)) flush();
    });
    flush();
  }
  for (const p of phrases) {
    p.t0 = p.words[0].t0;
    p.t1 = p.words.at(-1).t1;
    p.text = p.words.map((w) => w.text).join(' ');
  }
  return phrases;
}

// Returns { groups, entries, colorOf: Map(elementId -> color) } for the given phrases and gesture elements.
export function align(phrases, elements) {
  const score = (p, e) => {
    const direct = overlap(p.t0, p.t1, e.t0, e.t1);
    if (direct > 0) return direct + NEAR_MS;
    const near = overlap(p.t0, p.t1, e.t0 - NEAR_MS, e.t1 + NEAR_MS);
    return near > 0 ? near : 0;
  };
  // Top gesture of each phrase; consecutive phrases sharing it become one prompt entry.
  const tops = phrases.map((p) => {
    let best = null, bs = 0;
    for (const e of elements) {
      const s = score(p, e);
      if (s > bs) (bs = s), (best = e.id);
    }
    return best;
  });
  const groups = [];
  phrases.forEach((p, i) => {
    const last = groups.at(-1);
    if (last && tops[i] && last.top === tops[i]) {
      last.phrases.push(p);
      last.t1 = p.t1;
    } else groups.push({ top: tops[i], phrases: [p], t0: p.t0, t1: p.t1, elements: [] });
  });
  // Every gesture joins the group it overlaps most.
  const loose = [];
  for (const e of elements) {
    let best = null, bs = 0;
    for (const g of groups) {
      const s = g.phrases.reduce((a, p) => a + score(p, e), 0);
      if (s > bs) (bs = s), (best = g);
    }
    if (best) best.elements.push(e);
    else loose.push(e);
  }
  // Colors in order of first gesture.
  const colored = [
    ...groups.filter((g) => g.elements.length).map((g) => ({ kind: 'group', g, t: Math.min(...g.elements.map((e) => e.t0)) })),
    ...loose.map((e) => ({ kind: 'loose', e, t: e.t0 })),
  ].sort((a, b) => a.t - b.t);
  const colorOf = new Map();
  colored.forEach((c, i) => {
    const color = COLORS[i % COLORS.length];
    if (c.kind === 'group') {
      c.g.color = color;
      for (const e of c.g.elements) colorOf.set(e.id, color);
    } else {
      c.color = color;
      colorOf.set(c.e.id, color);
    }
  });
  // Emphasis: words said while one of their group's gestures was being made.
  for (const g of groups) {
    for (const p of g.phrases) {
      for (const w of p.words) {
        w.emph = g.elements.some((e) => overlap(w.t0, w.t1, e.t0 - 150, e.t1 + 150) > 0);
        w.color = w.emph ? g.color : null;
      }
    }
  }
  const entries = [
    ...groups.map((g) => ({ kind: g.elements.length ? 'aligned' : 'speech', t0: g.t0, t1: g.t1, group: g })),
    ...loose.map((e) => ({ kind: 'gesture', t0: e.t0, t1: e.t1, element: e, color: colorOf.get(e.id) })),
  ].sort((a, b) => a.t0 - b.t0);
  return { groups, entries, colorOf };
}

const quote = (g) =>
  g.phrases
    .map((p) => p.words.map((w) => (w.emph ? `**${w.text}**` : w.text)).join(' '))
    .join(' ')
    .replace(/\*\* \*\*/g, ' ');

const sec = (t, base) => ((t - base) / 1000).toFixed(1);

function placeOf(entry, entries) {
  const gestureTimes = entries.filter((e) => e.kind !== 'speech');
  if (!gestureTimes.length) return 'no gestures in this turn';
  if (entry.t1 <= gestureTimes[0].t0) return 'before the first gesture';
  if (entry.t0 >= gestureTimes.at(-1).t1) return 'after the last gesture';
  return 'between gestures';
}

export function describeGesture(e, color, base) {
  const lines = [];
  const handWord = e.hands.length === 2 ? 'both hands' : `${e.hands[0]} hand`;
  const shapes = e.hands.map((s) => `${s}: ${e.per[s].shape}${e.pinchTrace && e.per[s].pinch ? ' (pinch trace — drawn in the air)' : ''}`).join(', ');
  lines.push(`### ${e.id} — ${color ? `[${color[0]} ${color[1]}]` : '(no color)'} — ${e.category} — ${handWord} — ${sec(e.t0, base)}–${sec(e.t1, base)}s`);
  lines.push(`- handshape: ${shapes}`);
  for (const s of e.hands) {
    const h = e.per[s];
    const tag = e.hands.length === 2 ? `${s} hand ` : '';
    if (e.motion === 'static') {
      lines.push(`- ${tag}get_position: (${h.position}); index tip (${h.indexTip}); thumb tip (${h.thumbTip})`);
      if (h.shape === 'point' || h.shape === 'L') lines.push(`- ${tag}get_direction (index finger): [${h.direction}] = ${h.directionDeg}° (0° = right, 90° = down)`);
      lines.push(`- ${tag}get_length: thumb–index span ${h.thumbIndexSpan}px; hand size ${h.handSize}px`);
      if (Math.abs(h.twistDeg) > 20) lines.push(`- ${tag}get_angle: hand rotated ${h.twistDeg}° while holding`);
    } else {
      lines.push(`- ${tag}path: ${h.shapeGuess}; from (${h.start}) to (${h.end}); moved ${h.netMovement.heading}; length ${h.pathLength}px; bbox x${h.bbox.x} y${h.bbox.y} w${h.bbox.w} h${h.bbox.h}`);
      if (h.closed || /circle|ellipse|loop|spiral/.test(h.shapeGuess)) lines.push(`- ${tag}center (${h.center}), mean radius ${h.meanRadius}px, turning ${h.turningDeg}° (${h.rotationSense})`);
      else if (Math.abs(h.turningDeg) > 90) lines.push(`- ${tag}turning ${h.turningDeg}° (${h.rotationSense})`);
      if (h.corners >= 2) lines.push(`- ${tag}sharp corners: ${h.corners}`);
      if (h.oscillations) lines.push(`- ${tag}back-and-forth: ${h.oscillations.reversals} reversals ≈ ${h.oscillations.frequencyHz} Hz`);
      lines.push(`- ${tag}speed: mean ${h.meanSpeed}px/s, peak ${h.peakSpeed}px/s over ${h.durationS}s`);
      if (Math.abs(h.twistDeg) > 30) lines.push(`- ${tag}get_angle: hand rotated ${h.twistDeg}° during the movement`);
      lines.push(`- ${tag}get_trajectory (24 pts): ${JSON.stringify(h.trajectory)}`);
    }
  }
  if (e.bimanual) {
    const b = e.bimanual;
    lines.push(`- two-hand get_length: span ${b.span.start}px → ${b.span.end}px (mean ${b.span.mean}, ×${b.span.change}); index tips ${b.indexTipSpan}px apart`);
    lines.push(`- two-hand get_position: midpoint (${b.midpoint}); left (${b.meanPoints.left}), right (${b.meanPoints.right})`);
    lines.push(`- two-hand get_angle: line between hands at ${b.lineAngleDeg}°${Math.abs(b.lineRotationDeg) > 15 ? `, rotated ${b.lineRotationDeg}°` : ''}; index fingers ${b.angleBetweenIndexFingersDeg}° apart`);
  }
  return lines.join('\n');
}

// The part of a prompt that describes one turn: time-aligned speech & gestures, gesture parameters, transcript.
export function buildTurnContext({ turn, fusion, phrases, elements }) {
  const base = turn.t0;
  const out = [];
  const tl = [];
  for (const en of fusion.entries) {
    const when = `${sec(en.t0, base)}–${sec(en.t1, base)}s`;
    if (en.kind === 'aligned') {
      const g = en.group;
      tl.push(`- [${g.color[0]} ${g.color[1]}] ← ${g.elements.map((e) => e.id).join(', ')} (${when}): "${quote(g)}"`);
    } else if (en.kind === 'speech') {
      tl.push(`- (speech ${placeOf(en, fusion.entries)}, ${when}): "${quote(en.group)}"`);
    } else {
      tl.push(`- [${en.color[0]} ${en.color[1]}] ← ${en.element.id} (${when}): gesture with no overlapping speech`);
    }
  }
  out.push(
    `# Time-aligned speech & gestures\nThe attached image shows the current canvas (dimmed) with this turn's gestures re-drawn in their group colors.\n${tl.join('\n') || '(nothing)'}`,
  );
  if (elements.length) {
    out.push(`# Gesture parameters\n${elements.map((e) => describeGesture(e, fusion.colorOf.get(e.id), base)).join('\n\n')}`);
  }
  const transcript = phrases.map((p) => p.text).join(' ').trim();
  out.push(`# Full transcript of this turn\n${transcript ? `"${transcript}"` : '(no speech — gestures only)'}`);
  return out.join('\n\n');
}

const canvasSection = (size) => `# Canvas\n${size.w} x ${size.h} px. Origin top-left, y downward. All gesture coordinates below are in these canvas pixels.`;
const paramsLine = (params) =>
  params?.length ? params.map((p) => `- PARAMS.${p.name} = ${p.value} (${p.label || p.name}; ${p.min}..${p.max}, step ${p.step})`).join('\n') : '(none)';

const mappingLines = (m) =>
  m.mappings.map((x) => `- ${x.source} → ${x.target}${x.how ? ` (${x.how})` : ''}${x.metaphor ? ` [metaphor: ${x.metaphor}]` : ''}`).join('\n') || '- (no mappings yet)';
const modeParamLines = (m) =>
  m.params?.length ? m.params.map((p) => `- ${p.name} = ${p.value} (${p.label || p.name}; this mode plays ${p.min}..${p.max})`).join('\n') : '- (none)';

export function describeModes(modes) {
  if (!modes?.length) return '';
  return modes
    .map((m) => `## Mode "${m.name}"\nParameter combination:\n${modeParamLines(m)}\nMappings:\n${mappingLines(m)}\n\`\`\`js\n${m.code}\n\`\`\``)
    .join('\n\n');
}

// Prompt for authoring the sketch itself. Parameter modes are deliberately left out: outside mode authoring they must not
// influence what gets generated.
export function buildPrompt({ turn, fusion, phrases, elements, code, params, size }) {
  const out = [canvasSection(size)];
  out.push(`# Current sketch\n${code?.trim() ? code.trim() : '(empty — this is the first turn; create a new sketch)'}`);
  if (params?.length) out.push(`Current slider values: ${params.map((p) => `${p.name}=${p.value}`).join(', ')}`);
  out.push(buildTurnContext({ turn, fusion, phrases, elements }));
  return out.join('\n\n');
}

// Prompt for authoring (or revising) one parameter mode.
export function buildModePrompt({ turn, fusion, phrases, elements, code, params, size, mode, otherModes, error }) {
  const out = [canvasSection(size)];
  out.push(`# The piece (current sketch)\n${code?.trim() ? code.trim() : '(empty — no sketch yet)'}`);
  out.push(`# The piece's parameters (PARAMS: default values and full slider ranges — the space a mode picks its combination from)\n${paramsLine(params)}`);
  if (otherModes?.length) out.push(`# Other modes of this piece (for reference; do not change them)\n${describeModes(otherModes)}`);
  if (mode?.code) {
    out.push(
      `# This mode now — revise it\nName: ${mode.name}\nParameter combination (current values):\n${modeParamLines(mode)}\nMappings:\n${mappingLines(mode)}\n\`\`\`js\n${mode.code}\n\`\`\``,
    );
  } else out.push('# This mode\n(new — author it from this turn)');
  if (error) out.push(`# Runtime error in this mode\n${error}\nFix it while keeping the mappings.`);
  if (turn) out.push(buildTurnContext({ turn, fusion, phrases, elements }));
  return out.join('\n\n');
}

// ---------- drawing ----------

// Draws one gesture element onto a 2D context in canvas coordinates.
export function drawElement(ctx, e, color, { label = true, alpha = 1, width = 6 } = {}) {
  const hex = color?.[1] || '#ffffff';
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const stroke = (pts, w) => {
    if (pts.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (const p of pts.slice(1)) ctx.lineTo(p[0], p[1]);
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.lineWidth = w + 3;
    ctx.stroke();
    ctx.strokeStyle = hex;
    ctx.lineWidth = w;
    ctx.stroke();
  };
  const dot = (p, r, fill = true) => {
    ctx.beginPath();
    ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.stroke();
    if (fill) {
      ctx.fillStyle = hex;
      ctx.fill();
    } else {
      ctx.strokeStyle = hex;
      ctx.lineWidth = 3.5;
      ctx.stroke();
    }
  };
  const arrowHead = (from, to, size = 16) => {
    const a = Math.atan2(to[1] - from[1], to[0] - from[0]);
    ctx.beginPath();
    ctx.moveTo(to[0], to[1]);
    ctx.lineTo(to[0] - size * Math.cos(a - 0.45), to[1] - size * Math.sin(a - 0.45));
    ctx.lineTo(to[0] - size * Math.cos(a + 0.45), to[1] - size * Math.sin(a + 0.45));
    ctx.closePath();
    ctx.fillStyle = hex;
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  };
  let anchor = null;
  for (const s of e.hands) {
    const h = e.per[s];
    if (e.motion === 'dynamic') {
      const p = h.drawPath;
      stroke(p, width);
      if (p.length) dot(p[0], width * 0.9);
      if (p.length > 2) arrowHead(p[Math.max(0, p.length - 4)], p.at(-1));
      anchor ??= p[0];
    } else if (h.shape === 'point') {
      const tip = h.indexTip;
      const from = [tip[0] - h.direction[0] * 70, tip[1] - h.direction[1] * 70];
      stroke([from, tip], width - 1);
      arrowHead(from, tip, 18);
      dot(tip, 5);
      anchor ??= from;
    } else {
      dot(h.position, 16, false);
      if (['L', 'pinch', 'other'].includes(h.shape) && h.thumbIndexSpan > 25) stroke([h.thumbTip, h.indexTip], 3);
      anchor ??= [h.position[0] + 18, h.position[1] - 18];
    }
  }
  if (e.bimanual && e.motion === 'static') {
    const { left, right } = e.bimanual.meanPoints;
    stroke([left, right], 3);
    for (const p of [left, right]) dot(p, 6);
    dot(e.bimanual.midpoint, 4);
  } else if (e.bimanual) {
    ctx.setLineDash([6, 6]);
    stroke([e.bimanual.startPoints.left, e.bimanual.startPoints.right], 2);
    stroke([e.bimanual.endPoints.left, e.bimanual.endPoints.right], 2);
    ctx.setLineDash([]);
  }
  if (label && anchor) {
    ctx.font = 'bold 18px system-ui, sans-serif';
    const text = e.id;
    const x = anchor[0] + 10;
    const y = anchor[1] - 10;
    ctx.lineWidth = 4;
    ctx.strokeStyle = 'rgba(0,0,0,0.8)';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = hex;
    ctx.fillText(text, x, y);
  }
  ctx.restore();
}

// The image sent with the prompt: current canvas dimmed + coordinate ticks + recolored gestures + legend.
export async function renderGestureImage({ snapshot, elements, fusion, size }) {
  const c = document.createElement('canvas');
  c.width = size.w;
  c.height = size.h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, size.w, size.h);
  if (snapshot) {
    const img = await loadImage(snapshot);
    if (img) ctx.drawImage(img, 0, 0, size.w, size.h);
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.fillRect(0, 0, size.w, size.h);
  }
  ctx.fillStyle = 'rgba(0,0,0,0.45)';
  ctx.font = '11px system-ui, sans-serif';
  for (let x = 100; x < size.w; x += 100) {
    ctx.fillRect(x, 0, 1, 6);
    ctx.fillRect(x, size.h - 6, 1, 6);
    ctx.fillText(String(x), x + 2, 16);
  }
  for (let y = 100; y < size.h; y += 100) {
    ctx.fillRect(0, y, 6, 1);
    ctx.fillRect(size.w - 6, y, 6, 1);
    ctx.fillText(String(y), 8, y + 4);
  }
  for (const e of elements) drawElement(ctx, e, fusion.colorOf.get(e.id));
  // Legend
  const rows = fusion.entries.filter((en) => en.kind !== 'speech');
  ctx.font = '13px system-ui, sans-serif';
  rows.forEach((en, i) => {
    const color = en.kind === 'aligned' ? en.group.color : en.color;
    const ids = en.kind === 'aligned' ? en.group.elements.map((e) => e.id).join(', ') : en.element.id;
    const y = size.h - 14 - (rows.length - 1 - i) * 18;
    ctx.fillStyle = color[1];
    ctx.fillRect(size.w - 190, y - 10, 12, 12);
    ctx.fillStyle = 'rgba(0,0,0,0.8)';
    ctx.fillText(`${color[0]} ${color[1]}: ${ids}`, size.w - 172, y);
  });
  return c.toDataURL('image/jpeg', 0.85);
}

function loadImage(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}
