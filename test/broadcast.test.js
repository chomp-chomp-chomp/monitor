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
 * (api.resend.com/emails), and the broadcast create+send calls
 * (api.resend.com/broadcasts, .../broadcasts/:id/send). Nothing real is
 * ever sent.
 */
function makeRunner(root) {
  return (pages, { broadcastEnabled = 'false', dryRun = 'false', failCreate = false, failSend = false } = {}) => {
    const script = `
      import { writeFile, appendFile } from 'node:fs/promises';
      const pages = ${JSON.stringify(pages.map(cards))};
      const failCreate = ${JSON.stringify(Boolean(failCreate))};
      const failSend = ${JSON.stringify(Boolean(failSend))};
      globalThis.fetch = async (url, options) => {
        const target = new URL(url);
        if (target.hostname === 'www.nlrb.gov') {
          return new Response(pages[Number(target.searchParams.get('page'))] ?? '');
        }
        if (target.hostname === 'api.resend.com') {
          if (target.pathname === '/emails') {
            await writeFile('email.json', options.body);
            return Response.json({ id: 'fake-email' });
          }
          if (target.pathname === '/broadcasts') {
            await writeFile('broadcast-create.json', options.body);
            if (failCreate) return new Response('mock create failure', { status: 500 });
            return Response.json({ id: 'fake-broadcast-id' });
          }
          if (target.pathname === '/broadcasts/fake-broadcast-id/send') {
            await appendFile('broadcast-send.log', 'sent\\n');
            if (failSend) return new Response('mock send failure', { status: 500 });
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
        RESEND_BROADCAST_AUDIENCE_ID: 'fake-audience-id',
      },
    });
  };
}

const pendingPath = (root) => path.join(root, 'data/broadcast/nlrb-pending.json');

test('broadcast is disabled by default, even with new filings and a fully configured audience/key', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'broadcast-test-'));
  try {
    const run = makeRunner(root);
    run([[1, 2]]); // bootstrap
    const result = run([[1, 2, 3]]); // one new filing, BROADCAST_ENABLED left at default 'false'
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /1 new filing/);
    assert.equal(await exists(path.join(root, 'broadcast-create.json')), false);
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
    assert.equal(await exists(path.join(root, 'broadcast-create.json')), false);

    const quietResult = run([[1, 2]], { broadcastEnabled: 'true' }); // nothing new
    assert.match(quietResult.stdout, /Nothing new/);
    assert.equal(await exists(path.join(root, 'broadcast-create.json')), false);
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

    const draft = JSON.parse(await readFile(path.join(root, 'broadcast-create.json'), 'utf8'));
    assert.equal(draft.audience_id, 'fake-audience-id');
    assert.equal(draft.from, 'from@example.test'); // falls back to NOTIFY_EMAIL_FROM
    assert.match(draft.subject, /2 new filings/);
    assert.ok(draft.html.includes('{{{RESEND_UNSUBSCRIBE_URL}}}'), 'broadcast HTML must include the unsubscribe merge tag');
    assert.ok(!draft.html.includes('to@example.test'), 'broadcast body must not contain the owner\'s notify address');
    assert.ok(!draft.html.includes('from@example.test'), 'broadcast body must not contain the owner\'s from address');
    assert.ok(!('attachments' in draft), 'broadcasts should not carry a CSV attachment');

    const sendLog = await readFile(path.join(root, 'broadcast-send.log'), 'utf8');
    assert.equal(sendLog.trim().split('\n').length, 1); // sent exactly once

    assert.deepEqual(await readJson(pendingPath(root)), []); // cleared (as an empty array), not left with stale entries

    const personalEmail = JSON.parse(await readFile(path.join(root, 'email.json'), 'utf8'));
    assert.match(personalEmail.subject, /^2 new filings/); // personal email unaffected by the broadcast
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
    assert.equal(await exists(path.join(root, 'broadcast-create.json')), false);
    assert.equal(await exists(path.join(root, 'broadcast-send.log')), false);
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

    const failedResult = run([[1, 2, 3]], { broadcastEnabled: 'true', failCreate: true });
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
    const draft = JSON.parse(await readFile(path.join(root, 'broadcast-create.json'), 'utf8'));
    assert.match(draft.html, /01-RC-3/);
    assert.equal(await exists(path.join(root, 'email.json')), false);
    assert.deepEqual(await readJson(pendingPath(root)), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
