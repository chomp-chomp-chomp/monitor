import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { uniqueCases } from '../src/core/records.js';

const row = (caseNumber, caseType = 'RC') => ({
  source: 'nlrb', sourceLabel: 'NLRB', caseNumber, caseType,
  caseName: 'Example', dateFiled: '01/01/2000', url: 'https://example.test/case',
});
const ids = (rows) => rows.map((r) => r.caseNumber);
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));

test('deduplicates a batch by case number without changing the supplied ledger', () => {
  const known = new Set(['old']);
  const first = row('new');
  assert.deepEqual(uniqueCases([row('old'), first, row('new', 'CA'), row('other')], known),
    [first, row('other')]);
  assert.deepEqual([...known], ['old']);
});

test('archive append, recent view, search index and digest exclude duplicate cases without rewriting history', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'filings-test-'));
  const cwd = process.cwd();
  try {
    process.chdir(root);
    const { appendToArchive, getRecentRecords } = await import('../src/core/archive.js');
    const { buildSearchIndex } = await import('../src/core/searchIndex.js');
    const { buildWeeklyDigest } = await import('../src/core/digest.js');
    const now = new Date();
    const day = (offset) => new Date(now.getTime() - offset * 24 * 60 * 60 * 1000);
    const archiveDir = 'data/archive/nlrb';
    const archivePath = (date) => path.join(archiveDir, date.toISOString().slice(0, 10) + '.json');
    await mkdir(archiveDir, { recursive: true });
    const legacy = [
      { ...row('legacy', 'CA'), archivedAt: day(1).toISOString() },
      { ...row('legacy', 'CA'), archivedAt: day(1).toISOString() },
      { ...row('another'), archivedAt: day(1).toISOString() },
    ];
    const legacyText = JSON.stringify(legacy);
    await writeFile(archivePath(day(1)), legacyText);
    await writeFile(archivePath(day(8)), JSON.stringify([{ ...row('older'), archivedAt: day(8).toISOString() }]));

    await appendToArchive('nlrb', [row('new'), row('new')], { runAt: now });
    await appendToArchive('nlrb', [row('new'), row('next'), row('next')], { runAt: now });
    assert.deepEqual(ids(await readJson(archivePath(now))), ['new', 'next']);

    // Limit is applied after deduplication, so older unique cases fill the view.
    assert.deepEqual(ids(await getRecentRecords('nlrb', 5)), ['new', 'next', 'legacy', 'another', 'older']);

    await buildSearchIndex('nlrb', 'NLRB', 'https://example.test');
    await buildWeeklyDigest('nlrb', 'NLRB', 'https://example.test');
    const index = await readJson('docs/search-index/nlrb.json');
    const digest = await readJson('docs/digest/nlrb.json');
    assert.equal(index.recordCount, 5);
    assert.deepEqual(ids(index.records), ['new', 'next', 'legacy', 'another', 'older']);
    assert.equal(digest.totalCount, 4);
    assert.deepEqual(ids(digest.records), ['new', 'next', 'legacy', 'another']);
    assert.deepEqual(digest.byCaseType, { RC: 3, CA: 1 });
    assert.equal(await readFile(archivePath(day(1)), 'utf8'), legacyText);
  } finally {
    process.chdir(cwd);
    await rm(root, { recursive: true, force: true });
  }
});

test('real monitor entry point deduplicates bootstrap and new filings before sending email', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'filings-run-'));
  const entry = new URL('../src/run.js', import.meta.url).href;
  const cards = (numbers) => numbers.map((n) => {
    const caseNumber = '01-RC-' + n;
    return '<div class="rer-content"><div class="rer-head"><h3>Example</h3></div>' +
      '<div class="rer-style-row-1"><div class="rer-style-1"><b>Case Number</b>: ' + caseNumber +
      '</div><div class="rer-style-1"><b>Date Filed</b>: 01/01/2000</div></div></div>';
  }).join('');
  const run = (pages) => {
    // Intercept all external calls. Record Resend payload locally, never send.
    const script = `
      import { writeFile } from 'node:fs/promises';
      const pages = ${JSON.stringify(pages.map(cards))};
      globalThis.fetch = async (url, options) => {
        const target = new URL(url);
        if (target.hostname === 'www.nlrb.gov') {
          return new Response(pages[Number(target.searchParams.get('page'))] ?? '');
        }
        if (target.hostname === 'publicapi.fcc.gov') {
          // FCC source is registered alongside NLRB but not under test here.
          return Response.json({ filing: [] });
        }
        if (target.hostname === 'api.resend.com') {
          await writeFile('email.json', options.body);
          return Response.json({ id: 'fake' });
        }
        throw new Error('Unexpected request: ' + target);
      };
      await import(${JSON.stringify(entry)});
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root, encoding: 'utf8', env: {
        ...process.env, GITHUB_STEP_SUMMARY: '',
        RESEND_API_KEY: 'fake', NOTIFY_EMAIL_FROM: 'from@example.test', NOTIFY_EMAIL_TO: 'to@example.test',
      },
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout;
  };
  try {
    // A duplicate during bootstrap is archived once and never notified.
    assert.match(run([[1, 1, 2]]), /seeded 2 existing filings/);
    let latest = await readJson(path.join(root, 'data/latest/nlrb.json'));
    assert.equal(latest.seededCount, 2);
    await assert.rejects(readFile(path.join(root, 'email.json')), { code: 'ENOENT' });

    // Two consecutive pages overlap on case 22. Also includes an already-seen case.
    const firstPage = Array.from({ length: 20 }, (_, i) => i + 3);
    assert.match(run([firstPage, [22, 23, 23, 2]]), /21 new filing\(s\)/);
    latest = await readJson(path.join(root, 'data/latest/nlrb.json'));
    assert.equal(latest.records.length, 21);
    assert.equal(new Set(ids(latest.records)).size, 21);
    const email = await readJson(path.join(root, 'email.json'));
    assert.match(email.subject, /^21 new filings/);
    const csv = Buffer.from(email.attachments[0].content, 'base64').toString('utf8');
    assert.equal(csv.split('\r\n').filter((line) => line.includes('01-RC-22')).length, 1);
    const index = await readJson(path.join(root, 'docs/search-index/nlrb.json'));
    const digest = await readJson(path.join(root, 'docs/digest/nlrb.json'));
    assert.equal(index.recordCount, 23);
    assert.equal(digest.totalCount, 23);
    await rm(path.join(root, 'email.json'));
    assert.match(run([[23, 23, 22]]), /Nothing new/);
    await assert.rejects(readFile(path.join(root, 'email.json')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
