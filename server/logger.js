import fs from 'node:fs/promises';
import path from 'node:path';

// One JSON file per AI call, so sessions can be studied afterwards.
export async function writeLog(dir, name, data) {
  try {
    await fs.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await fs.writeFile(path.join(dir, `${stamp}-${name}.json`), JSON.stringify(data, null, 2));
  } catch (e) {
    console.warn('[co-speech] log failed:', e.message);
  }
}
