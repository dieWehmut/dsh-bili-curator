import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function readState(file) {
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    return {
      date: String(raw.date || ''),
      sent: Array.isArray(raw.sent) ? raw.sent.filter((value) => typeof value === 'string') : [],
      lastSentAt: raw.lastSentAt || null,
    };
  } catch {
    return { date: '', sent: [], lastSentAt: null };
  }
}

/** Same-directory temp + rename keeps state replacement atomic on one filesystem. */
export async function writeStateAtomic(file, state) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  try {
    await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}
