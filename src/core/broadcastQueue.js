import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const BROADCAST_DIR = path.resolve('data/broadcast');

function pendingPath(sourceId) {
  return path.join(BROADCAST_DIR, `${sourceId}-pending.json`);
}

/**
 * Records that were due for a subscriber broadcast but couldn't be sent
 * (API error, quota, etc.) — kept separate from the ledger used for
 * "new filing" detection, since the ledger advances regardless of whether
 * the broadcast succeeded. A failed broadcast's records stay here until a
 * later run successfully sends them, however many runs that takes.
 */
export async function loadPending(sourceId) {
  try {
    const raw = await readFile(pendingPath(sourceId), 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

export async function savePending(sourceId, records) {
  await mkdir(BROADCAST_DIR, { recursive: true });
  await writeFile(pendingPath(sourceId), JSON.stringify(records, null, 2) + '\n', 'utf8');
}

export async function clearPending(sourceId) {
  await savePending(sourceId, []);
}
