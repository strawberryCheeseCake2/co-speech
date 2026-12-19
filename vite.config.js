import { defineConfig, loadEnv } from 'vite';
import { coSpeechServer } from './server/plugin.js';

export default defineConfig(({ mode }) => {
  // Every key in .env stays on the server; nothing here reaches the browser.
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [coSpeechServer(env)],
    server: {
      // Sketches run in sandboxed iframes (origin "null") and load p5 from this server.
      cors: true,
      watch: { ignored: ['**/ai-logs/**'] },
    },
  };
});
