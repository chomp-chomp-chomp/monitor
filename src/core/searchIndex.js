import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { uniqueCases } from './records.js';
import { loadLatest } from './latest.js';

const ARCHIVE_DIR = path.resolve('data/archive');
const DOCS_DIR = path.resolve('docs');

/**
 * Builds a single consolidated, fetchable JSON index of everything archived
 * for a source — daily archive files flattened into one unique-case array, newest
 * first. Meant for external consumers (e.g. a search page on another site)
 * that want the whole dataset without having to walk per-day archive files
 * themselves. Written to docs/search-index/<sourceId>.json.
 */
export async function buildSearchIndex(sourceId, sourceLabel, sourceUrl) {
  const sourceDir = path.join(ARCHIVE_DIR, sourceId);
  let files = [];
  try {
    files = (await readdir(sourceDir)).filter((f) => f.endsWith('.json')).sort();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  let records = [];
  for (const file of files) {
    const raw = await readFile(path.join(sourceDir, file), 'utf8');
    records.push(...JSON.parse(raw));
  }
  records.sort((a, b) => (b.archivedAt ?? '').localeCompare(a.archivedAt ?? ''));
  records = uniqueCases(records);

  // Drop fields that are constant across every record (already present once
  // at the top level) to keep this file — which only grows — smaller.
  const trimmedRecords = records.map(({ source, sourceLabel, ...rest }) => rest);

  const earliestArchivedDate = files.length > 0 ? files[0].replace('.json', '') : null;
  const latest = await loadLatest(sourceId);

  const index = {
    sourceId,
    sourceLabel,
    sourceUrl,
    generatedAt: new Date().toISOString(),
    // Distinct from generatedAt: this only moves forward on an actual
    // successful fetch, so it stays truthful during an outage even though
    // this file (built from already-archived data) keeps regenerating.
    lastSuccessfulCheckAt: latest?.lastSuccessfulCheckAt ?? null,
    earliestArchivedDate,
    recordCount: trimmedRecords.length,
    records: trimmedRecords,
  };

  const outDir = path.join(DOCS_DIR, 'search-index');
  await mkdir(outDir, { recursive: true });
  // Not pretty-printed: this file is meant to be fetched by client-side code,
  // not read by humans, and will keep growing.
  await writeFile(path.join(outDir, `${sourceId}.json`), JSON.stringify(index), 'utf8');
}
