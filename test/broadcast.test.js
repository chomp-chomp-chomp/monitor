import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const entry = new URL('../src/run.js', import.meta.url).href;

const cards = (numbers) =>
  numbers
    .map((n) => {
      const caseNumber = '01-RC-' + n;
      return (
        '<div class="rer-content"><div class="rer-head"><h3>Example</h3></div>' +
        '<div class="rer-style-row-1"><div class="rer-style-1"><b>Case Number</b>: ' +
        caseNumber +
        '</div><div class="rer-style-1"><b>Date Filed</b>: 01/01/2000</div></div></div>'
      );
    })
    .join('');

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const exists = async (file) => {
  try {
    await readFile(file);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
};

/**
 * Runs the real src/run.js in a subprocess against a tmpdir, intercepting
 * every outbound request: NLRB pages, personal/failure transactional email
 * (api.resend.com/emails), and the single create-and-send broadcast call
 * (api.resend.com/broadcasts with send:true). Nothing real is ever sent.
 */
function fccFiling(idSubmission) {
  return {
    id_submission: idSubmission,
    date_received: '2026-01-01T00:00:00.000Z',
    submissiontype: { short: 'ORDER' },
    filingstatus: { description: 'DISSEMINATED' },
    filers: [{ name: 'Enforcement Bureau' }],
    bureaus: [{ code: 'EB', name: 'Enforcement Bureau' }],
    proceedings: [{ name: '00-TEST', description: 'Test v. Example' }],
  };
}

function makeRunner(root) {
  return (pages, { broadcastEnabled = 'false', dryRun = 'false', failBroadcast = false, fccFilings = [], broadcastSources } = {}) => {
    const script = `
      import { writeFile } from 'node:fs/promises';
      const pages = ${JSON.stringify(pages.map(cards))};
      const failBroadcast = ${JSON.stringify(Boolean(failBroadcast))};
      const fccFilings = ${JSON.stringify(fccFilings)};
      globalThis.fetch = async (url, options) => {
        const target = new URL(url);
        if (target.hostname === 'www.nlrb.gov') {
          return new Response(pages[Number(target.searchParams.get('page'))] ?? '');
        }
        if (target.hostname === 'publicapi.fcc.gov') {
          // FCC source is registered alongside NLRB - quiet unless a test
          // explicitly supplies filings via fccFilings.
          return Response.json({ filing: fccFilings });
        }
        if (target.hostname === 'api.resend.com') {
          if (target.pathname === '/emails') {
            await writeFile('email.json', options.body);
            return Response.json({ id: 'fake-email' });
          }
          if (target.pathname === '/broadcasts') {
            await writeFile('broadcast.json', options.body);
            if (failBroadcast) return new Response('mock broadcast failure', { status: 500 });
            return Response.json({ id: 'fake-broadcast-id' });
          }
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
        BROADCAST_ENABLED: broadcastEnabled,
        BROADCAST_DRY_RUN: dryRun,
        RESEND_BROADCAST_API_KEY: 'fake-broadcast-key',
        RESEND_BROADCAST_SEGMENT_ID: 'fake-segment-id',
        ...(broadcastSources ? { BROADCAST_SOURCES: broadcastSources } : {}),
      },
    });
  };
}

const pendingPath = (root) => path.join(root, 'data/broadcast/nlrb-pending.json');

test('broadcast is disabled by default, even with new filings and a fully configured segment/key', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'broadcast-test-'));
  try {
    const run = makeRunner(root);
    run([[1, 2]]); // bootstrap
    const result = run([[1, 2, 3]]); // one new filing, BROADCAST_ENABLED left at default 'false'
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /1 new filing/);
    assert.equal(await exists(path.join(root, 'broadcast.json')), false);
    assert.equal(await exists(path.join(root, 'email.json')), true); // personal email unaffected
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('bootstrap and quiet runs never trigger a broadcast, even when enabled', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'broadcast-test-'));
  try {
    const run = makeRunner(root);
    const bootstrapResult = run([[1, 2]], { broadcastEnabled: 'true' });
    assert.match(bootstrapResult.stdout, /seeded 2 existing filings/);
    assert.equal(await exists(path.join(root, 'broadcast.json')), false);

    const quietResult = run([[1, 2]], { broadcastEnabled: 'true' }); // nothing new
    assert.match(quietResult.stdout, /Nothing new/);
    assert.equal(await exists(path.join(root, 'broadcast.json')), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('new filings produce a broadcast with the unsubscribe tag and no stray addresses, independent of personal email', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'broadcast-test-'));
  try {
    const run = makeRunner(root);
    run([[1, 2]]); // bootstrap, broadcast disabled

    const result = run([[1, 2, 3, 4]], { broadcastEnabled: 'true' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /broadcast: sent 2 filing/);

    const draft = JSON.parse(await readFile(path.join(root, 'broadcast.json'), 'utf8'));
    assert.equal(draft.segment_id, 'fake-segment-id');
    assert.equal(draft.send, true); // create-and-send in one call
    assert.equal(draft.from, 'NLRB Filings <from@example.test>'); // falls back to NOTIFY_EMAIL_FROM, display name overridden
    assert.match(draft.subject, /2 new filings/);
    assert.ok(draft.html.includes('{{{RESEND_UNSUBSCRIBE_URL}}}'), 'broadcast HTML must include the unsubscribe merge tag');
    assert.ok(!draft.html.includes('to@example.test'), 'broadcast body must not contain the owner\'s notify address');
    assert.ok(!draft.html.includes('from@example.test'), 'broadcast body must not contain the owner\'s from address');
    assert.ok(!('attachments' in draft), 'broadcasts should not carry a CSV attachment');

    assert.deepEqual(await readJson(pendingPath(root)), []); // cleared (as an empty array), not left with stale entries

    const personalEmail = JSON.parse(await readFile(path.join(root, 'email.json'), 'utf8'));
    assert.match(personalEmail.subject, /^2 new filings/); // personal email unaffected by the broadcast
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a new source (FCC ECFS) never broadcasts to the existing NLRB subscriber segment unless explicitly opted in', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'broadcast-test-'));
  try {
    const run = makeRunner(root);
    run([[1]], { fccFilings: [fccFiling('existing-1')] }); // bootstrap both sources (NLRB needs >=1 case to bootstrap cleanly)

    // FCC has a genuinely new filing, broadcast is enabled - but
    // BROADCAST_SOURCES defaults to NLRB only, so subscribers who opted
    // into "NLRB Filing Alerts" must not receive this.
    const result = run([[1]], { broadcastEnabled: 'true', fccFilings: [fccFiling('existing-1'), fccFiling('new-1')] });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /FCC ECFS.*1 new filing/s);
    assert.equal(await exists(path.join(root, 'broadcast.json')), false);

    // Explicitly opting FCC in does broadcast it.
    const optedInResult = run([[1]], {
      broadcastEnabled: 'true',
      broadcastSources: 'nlrb,fcc-ecfs',
      fccFilings: [fccFiling('existing-1'), fccFiling('new-1'), fccFiling('new-2')],
    });
    assert.equal(optedInResult.status, 0, optedInResult.stderr + optedInResult.stdout);
    assert.match(optedInResult.stdout, /FCC ECFS.*broadcast: sent 1 filing/s);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dry run makes no network call and leaves the pending queue untouched', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'broadcast-test-'));
  try {
    const run = makeRunner(root);
    run([[1, 2]]); // bootstrap

    const result = run([[1, 2, 3]], { broadcastEnabled: 'true', dryRun: 'true' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /DRY RUN/);
    assert.equal(await exists(path.join(root, 'broadcast.json')), false);
    assert.equal(await exists(pendingPath(root)), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a failed broadcast is queued for retry, fails the job, and does not affect personal email; a later run clears it', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'broadcast-test-'));
  try {
    const run = makeRunner(root);
    run([[1, 2]]); // bootstrap

    const failedResult = run([[1, 2, 3]], { broadcastEnabled: 'true', failBroadcast: true });
    assert.notEqual(failedResult.status, 0);
    assert.match(failedResult.stdout, /broadcast: FAILED/);
    const pendingAfterFailure = await readJson(pendingPath(root));
    assert.deepEqual(
      pendingAfterFailure.map((r) => r.caseNumber),
      ['01-RC-3']
    );
    const personalEmail = JSON.parse(await readFile(path.join(root, 'email.json'), 'utf8'));
    assert.match(personalEmail.subject, /^1 new filing/); // personal send still succeeded this run

    await rm(path.join(root, 'email.json'));
    const retryResult = run([[1, 2, 3]], { broadcastEnabled: 'true' }); // nothing new this time
    assert.equal(retryResult.status, 0, retryResult.stderr + retryResult.stdout);
    assert.match(retryResult.stdout, /Nothing new/); // no new personal email
    assert.match(retryResult.stdout, /broadcast: sent 1 filing/); // but the pending one still goes out
    const draft = JSON.parse(await readFile(path.join(root, 'broadcast.json'), 'utf8'));
    assert.match(draft.html, /01-RC-3/);
    assert.equal(await exists(path.join(root, 'email.json')), false);
    assert.deepEqual(await readJson(pendingPath(root)), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
