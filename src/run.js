import { appendFile } from 'node:fs/promises';
import { sources } from './sources/index.js';
import { uniqueCases } from './core/records.js';
import { loadLedger, saveLedger } from './core/ledger.js';
import { appendToArchive, getRecentRecords } from './core/archive.js';
import { saveLatest, loadLatest } from './core/latest.js';
import { generateArchivePages } from './core/dashboard.js';
import { regenerateViews } from './core/views.js';
import { sendNewFilingsEmail, sendFailureEmail } from './core/email.js';
import { sendBroadcast } from './core/broadcast.js';
import { loadPending, savePending, clearPending } from './core/broadcastQueue.js';

const RECENT_RECORDS_LIMIT = 100;

async function summarize(line) {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, line + '\n', 'utf8');
  }
}

async function runSource(source) {
  const runAt = new Date();
  const { caseNumbers, isBootstrap } = await loadLedger(source.id);
  const seenCaseNumbers = new Set(Object.keys(caseNumbers));
  // "checkedAt" marks every attempt, success or failure, so the dashboard
  // always reflects the most recent run. "lastSuccessfulCheckAt" only moves
  // forward on an actual successful fetch, carried over from the previous
  // run's snapshot when this one fails, so a page build during an outage
  // doesn't make it look like NLRB was just checked successfully.
  const previousLatest = await loadLatest(source.id);

  let rows;
  try {
    // Pagination can return the same new case more than once. Deduplicate
    // before bootstrap, ledger diffing, archive writes and notifications.
    rows = uniqueCases(await source.fetchFilings({ seenCaseNumbers }));
  } catch (err) {
    await saveLatest(source.id, {
      ok: false,
      checkedAt: runAt.toISOString(),
      lastSuccessfulCheckAt: previousLatest?.lastSuccessfulCheckAt ?? null,
      error: err.message,
    });
    await summarize(`- **${source.label}**: FAILED — ${err.message}`);
    return { source, ok: false, error: err.message, newRecords: [], checkedAt: runAt.toISOString() };
  }

  if (isBootstrap) {
    const updated = { ...caseNumbers };
    for (const row of rows) updated[row.caseNumber] = runAt.toISOString();
    await saveLedger(source.id, updated);
    // Bootstrap-discovered filings are real filings too — archive them, just
    // without treating them as "new" for notification purposes.
    await appendToArchive(source.id, rows, { runAt });
    await saveLatest(source.id, {
      ok: true,
      checkedAt: runAt.toISOString(),
      lastSuccessfulCheckAt: runAt.toISOString(),
      records: [],
      bootstrap: true,
      seededCount: rows.length,
    });
    await generateArchivePages(source.id, source.label);
    await summarize(
      `- **${source.label}**: bootstrap run — seeded ${rows.length} existing filings as a baseline, no notification sent.`
    );
    return { source, ok: true, newRecords: [], checkedAt: runAt.toISOString() };
  }

  const newRecords = rows.filter((r) => !seenCaseNumbers.has(r.caseNumber));

  if (newRecords.length > 0) {
    await appendToArchive(source.id, newRecords, { runAt });
    const updated = { ...caseNumbers };
    for (const row of newRecords) updated[row.caseNumber] = runAt.toISOString();
    await saveLedger(source.id, updated);
  }

  await saveLatest(source.id, {
    ok: true,
    checkedAt: runAt.toISOString(),
    lastSuccessfulCheckAt: runAt.toISOString(),
    records: newRecords,
  });
  await generateArchivePages(source.id, source.label);

  await summarize(`- **${source.label}**: ${newRecords.length} new filing(s).`);
  return { source, ok: true, newRecords, checkedAt: runAt.toISOString() };
}

// Subscribers opted into a specific Resend segment (currently "NLRB Filing
// Alerts") - broadcasting a different source's filings to that same
// segment would send people content they never agreed to receive. Default
// deliberately preserves exactly today's real behavior (NLRB only) even
// though this file's own `sources` list has grown since the segment was
// created; adding a source here never silently widens who gets broadcast
// to it on its own.
const DEFAULT_BROADCAST_SOURCES = ['nlrb'];

function broadcastSourceIds(env) {
  if (!env.BROADCAST_SOURCES) return DEFAULT_BROADCAST_SOURCES;
  return env.BROADCAST_SOURCES.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Subscriber broadcast — entirely separate from the personal email above:
 * gated behind BROADCAST_ENABLED (opt-in, off by default), never affects
 * personal-email success/failure, and uses its own pending-retry queue so a
 * failed send isn't lost just because the ledger has already moved on.
 */
async function runBroadcast(results, env) {
  if (env.BROADCAST_ENABLED !== 'true') return;
  const allowedSources = broadcastSourceIds(env);

  for (const r of results) {
    if (!r.ok) continue; // nothing new to broadcast for a source that failed to fetch
    if (!allowedSources.includes(r.source.id)) continue; // not opted into broadcasting

    const pending = await loadPending(r.source.id);
    const combined = uniqueCases([...pending, ...r.newRecords]);
    if (combined.length === 0) continue; // quiet run, nothing pending either

    try {
      const outcome = await sendBroadcast(combined, env);
      if (outcome.dryRun) {
        await summarize(
          `- **${r.source.label}** broadcast: DRY RUN — would send ${combined.length} filing(s); pending queue left untouched.`
        );
      } else {
        await clearPending(r.source.id);
        await summarize(
          `- **${r.source.label}** broadcast: sent ${combined.length} filing(s) (broadcast id ${outcome.broadcastId}).`
        );
      }
    } catch (err) {
      await savePending(r.source.id, combined);
      console.error(`Broadcast failed for ${r.source.label}:`, err.message);
      await summarize(
        `- **${r.source.label}** broadcast: FAILED — ${err.message}. ${combined.length} filing(s) queued for retry next run.`
      );
      process.exitCode = 1;
    }
  }
}

async function main() {
  await summarize(`## Filings monitor run — ${new Date().toISOString()}`);

  const results = [];
  for (const source of sources) {
    // Sources run sequentially (not in parallel) to stay polite to each site.
    results.push(await runSource(source));
  }

  const latestBySource = {};
  const recentBySource = {};
  for (const r of results) {
    latestBySource[r.source.id] = r.ok
      ? { ok: true, checkedAt: r.checkedAt, records: r.newRecords }
      : { ok: false, checkedAt: r.checkedAt, error: r.error };
    recentBySource[r.source.id] = await getRecentRecords(r.source.id, RECENT_RECORDS_LIMIT);
  }
  await regenerateViews(latestBySource, recentBySource);

  const emailGroups = results
    .filter((r) => r.ok && r.newRecords.length > 0)
    .map((r) => ({
      sourceId: r.source.id,
      sourceLabel: r.source.label,
      sourceUrl: r.source.sourceUrl,
      records: r.newRecords,
    }));

  const failures = results
    .filter((r) => !r.ok)
    .map((r) => ({ sourceId: r.source.id, sourceLabel: r.source.label, error: r.error }));

  if (emailGroups.length > 0) {
    await sendNewFilingsEmail(emailGroups, process.env);
    await summarize(`Sent notification email for ${emailGroups.length} source(s) with new filings.`);
  } else {
    await summarize('Nothing new — no notification email sent.');
  }

  if (failures.length > 0) {
    await sendFailureEmail(failures, process.env);
    process.exitCode = 1;
  }

  await runBroadcast(results, process.env);
}

main().catch((err) => {
  console.error('Fatal error in filings monitor run:', err);
  process.exitCode = 1;
});
