import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { uniqueCases } from './records.js';

const ARCHIVE_DIR = path.resolve('data/archive');
const DOCS_DIR = path.resolve('docs');
const DIGEST_WINDOW_DAYS = 7;

/**
 * Builds a rolling "last 7 days" digest for a source: total count, a
 * breakdown by case type, and unique cases (newest first).
 * Recomputed every run (not just once a week) so it's never more than one
 * run-cycle stale — "weekly" describes the window, not the update cadence.
 * Written to docs/digest/<sourceId>.json.
 */
export async function buildWeeklyDigest(sourceId, sourceLabel, sourceUrl) {
  const now = new Date();
  const periodStart = new Date(now.getTime() - DIGEST_WINDOW_DAYS * 24 * 60 * 60 * 1000);

  const sourceDir = path.join(ARCHIVE_DIR, sourceId);
  let files = [];
  try {
    files = (await readdir(sourceDir)).filter((f) => f.endsWith('.json')).sort();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  // Only need to open files whose day could fall inside the window.
  const periodStartDay = periodStart.toISOString().slice(0, 10);
  const relevantFiles = files.filter((f) => f.replace('.json', '') >= periodStartDay);

  let records = [];
  for (const file of relevantFiles) {
    const raw = await readFile(path.join(sourceDir, file), 'utf8');
    const dayRecords = JSON.parse(raw);
    for (const r of dayRecords) {
      if (r.archivedAt && r.archivedAt >= periodStart.toISOString()) {
        records.push(r);
      }
    }
  }
  records.sort((a, b) => (b.archivedAt ?? '').localeCompare(a.archivedAt ?? ''));
  records = uniqueCases(records);

  const byCaseType = {};
  for (const r of records) {
    const type = r.caseType || 'Unknown';
    byCaseType[type] = (byCaseType[type] || 0) + 1;
  }

  const trimmedRecords = records.map(({ source, sourceLabel: _label, ...rest }) => rest);

  const digest = {
    sourceId,
    sourceLabel,
    sourceUrl,
    generatedAt: now.toISOString(),
    periodStart: periodStart.toISOString(),
    periodEnd: now.toISOString(),
    totalCount: trimmedRecords.length,
    byCaseType,
    records: trimmedRecords,
  };

  const outDir = path.join(DOCS_DIR, 'digest');
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, `${sourceId}.json`), JSON.stringify(digest), 'utf8');
}
