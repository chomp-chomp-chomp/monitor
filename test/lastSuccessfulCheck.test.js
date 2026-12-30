import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const entry = new URL('../src/run.js', import.meta.url).href;

const card = (caseNumber) =>
  '<div class="rer-content"><div class="rer-head"><h3>Example</h3></div>' +
  '<div class="rer-style-row-1"><div class="rer-style-1"><b>Case Number</b>: ' +
  caseNumber +
  '</div><div class="rer-style-1"><b>Date Filed</b>: 01/01/2000</div></div></div>';

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));

/**
 * Runs the real src/run.js in a subprocess, serving either a valid NLRB page
 * (success) or an empty one (triggers the parser's "could not locate the
 * filings table" failure) depending on `fail`.
 */
function run(root, { fail, page }) {
  const script = `
    globalThis.fetch = async (url) => {
      const target = new URL(url);
      if (target.hostname === 'www.nlrb.gov') {
        return new Response(${JSON.stringify(fail ? '<html>no filings here</html>' : page)});
      }
      if (target.hostname === 'publicapi.fcc.gov') {
        // FCC source is registered alongside NLRB but not under test here.
        return Response.json({ filing: [] });
      }
      if (target.hostname === 'api.resend.com') {
        return Response.json({ id: 'fake' });
      }
      throw new Error('Unexpected request: ' + target);
    };
    await import(${JSON.stringify(entry)});
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_STEP_SUMMARY: '',
      RESEND_API_KEY: 'fake-personal-key',
      NOTIFY_EMAIL_FROM: 'from@example.test',
      NOTIFY_EMAIL_TO: 'to@example.test',
      DASHBOARD_URL: 'https://chom.ps/filings/nlrb/',
    },
  });
}

test('lastSuccessfulCheckAt only advances on an actual successful fetch, surviving a later failure', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'last-check-test-'));

  // Bootstrap run: succeeds, seeds the ledger. lastSuccessfulCheckAt is set.
  const bootstrap = run(root, { fail: false, page: card('01-RC-000001') });
  assert.equal(bootstrap.status, 0, bootstrap.stderr);
  const afterBootstrap = await readJson(path.join(root, 'data/latest/nlrb.json'));
  assert.equal(afterBootstrap.ok, true);
  assert.ok(afterBootstrap.lastSuccessfulCheckAt);
  const firstCheckAt = afterBootstrap.lastSuccessfulCheckAt;
  assert.equal(afterBootstrap.checkedAt, firstCheckAt);

  const indexAfterBootstrap = await readJson(path.join(root, 'docs/search-index/nlrb.json'));
  assert.equal(indexAfterBootstrap.lastSuccessfulCheckAt, firstCheckAt);

  // A later run whose fetch fails: checkedAt moves forward, but
  // lastSuccessfulCheckAt must stay pinned to the earlier success rather
  // than going blank or silently updating.
  const failed = run(root, { fail: true });
  assert.notEqual(failed.status, 0);
  const afterFailure = await readJson(path.join(root, 'data/latest/nlrb.json'));
  assert.equal(afterFailure.ok, false);
  assert.notEqual(afterFailure.checkedAt, firstCheckAt);
  assert.equal(afterFailure.lastSuccessfulCheckAt, firstCheckAt);

  // The search index keeps regenerating (and its own generatedAt keeps
  // moving) even during the outage, but lastSuccessfulCheckAt in that same
  // file must not follow it forward.
  const indexAfterFailure = await readJson(path.join(root, 'docs/search-index/nlrb.json'));
  assert.equal(indexAfterFailure.lastSuccessfulCheckAt, firstCheckAt);
  assert.notEqual(indexAfterFailure.generatedAt, indexAfterBootstrap.generatedAt);
});
