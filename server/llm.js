// Streams a Responses API call. onDelta gets each text delta; resolves with the full text.
const ENDPOINT = 'https://api.openai.com/v1/responses';

export async function streamLLM({ apiKey, model, effort, system, user, images = [], signal, onDelta }) {
  const content = [{ type: 'input_text', text: user }, ...images.map((url) => ({ type: 'input_image', image_url: url, detail: 'high' }))];
  const body = {
    model,
    reasoning: { effort },
    input: [
      { role: 'developer', content: system },
      { role: 'user', content },
    ],
    stream: true,
  };
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${await res.text()}`);

  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let final = null;
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const data = block
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (!data || data === '[DONE]') continue;
      let evt;
      try {
        evt = JSON.parse(data);
      } catch {
        continue;
      }
      if (evt.type === 'response.output_text.delta') {
        text += evt.delta;
        onDelta?.(evt.delta);
      } else if (evt.type === 'error') {
        throw new Error(`OpenAI stream error: ${evt.message || JSON.stringify(evt)}`);
      } else if (evt.type === 'response.completed' || evt.type === 'response.failed' || evt.type === 'response.incomplete') {
        final = evt;
      }
    }
  }
  if (final && final.type !== 'response.completed') {
    const r = final.response;
    throw new Error(`Response not completed: ${r?.error?.message || r?.incomplete_details?.reason || final.type}`);
  }
  return { text, usage: final?.response?.usage, requestBody: body };
}
