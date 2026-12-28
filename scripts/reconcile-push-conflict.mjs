import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sources } from '../src/sources/index.js';
import { uniqueCases } from '../src/core/records.js';
import { loadLatest } from '../src/core/latest.js';
import { getRecentRecords } from '../src/core/archive.js';
import { regenerateViews } from '../src/core/views.js';

/**
 * Invoked by the workflow's commit/push step when a push is rejected
 * because another run landed data in between. `git pull --rebase` on its
 * own isn't safe here: the generated files (docs/index.html, timestamps in
 * data/latest, etc.) differ on nearly every line between any two runs, so a
 * textual rebase hits real conflicts and — if left to fail — this run's own
 * ledger/archive/pending-queue updates are silently discarded, even though
 * the emails/broadcast those updates correspond to already went out. That
 * exact scenario happened once already (see commit "Clear the test
 * broadcast record...").
 *
 * This script assumes HEAD has already been reset (`git reset --soft
 * origin/<branch>`) so that:
 *   - `git show HEAD:<path>` reads the OTHER run's committed version.
 *   - the working tree still holds THIS run's own generated version.
 * It merges the two for the files that matter and leaves the result in the
 * working tree, uncommitted, for the caller to `git add` + commit + push.
 *
 * Merge rules, chosen per file's actual semantics:
 *   - Ledger (data/seen/<id>.json) and archive day-files
 *     (data/archive/<id>/<date>.json): strictly append-only, so a case
 *     number present on either side must survive — union them.
 *   - Broadcast pending queue (data/broadcast/<id>-pending.json): NOT
 *     append-only (clearing it after a successful send is a real
 *     subtraction), so a union would resurrect something this run already
 *     sent. This run's own working-tree version wins outright.
 *   - Everything else (dashboard, search index, digest, recent/archive
 *     HTML, data/latest) is fully regenerated fresh from the merged state
 *     above, rather than merged textually.
 */

function showAtHead(relPath) {
  try {
    return execFileSync('git', ['show', `HEAD:${relPath}`], { encoding: 'utf8' });
  } catch {
    return null;
  }
}

function listAtHead(dirPath) {
  try {
    const out = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD', '--', dirPath], {
      encoding: 'utf8',
    });
    return out.split('\n').filter(Boolean).map((p) => path.basename(p));
  } catch {
    return [];
  }
}

async function readLocal(relPath) {
  try {
    return await readFile(relPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function mergeLedger(sourceId) {
  const relPath = `data/seen/${sourceId}.json`;
  const headRaw = showAtHead(relPath);
  if (!headRaw) return; // other side never had this source at all

  const localRaw = await readLocal(relPath);
  const head = JSON.parse(headRaw);
  const local = localRaw ? JSON.parse(localRaw) : { caseNumbers: {} };
  const merged = { ...head.caseNumbers, ...local.caseNumbers };

  await mkdir(path.dirname(relPath), { recursive: true });
  await writeFile(
    relPath,
    JSON.stringify({ caseNumbers: merged, updatedAt: new Date().toISOString() }, null, 2) + '\n',
    'utf8'
  );
}

async function mergeArchive(sourceId) {
  const dir = `data/archive/${sourceId}`;
  const headFiles = new Set(listAtHead(dir));
  let localFiles = [];
  try {
    localFiles = (await readdir(dir)).filter((f) => f.endsWith('.json'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const localSet = new Set(localFiles);
  const allFiles = new Set([...headFiles, ...localSet]);

  for (const file of allFiles) {
    const relPath = `${dir}/${file}`;
    const headRaw = headFiles.has(file) ? showAtHead(relPath) : null;
    const localRaw = localSet.has(file) ? await readLocal(relPath) : null;

    if (!headRaw) continue; // local-only file, already correct on disk
    await mkdir(dir, { recursive: true });
    if (!localRaw) {
      // HEAD has it, this run never touched it — materialize HEAD's copy.
      await writeFile(relPath, headRaw, 'utf8');
      continue;
    }
    const merged = uniqueCases([...JSON.parse(localRaw), ...JSON.parse(headRaw)]);
    await writeFile(relPath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  }
}

async function main() {
  for (const source of sources) {
    await mergeLedger(source.id);
    await mergeArchive(source.id);
    // Pending queue: intentionally left untouched — the working tree's own
    // version (this run's) is kept as-is, per the file-level comment above.
  }

  const latestBySource = {};
  const recentBySource = {};
  for (const source of sources) {
    latestBySource[source.id] = (await loadLatest(source.id)) ?? {
      ok: true,
      checkedAt: new Date().toISOString(),
      records: [],
    };
    recentBySource[source.id] = await getRecentRecords(source.id, 100);
  }
  await regenerateViews(latestBySource, recentBySource);
}

main().catch((err) => {
  console.error('Reconcile failed:', err);
  process.exit(1);
});
