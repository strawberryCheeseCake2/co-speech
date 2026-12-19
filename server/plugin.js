// Vite plugin: the app's whole backend.
//   POST /api/generate  {task:'generate'|'repair'|'mode', user, images[]}  -> Server-Sent Events: delta / done / error
//   GET  /api/config    model names for the status bar
//   WS   /ws/transcribe realtime speech-to-text proxy (server/transcribe.js)
import { readConfig } from './config.js';
import { streamLLM } from './llm.js';
import { readPrompt } from './prompts.js';
import { writeLog } from './logger.js';
import { attachTranscribeProxy } from './transcribe.js';

const SYSTEM = { generate: 'generate.system.md', repair: 'repair.system.md', mode: 'mode.system.md' };

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

export function coSpeechServer(env) {
  const cfg = readConfig(env);
  return {
    name: 'co-speech-server',
    configureServer(server) {
      if (server.httpServer) attachTranscribeProxy(server.httpServer, cfg);

      server.middlewares.use('/api/config', (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ model: cfg.model, effort: cfg.effort, transcribeModel: cfg.transcribeModel, hasKey: !!cfg.apiKey }));
      });

      server.middlewares.use('/api/generate', async (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          return res.end();
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        const emit = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
        const abort = new AbortController();
        res.on('close', () => abort.abort());
        const started = Date.now();
        let input;
        try {
          input = await readJson(req);
          if (!cfg.apiKey) throw new Error('OPENAI_API_KEY is missing in .env');
          const task = SYSTEM[input.task] ? input.task : 'generate';
          const system = readPrompt(SYSTEM[task]);
          let firstAt = 0;
          const out = await streamLLM({
            apiKey: cfg.apiKey,
            model: cfg.model,
            effort: cfg.effort,
            system,
            user: input.user || '',
            images: input.images || [],
            signal: abort.signal,
            onDelta: (d) => {
              if (!firstAt) firstAt = Date.now() - started;
              emit({ type: 'delta', text: d });
            },
          });
          const ms = Date.now() - started;
          emit({ type: 'done', text: out.text, ms, firstMs: firstAt });
          writeLog(cfg.logDir, task, {
            task,
            model: cfg.model,
            effort: cfg.effort,
            ms,
            firstTokenMs: firstAt,
            usage: out.usage,
            meta: input.meta || null,
            system,
            user: input.user,
            images: input.images || [],
            output: out.text,
          });
        } catch (e) {
          if (!abort.signal.aborted) {
            emit({ type: 'error', message: e.message });
            writeLog(cfg.logDir, 'error', { error: e.message, ms: Date.now() - started, user: input?.user });
          }
        }
        res.end();
      });
    },
  };
}
