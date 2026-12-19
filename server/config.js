// Reads settings from .env.
export function readConfig(env) {
  const pick = (...keys) => keys.map((k) => env[k]).find((v) => v && String(v).trim());
  return {
    apiKey: pick('OPENAI_API_KEY'),
    model: pick('CO_SPEECH_MODEL') || 'gpt-6.2-sol',
    effort: pick('CO_SPEECH_REASONING_EFFORT') || 'low',
    // Streams words while the user is still speaking. gpt-4o-transcribe also works (words arrive after each pause).
    transcribeModel: pick('CO_SPEECH_TRANSCRIBE_MODEL') || 'gpt-live-transcribe',
    language: pick('CO_SPEECH_LANGUAGE') || '',
    logDir: pick('CO_SPEECH_LOG_DIR') || 'ai-logs',
  };
}
