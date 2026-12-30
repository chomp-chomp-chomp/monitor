import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, cp, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const repoRoot = path.resolve(new URL('..', import.meta.url).pathname);

/**
 * Simulates the exact scenario that caused a real incident: two runs both
 * start from the same base, run A pushes first, run B's push is then
 * rejected. Verifies the reconcile script (invoked the same way the
 * workflow invokes it) produces a result with no data loss: the union of
 * both runs' ledger/archive entries, and run B's own pending-queue intent
 * preserved rather than reverted to run A's.
 */
test('reconcile script merges a genuine push conflict without losing either run\'s data', async () => {
  const bare = await mkdtemp(path.join(tmpdir(), 'reconcile-bare-'));
  const runA = await mkdtemp(path.join(tmpdir(), 'reconcile-runA-'));
  const runB = await mkdtemp(path.join(tmpdir(), 'reconcile-runB-'));

  try {
    git(bare, ['init', '--bare', '-b', 'main']);

    // A shared base checkout that seeds the bare repo with the actual
    // scripts/src this reconcile script needs (copied, not git-cloned, to
    // sidestep shallow-clone quirks of the real repo's own checkout — the
    // test is about the reconcile logic, not repo history).
    const seed = await mkdtemp(path.join(tmpdir(), 'reconcile-seed-'));
    await cp(path.join(repoRoot, 'scripts'), path.join(seed, 'scripts'), { recursive: true });
    await cp(path.join(repoRoot, 'src'), path.join(seed, 'src'), { recursive: true });
    await symlink(path.join(repoRoot, 'node_modules'), path.join(seed, 'node_modules'), 'dir');
    git(seed, ['init', '-b', 'main']);
    git(seed, ['remote', 'add', 'origin', bare]);
    await mkdir(path.join(seed, 'data/seen'), { recursive: true });
    await mkdir(path.join(seed, 'data/archive/nlrb'), { recursive: true });
    await mkdir(path.join(seed, 'data/broadcast'), { recursive: true });
    await writeFile(path.join(seed, 'data/seen/nlrb.json'), JSON.stringify({ caseNumbers: { base: '2026-01-01T00:00:00Z' } }));
    await writeFile(path.join(seed, 'data/archive/nlrb/2026-01-01.json'), JSON.stringify([
      { source: 'nlrb', sourceLabel: 'NLRB', caseName: 'Base Co', caseNumber: 'base', caseType: 'CA', dateFiled: '01/01/2026', status: 'Open', location: 'X', region: 'R', url: 'https://example.test/case/base', archivedAt: '2026-01-01T00:00:00Z' },
    ]));
    await writeFile(path.join(seed, 'data/broadcast/nlrb-pending.json'), JSON.stringify([]));
    git(seed, ['add', '-A']);
    git(seed, ['config', 'user.email', 'bot@example.test']);
    git(seed, ['config', 'user.name', 'bot']);
    git(seed, ['commit', '-m', 'seed base state']);
    git(seed, ['push', 'origin', 'main']);

    // Both runs start from this identical base.
    git(runA, ['clone', bare, '.']);
    git(runB, ['clone', bare, '.']);
    for (const dir of [runA, runB]) {
      git(dir, ['config', 'user.email', 'bot@example.test']);
      git(dir, ['config', 'user.name', 'bot']);
    }

    // Run A: finds case "alpha", archives it, pushes successfully first.
    const seenA = await readJson(path.join(runA, 'data/seen/nlrb.json'));
    seenA.caseNumbers.alpha = '2026-01-02T00:00:00Z';
    await writeFile(path.join(runA, 'data/seen/nlrb.json'), JSON.stringify(seenA));
    const archiveA = await readJson(path.join(runA, 'data/archive/nlrb/2026-01-01.json'));
    archiveA.push({ source: 'nlrb', sourceLabel: 'NLRB', caseName: 'Alpha Co', caseNumber: 'alpha', caseType: 'CA', dateFiled: '01/02/2026', status: 'Open', location: 'X', region: 'R', url: 'https://example.test/case/alpha', archivedAt: '2026-01-02T00:00:00Z' });
    await writeFile(path.join(runA, 'data/archive/nlrb/2026-01-01.json'), JSON.stringify(archiveA));
    git(runA, ['add', '-A']);
    git(runA, ['commit', '-m', 'Run A: found alpha']);
    git(runA, ['push', 'origin', 'main']);

    // Run B: independently finds a DIFFERENT case "beta", and successfully
    // sent a broadcast this run (clearing its pending queue) — all computed
    // against the same stale base, before learning about run A's push.
    const seenB = await readJson(path.join(runB, 'data/seen/nlrb.json'));
    seenB.caseNumbers.beta = '2026-01-02T00:05:00Z';
    await writeFile(path.join(runB, 'data/seen/nlrb.json'), JSON.stringify(seenB));
    const archiveB = await readJson(path.join(runB, 'data/archive/nlrb/2026-01-01.json'));
    archiveB.push({ source: 'nlrb', sourceLabel: 'NLRB', caseName: 'Beta Co', caseNumber: 'beta', caseType: 'RC', dateFiled: '01/02/2026', status: 'Open', location: 'Y', region: 'R', url: 'https://example.test/case/beta', archivedAt: '2026-01-02T00:05:00Z' });
    await writeFile(path.join(runB, 'data/archive/nlrb/2026-01-01.json'), JSON.stringify(archiveB));
    // This run's pending queue is now empty (it just successfully sent).
    await writeFile(path.join(runB, 'data/broadcast/nlrb-pending.json'), JSON.stringify([]));
    await mkdir(path.join(runB, 'docs'), { recursive: true });
    await writeFile(path.join(runB, 'docs/index.html'), '<html>run B dashboard</html>');
    git(runB, ['add', '-A']);
    git(runB, ['commit', '-m', 'Run B: found beta, sent broadcast']);

    const pushResult = (() => {
      try {
        git(runB, ['push', 'origin', 'main']);
        return 'ok';
      } catch (err) {
        return 'rejected';
      }
    })();
    assert.equal(pushResult, 'rejected', 'run B\'s push should be rejected — run A already landed');

    // Exactly what the workflow does on rejection.
    git(runB, ['fetch', 'origin', 'main']);
    git(runB, ['reset', '--soft', 'origin/main']);
    execFileSync(process.execPath, ['scripts/reconcile-push-conflict.mjs'], { cwd: runB, encoding: 'utf8' });
    git(runB, ['add', 'data/', 'docs/']);
    git(runB, ['commit', '-m', 'Update filings data (reconciled)']);
    git(runB, ['push', 'origin', 'main']);

    // Verify: origin now has BOTH alpha and beta, nothing lost.
    const finalCheckout = await mkdtemp(path.join(tmpdir(), 'reconcile-verify-'));
    git(finalCheckout, ['clone', bare, '.']);
    const finalSeen = await readJson(path.join(finalCheckout, 'data/seen/nlrb.json'));
    assert.ok('alpha' in finalSeen.caseNumbers, 'run A\'s ledger entry must survive the merge');
    assert.ok('beta' in finalSeen.caseNumbers, 'run B\'s ledger entry must survive the merge');
    assert.ok('base' in finalSeen.caseNumbers);

    const finalArchive = await readJson(path.join(finalCheckout, 'data/archive/nlrb/2026-01-01.json'));
    const finalCaseNumbers = finalArchive.map((r) => r.caseNumber).sort();
    assert.deepEqual(finalCaseNumbers, ['alpha', 'base', 'beta']);

    const finalPending = await readJson(path.join(finalCheckout, 'data/broadcast/nlrb-pending.json'));
    assert.deepEqual(finalPending, [], 'run B\'s cleared pending queue must not be reverted');

    await rm(seed, { recursive: true, force: true });
    await rm(finalCheckout, { recursive: true, force: true });
  } finally {
    await rm(bare, { recursive: true, force: true });
    await rm(runA, { recursive: true, force: true });
    await rm(runB, { recursive: true, force: true });
  }
});

