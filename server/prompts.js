import fs from 'node:fs';
import path from 'node:path';

const DIR = path.resolve(process.cwd(), 'prompts');
// Read on every call so prompt edits apply without restarting the server.
export const readPrompt = (name) => fs.readFileSync(path.join(DIR, name), 'utf8');
