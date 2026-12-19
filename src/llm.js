// Client side of /api/generate: streams the model's text and parses the @@NOTE / @@PARAMS / @@CODE sections as they grow.

export async function streamGenerate({ task, user, images, meta, signal, onText }) {
  const res = await fetch('/api/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ task, user, images, meta }),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`generate failed: ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  let done = null;
  for (;;) {
    const { value, done: end } = await reader.read();
    if (end) break;
    buf += decoder.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (!block.startsWith('data:')) continue;
      const evt = JSON.parse(block.slice(5));
      if (evt.type === 'delta') {
        text += evt.text;
        onText?.(text);
      } else if (evt.type === 'done') done = evt;
      else if (evt.type === 'error') throw new Error(evt.message);
    }
  }
  if (!done) throw new Error('stream ended early');
  return { text: done.text || text, ms: done.ms, firstMs: done.firstMs };
}

const MARKERS = 'NOTE|PARAMS|CODE|MODE|SKETCH|END';

function grab(text, name) {
  const m = text.match(new RegExp(`@@${name}\\s*\\n?([\\s\\S]*?)(?=\\n?@@(?:${MARKERS})\\b|$)`));
  return m ? m[1].trim() : '';
}
const unfence = (s) => s.replace(/^```[a-z]*\s*\n?/i, '').replace(/\n?```\s*$/, '');

function parseParams(raw) {
  let params = [];
  raw = unfence(raw);
  if (raw) {
    try {
      const v = JSON.parse(raw);
      if (Array.isArray(v)) params = v.filter((p) => p && typeof p.name === 'string' && typeof p.value === 'number');
    } catch {
      /* incomplete while streaming */
    }
  }
  for (const p of params) {
    p.min ??= Math.min(0, p.value);
    p.max ??= Math.max(1, p.value * 2 || 1);
    p.step ??= (p.max - p.min) / 100;
  }
  return params;
}

// Sketch output: @@NOTE @@PARAMS @@CODE @@END
export function parseOutput(text) {
  return {
    note: grab(text, 'NOTE'),
    params: parseParams(grab(text, 'PARAMS')),
    code: unfence(grab(text, 'CODE')),
    complete: /@@END/.test(text),
    hasCode: /@@CODE/.test(text),
  };
}

// Mode output: @@NOTE @@MODE(json) @@CODE(mapping script) [@@SKETCH @@PARAMS] @@END
export function parseModeOutput(text) {
  let meta = null;
  try {
    meta = JSON.parse(unfence(grab(text, 'MODE')));
  } catch {
    /* incomplete while streaming */
  }
  const sketch = unfence(grab(text, 'SKETCH'));
  return {
    note: grab(text, 'NOTE'),
    name: typeof meta?.name === 'string' ? meta.name : '',
    mappings: Array.isArray(meta?.mappings) ? meta.mappings : [],
    modeParams: Array.isArray(meta?.params) ? meta.params.filter((p) => p && typeof p.name === 'string') : [],
    code: unfence(grab(text, 'CODE')),
    sketch: sketch || null,
    params: parseParams(grab(text, 'PARAMS')),
    complete: /@@END/.test(text),
    hasCode: /@@CODE/.test(text),
  };
}
