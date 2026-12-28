import { sources } from '../sources/index.js';
import { generateDashboard, generateArchivePages, generateRecentPage } from './dashboard.js';
import { buildSearchIndex } from './searchIndex.js';
import { buildWeeklyDigest } from './digest.js';

/**
 * Regenerates every derived view (dashboard, per-source recent/archive
 * pages, search index, digest) from whatever's currently on disk for each
 * registered source. Takes latestBySource/recentBySource rather than
 * recomputing them so a live run (which already has fresh results in
 * memory) and the post-conflict reconcile script (which reconstructs them
 * from disk via loadLatest/getRecentRecords) can share this one
 * implementation. Lives outside run.js specifically so importing it never
 * risks triggering run.js's own top-level fetch-and-send execution.
 */
export async function regenerateViews(latestBySource, recentBySource) {
  for (const source of sources) {
    await generateRecentPage(source.id, source.label, recentBySource[source.id] ?? []);
    await buildSearchIndex(source.id, source.label, source.sourceUrl);
    await buildWeeklyDigest(source.id, source.label, source.sourceUrl);
    await generateArchivePages(source.id, source.label);
  }
  await generateDashboard(
    sources.map((s) => ({ id: s.id, label: s.label })),
    latestBySource,
    recentBySource
  );
}