/**
 * Regression test for a real incident: `git reset --soft` only moves HEAD,
 * so the index still matches the stale run's own checkout. Any file origin
 * gained in between (e.g. a new source file from an unrelated merged PR)
 * then looks like a staged deletion once HEAD moves past it - and since
 * the workflow only ever re-stages data/+docs/, that deletion rode along
 * into the next commit, silently reverting a merged PR's source files on
 * main. Verifies the fix: explicitly restoring everything outside
 * data/+docs/ from origin before reconciling.
 */
test('a new non-data/docs file merged by another PR survives a stale run\'s reconcile', async () => {
  const bare = await mkdtemp(path.join(tmpdir(), 'reconcile-bare-'));
  const runA = await mkdtemp(path.join(tmpdir(), 'reconcile-runA-'));
  const runB = await mkdtemp(path.join(tmpdir(), 'reconcile-runB-'));

  try {
    git(bare, ['init', '--bare', '-b', 'main']);

    const seed = await mkdtemp(path.join(tmpdir(), 'reconcile-seed-'));
    await cp(path.join(repoRoot, 'scripts'), path.join(seed, 'scripts'), { recursive: true });
    await cp(path.join(repoRoot, 'src'), path.join(seed, 'src'), { recursive: true });
    await symlink(path.join(repoRoot, 'node_modules'), path.join(seed, 'node_modules'), 'dir');
    git(seed, ['init', '-b', 'main']);
    git(seed, ['remote', 'add', 'origin', bare]);
    await mkdir(path.join(seed, 'data/seen'), { recursive: true });
    await mkdir(path.join(seed, 'data/archive/nlrb'), { recursive: true });
    await writeFile(path.join(seed, 'data/seen/nlrb.json'), JSON.stringify({ caseNumbers: {} }));
    await writeFile(path.join(seed, 'data/archive/nlrb/2026-01-01.json'), JSON.stringify([]));
    git(seed, ['add', '-A']);
    git(seed, ['config', 'user.email', 'bot@example.test']);
    git(seed, ['config', 'user.name', 'bot']);
    git(seed, ['commit', '-m', 'seed base state']);
    git(seed, ['push', 'origin', 'main']);

    // Both runs start from this identical base - neither has seen
    // src/sources/new-source.js yet, since it doesn't exist here.
    git(runA, ['clone', bare, '.']);
    git(runB, ['clone', bare, '.']);
    for (const dir of [runA, runB]) {
      git(dir, ['config', 'user.email', 'bot@example.test']);
      git(dir, ['config', 'user.name', 'bot']);
    }

    // "Run A" stands in for an unrelated PR merge: adds a new source file,
    // touches no data/docs, pushes first.
    await writeFile(path.join(runA, 'src/sources/new-source.js'), 'export const id = "new-source";\n');
    git(runA, ['add', '-A']);
    git(runA, ['commit', '-m', 'Merge a new source (unrelated PR)']);
    git(runA, ['push', 'origin', 'main']);

    // Run B: a stale monitor run, checked out before that merge, finds its
    // own new case and tries to push its data update.
    const seenB = await readJson(path.join(runB, 'data/seen/nlrb.json'));
    seenB.caseNumbers.gamma = '2026-01-02T00:00:00Z';
    await writeFile(path.join(runB, 'data/seen/nlrb.json'), JSON.stringify(seenB));
    git(runB, ['add', '-A']);
    git(runB, ['commit', '-m', 'Run B: found gamma']);

    const pushResult = (() => {
      try {
        git(runB, ['push', 'origin', 'main']);
        return 'ok';
      } catch {
        return 'rejected';
      }
    })();
    assert.equal(pushResult, 'rejected');

    // Exactly what the (fixed) workflow does on rejection.
    git(runB, ['fetch', 'origin', 'main']);
    git(runB, ['reset', '--soft', 'origin/main']);
    git(runB, ['checkout', 'origin/main', '--', '.', ':!data', ':!docs']);
    execFileSync(process.execPath, ['scripts/reconcile-push-conflict.mjs'], { cwd: runB, encoding: 'utf8' });
    git(runB, ['add', 'data/', 'docs/']);
    git(runB, ['commit', '-m', 'Update filings data (reconciled)']);
    git(runB, ['push', 'origin', 'main']);

    const finalCheckout = await mkdtemp(path.join(tmpdir(), 'reconcile-verify-'));
    git(finalCheckout, ['clone', bare, '.']);
    const newSourceContent = await readFile(path.join(finalCheckout, 'src/sources/new-source.js'), 'utf8');
    assert.match(newSourceContent, /new-source/, 'the other PR\'s new file must survive, not be silently deleted');
    const finalSeen = await readJson(path.join(finalCheckout, 'data/seen/nlrb.json'));
    assert.ok('gamma' in finalSeen.caseNumbers, 'run B\'s own ledger entry must also survive');

    await rm(seed, { recursive: true, force: true });
    await rm(finalCheckout, { recursive: true, force: true });
  } finally {
    await rm(bare, { recursive: true, force: true });
    await rm(runA, { recursive: true, force: true });
    await rm(runB, { recursive: true, force: true });
  }
});
