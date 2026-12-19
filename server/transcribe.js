// Browser <-> OpenAI Realtime transcription proxy (the API key never leaves the server).
// The browser runs its own voice-activity detection: it streams 24 kHz PCM16 only while the user speaks and sends
// {type:'commit'} at each pause, so every transcription item is exactly one local speech segment.
import { WebSocketServer, WebSocket } from 'ws';

const UPSTREAM = 'wss://api.openai.com/v1/realtime?intent=transcription';
const FORWARD = new Set([
  'conversation.item.input_audio_transcription.delta',
  'conversation.item.input_audio_transcription.completed',
  'conversation.item.input_audio_transcription.failed',
  'input_audio_buffer.committed',
  'session.updated',
  'error',
]);

export function attachTranscribeProxy(httpServer, cfg) {
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (req, socket, head) => {
    if (!req.url?.startsWith('/ws/transcribe')) return; // leave Vite's HMR socket alone
    wss.handleUpgrade(req, socket, head, (client) => bridge(client, cfg));
  });
}

function sessionConfig(cfg) {
  const transcription = { model: cfg.transcribeModel };
  if (cfg.language) transcription.language = cfg.language;
  const input = { format: { type: 'audio/pcm', rate: 24000 }, transcription, noise_reduction: { type: 'near_field' } };
  // Live models stream without turn detection; for the others turn it off, since the browser commits each segment.
  if (!/live/.test(cfg.transcribeModel)) input.turn_detection = null;
  return { type: 'session.update', session: { type: 'transcription', audio: { input } } };
}

function bridge(client, cfg) {
  const send = (obj) => client.readyState === WebSocket.OPEN && client.send(JSON.stringify(obj));
  if (!cfg.apiKey) {
    send({ type: 'error', error: { message: 'OPENAI_API_KEY is missing in .env' } });
    client.close();
    return;
  }
  const upstream = new WebSocket(UPSTREAM, { headers: { Authorization: `Bearer ${cfg.apiKey}` } });
  const queue = [];
  const up = (obj) => {
    const s = JSON.stringify(obj);
    if (upstream.readyState === WebSocket.OPEN) upstream.send(s);
    else queue.push(s);
  };

  upstream.on('open', () => {
    upstream.send(JSON.stringify(sessionConfig(cfg)));
    for (const s of queue.splice(0)) upstream.send(s);
    send({ type: 'proxy.ready', model: cfg.transcribeModel });
  });
  upstream.on('message', (raw) => {
    let evt;
    try {
      evt = JSON.parse(raw);
    } catch {
      return;
    }
    if (!FORWARD.has(evt.type)) return;
    // Committing a buffer with no speech in it is expected (VAD false starts); don't surface it as an error.
    if (evt.type === 'error' && /buffer too small|empty/i.test(evt.error?.message || '')) return;
    send(evt);
  });
  upstream.on('unexpected-response', (_req, res) => {
    let body = '';
    res.on('data', (d) => (body += d));
    res.on('end', () => send({ type: 'error', error: { message: `Realtime HTTP ${res.statusCode}: ${body}` } }));
  });
  upstream.on('error', (e) => send({ type: 'error', error: { message: `Realtime: ${e.message}` } }));
  upstream.on('close', () => client.readyState === WebSocket.OPEN && client.close());

  client.on('message', (data, isBinary) => {
    if (isBinary) {
      up({ type: 'input_audio_buffer.append', audio: Buffer.from(data).toString('base64') });
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg.type === 'commit') up({ type: 'input_audio_buffer.commit' });
    if (msg.type === 'clear') up({ type: 'input_audio_buffer.clear' });
  });
  client.on('close', () => upstream.close());
}
