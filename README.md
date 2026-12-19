# Co-Speech Sketch

Speak and gesture over a live canvas, and a p5.js sketch is written for you in real time.

```
npm install
npm run dev        # http://localhost:5173 — Chrome recommended; allow camera + microphone
```

`.env`: `OPENAI_API_KEY`, `CO_SPEECH_MODEL` (default gpt-6.2-sol), `CO_SPEECH_REASONING_EFFORT` (default low), `CO_SPEECH_TRANSCRIBE_MODEL` (default gpt-live-transcribe), `CO_SPEECH_LANGUAGE` (optional, e.g. ko), `CO_SPEECH_LOG_DIR` (default ai-logs).

## Using it
- Keep your hands visible over the canvas, then speak and gesture at the same time ("make a circle here, about this big"). Pause for a moment and the turn is sent automatically (**Auto**; the delay is set with the **pause** slider). **Space** sends it right away, and **Esc** discards it.
- Pinch your thumb and index finger to draw a line in the air. Pointing marks a position, the distance between two hands sets a size, and the speed and back-and-forth of a movement set the motion.
- Every turn edits the current sketch. **Clear** (`X`) resets to an empty canvas and detaches the modes (they belong to that piece); the old sketch and its modes stay in **History**, where they can be restored.
- The `canvas` slider sets the sketch opacity over the camera image: 100 = canvas only, 0 = camera only.
- Sketches can also use `HANDS` (live hand tracking) and `VOICE` (mic level) when you ask for interaction, e.g. "make it follow my finger".

## Parameter modes
A piece can have several **modes**: ways of *playing* it live. In a mode, hands and voice are not prompts. They are mapped every frame onto the piece's `PARAMS` and its runtime state (top-level variables and functions, sound included).
- **Author** a mode with speech + gesture: press **+ Mode** (or ✎ on a mode) and show it, e.g. "when I open my fingers like *this*, the circle grows; when I say *red* it turns red". Demonstrated gestures set the input and its range. Turns refine the mode; ↶ undoes the last one. If the piece lacks something the mode needs (a parameter, a sound, a burst function), the mode author also updates the sketch.
- Each mode is its own instrument: its own **parameter combination** (which parameters, this mode's ranges, its starting values) and its own gesture/voice mappings. They're shown on the mode's card in the Modes tab, each parameter with the gesture that plays it and the metaphor behind the mapping (spread = bigger, up = higher, shake = noise, …). Entering a mode applies its values with everything else at the piece's defaults; leaving restores the defaults, and the mode remembers where the performance left its parameters.
- **Perform**: ▶ on the mode bar, or keys **1–9**. **Esc**/**0** returns to authoring the sketch. The mode card's sliders follow the mapped values. A runtime error is fixed automatically once.
- Inputs a mode can use: hand position/velocity/pinch amount/openness/angle/size, two-hand span/angle, voice level/pitch/text, and events (`word`, `phrase`, `pinchStart/End`, `shapeChange`, `handEnter/Leave`, `gesture`). See `prompts/mode.system.md`.

## Pipeline (refs: SketchAloud, UIST'26 · JustShape, CHI'26)
| Stage | File |
|---|---|
| MediaPipe HandLandmarker (2 hands × 21 landmarks) → canvas coordinates, handshape, pinch | `src/hands.js` |
| Gesture segmentation (hand set / move–hold / pinch changes) + JustShape gates (uni/bimanual → deictic/iconic → static/dynamic) and get_position/direction/length/trajectory/angle | `src/gestures.js` |
| Mic → local VAD (650 ms pause) → Realtime transcription (streamed words, per-word time estimates) | `src/speech.js`, `public/pcm-worklet.js`, `server/transcribe.js` |
| SketchAloud alignment: phrases (≤18 words / punctuation) ↔ gestures by maximum overlap, HTML color name + hex labels, `**emphasis**` on co-occurring words, recolored gesture image | `src/fusion.js` |
| Streaming code generation (`@@NOTE/@@PARAMS/@@CODE`), one automatic repair on runtime errors | `server/plugin.js`, `prompts/*.md`, `src/llm.js` |
| Sandboxed iframe running p5 + p5.sound, and the active mode's `step(input, state)` before every `draw()` | `src/sandbox.js` |
| Live signals and events for modes (hand features, voice pitch, words, gestures) | `src/signals.js`, `src/speech.js` |
| Mode authoring prompt | `prompts/mode.system.md`, `buildModePrompt` in `src/fusion.js` |

Every LLM call is saved as JSON in `ai-logs/`, including the prompt, the gesture image and the output.
