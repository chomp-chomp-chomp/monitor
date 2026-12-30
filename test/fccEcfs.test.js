import assert from 'node:assert/strict';
import { test } from 'node:test';

const sampleFiling = (overrides = {}) => ({
  id_submission: '1000000000001',
  date_received: '2026-12-29T17:00:00.000Z',
  submissiontype: { short: 'ORDER', type: 'ORDER', description: 'ORDER' },
  filingstatus: { description: 'DISSEMINATED' },
  filers: [{ name: 'Enforcement Bureau' }],
  bureaus: [{ code: 'EB', name: 'Enforcement Bureau' }],
  proceedings: [{ name: '26-248', description: 'Acme Corp v. Example Co.' }],
  ...overrides,
});

function withMockedFetch(handler, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return handler(new URL(String(url)));
  };
  return fn(calls).finally(() => {
    globalThis.fetch = original;
  });
}

function jsonPage(filings) {
  return new Response(JSON.stringify({ filing: filings }), { status: 200 });
}

test('maps a filing to the shared record shape, preferring the proceeding description as case name', async () => {
  await withMockedFetch(
    (url) => {
      assert.equal(url.hostname, 'publicapi.fcc.gov');
      assert.equal(url.searchParams.get('api_key'), 'DEMO_KEY');
      return jsonPage([sampleFiling()]);
    },
    async () => {
      const { fetchFilings } = await import('../src/sources/fcc-ecfs.js?t=' + Date.now());
      const rows = await fetchFilings({ seenCaseNumbers: new Set() });
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0], {
        source: 'fcc-ecfs',
        sourceLabel: 'FCC ECFS',
        caseName: 'Acme Corp v. Example Co.',
        caseNumber: '1000000000001',
        dateFiled: '12/29/2026',
        caseType: 'ORDER',
        status: 'DISSEMINATED',
        location: 'Enforcement Bureau',
        region: 'Enforcement Bureau',
        url: 'https://www.fcc.gov/ecfs/search/search-filings/filing/1000000000001',
      });
    }
  );
});

test('falls back to the filer name when a filing has no proceeding description', async () => {
  await withMockedFetch(
    () => jsonPage([sampleFiling({ proceedings: [{ name: '02-278', description: '' }] })]),
    async () => {
      const { fetchFilings } = await import('../src/sources/fcc-ecfs.js?t=' + Date.now());
      const rows = await fetchFilings({ seenCaseNumbers: new Set() });
      assert.equal(rows[0].caseName, 'Enforcement Bureau');
    }
  );
});

test('uses FCC_ECFS_API_KEY over the DEMO_KEY default when set', async () => {
  process.env.FCC_ECFS_API_KEY = 'real-key-123';
  try {
    await withMockedFetch(
      (url) => {
        assert.equal(url.searchParams.get('api_key'), 'real-key-123');
        return jsonPage([]);
      },
      async () => {
        const { fetchFilings } = await import('../src/sources/fcc-ecfs.js?t=' + Date.now());
        await fetchFilings({ seenCaseNumbers: new Set() });
      }
    );
  } finally {
    delete process.env.FCC_ECFS_API_KEY;
  }
});

test('scopes to a single docket via FCC_ECFS_PROCEEDINGS, unset by default', async () => {
  process.env.FCC_ECFS_PROCEEDINGS = '26-248';
  try {
    await withMockedFetch(
      (url) => {
        assert.equal(url.searchParams.get('proceedings_name'), '26-248');
        return jsonPage([]);
      },
      async () => {
        const { fetchFilings } = await import('../src/sources/fcc-ecfs.js?t=' + Date.now());
        await fetchFilings({ seenCaseNumbers: new Set() });
      }
    );
  } finally {
    delete process.env.FCC_ECFS_PROCEEDINGS;
  }

  await withMockedFetch(
    (url) => {
      assert.equal(url.searchParams.get('proceedings_name'), null);
      return jsonPage([]);
    },
    async () => {
      const { fetchFilings } = await import('../src/sources/fcc-ecfs.js?t=' + Date.now());
      await fetchFilings({ seenCaseNumbers: new Set() });
    }
  );
});

test('paginates via offset, stopping once a page is caught up to seenCaseNumbers', async () => {
  // Full-size (50-item) pages, so the stop condition under test is "caught
  // up to seenCaseNumbers", not the separate short-page end-of-results
  // heuristic covered by the next test.
  const filler = (prefix, count) =>
    Array.from({ length: count }, (_, i) => sampleFiling({ id_submission: `${prefix}${i}` }));
  const page1Filler = filler('page1-', 49);
  const pages = [
    [sampleFiling({ id_submission: 'new-1' }), ...filler('page0-', 49)], // all new - must fetch another page
    [sampleFiling({ id_submission: '1' }), ...page1Filler], // every id here is already seen - should stop
  ];
  // Every id in page 2 (including its filler) is pre-seeded as seen, so
  // hasNewOnThisPage is genuinely false for that page - not an artifact of
  // unseen filler items.
  const seen = new Set(['1', ...page1Filler.map((f) => f.id_submission)]);
  let callCount = 0;
  await withMockedFetch(
    (url) => {
      assert.equal(url.searchParams.get('offset'), String(callCount * 50));
      const page = pages[callCount];
      callCount += 1;
      return jsonPage(page ?? []);
    },
    async () => {
      const { fetchFilings } = await import('../src/sources/fcc-ecfs.js?t=' + Date.now());
      const rows = await fetchFilings({ seenCaseNumbers: seen });
      assert.equal(rows.length, 100); // both pages included, even though page 2 was all already-seen
      assert.ok(rows.some((r) => r.caseNumber === 'new-1'));
      assert.ok(rows.some((r) => r.caseNumber === '1'));
      assert.equal(callCount, 2); // did not fetch a third page
    }
  );
});

test('stops after fewer than a full page (reached the end of results)', async () => {
  let callCount = 0;
  await withMockedFetch(
    () => {
      callCount += 1;
      return jsonPage([sampleFiling({ id_submission: '1' })]); // 1 < page size of 50
    },
    async () => {
      const { fetchFilings } = await import('../src/sources/fcc-ecfs.js?t=' + Date.now());
      const rows = await fetchFilings({ seenCaseNumbers: new Set() });
      assert.equal(rows.length, 1);
      assert.equal(callCount, 1);
    }
  );
});

test('FCC_ECFS_BUREAU keeps only matching filings (by name or code), unset by default', async () => {
  process.env.FCC_ECFS_BUREAU = 'Enforcement Bureau';
  try {
    await withMockedFetch(
      () =>
        jsonPage([
          sampleFiling({ id_submission: 'eb-by-name', bureaus: [{ code: 'EB', name: 'Enforcement Bureau' }] }),
          sampleFiling({ id_submission: 'wcb', bureaus: [{ code: 'WCB', name: 'Wireline Competition Bureau' }] }),
          sampleFiling({ id_submission: 'no-bureau', bureaus: [] }),
          sampleFiling({
            id_submission: 'eb-secondary',
            bureaus: [
              { code: 'WCB', name: 'Wireline Competition Bureau' },
              { code: 'EB', name: 'Enforcement Bureau' },
            ],
          }),
        ]),
      async () => {
        const { fetchFilings } = await import('../src/sources/fcc-ecfs.js?t=' + Date.now());
        const rows = await fetchFilings({ seenCaseNumbers: new Set() });
        assert.deepEqual(
          rows.map((r) => r.caseNumber).sort(),
          ['eb-by-name', 'eb-secondary']
        );
      }
    );
  } finally {
    delete process.env.FCC_ECFS_BUREAU;
  }

  // Unset: nothing is filtered out.
  await withMockedFetch(
    () =>
      jsonPage([
        sampleFiling({ id_submission: 'eb', bureaus: [{ code: 'EB', name: 'Enforcement Bureau' }] }),
        sampleFiling({ id_submission: 'wcb', bureaus: [{ code: 'WCB', name: 'Wireline Competition Bureau' }] }),
      ]),
    async () => {
      const { fetchFilings } = await import('../src/sources/fcc-ecfs.js?t=' + Date.now());
      const rows = await fetchFilings({ seenCaseNumbers: new Set() });
      assert.equal(rows.length, 2);
    }
  );
});

test('bureau-filtered pagination: a page with zero matches does not look like "caught up" and keeps scanning', async () => {
  // Page 0: no EB matches at all - can't tell from this alone whether
  // we're caught up, so it must fall through to the next page rather
  // than stopping (there is no working server-side filter, so "zero
  // matches on this page" says nothing about pages further back).
  const pages = [
    Array.from({ length: 50 }, (_, i) =>
      sampleFiling({ id_submission: `noise-${i}`, bureaus: [{ code: 'WCB', name: 'Wireline Competition Bureau' }] })
    ),
    [
      sampleFiling({ id_submission: 'eb-new', bureaus: [{ code: 'EB', name: 'Enforcement Bureau' }] }),
      ...Array.from({ length: 49 }, (_, i) =>
        sampleFiling({ id_submission: `noise2-${i}`, bureaus: [{ code: 'WCB', name: 'Wireline Competition Bureau' }] })
      ),
    ],
  ];
  process.env.FCC_ECFS_BUREAU = 'Enforcement Bureau';
  let callCount = 0;
  try {
    await withMockedFetch(
      () => {
        const page = pages[callCount];
        callCount += 1;
        return jsonPage(page ?? []);
      },
      async () => {
        const { fetchFilings } = await import('../src/sources/fcc-ecfs.js?t=' + Date.now());
        const rows = await fetchFilings({ seenCaseNumbers: new Set(['eb-new']) });
        assert.deepEqual(rows.map((r) => r.caseNumber), ['eb-new']);
        // page 0 has zero matches, so it can't tell us anything about being
        // "caught up" - it must fall through and fetch page 1. There, the
        // one match ('eb-new') is already seen, so it correctly stops
        // without needing a third fetch. If the zero-match guard were
        // missing, page 0 would have looked like "nothing new" and the
        // loop would have stopped after just one fetch, silently missing
        // the real match on page 1.
        assert.equal(callCount, 2);
      }
    );
  } finally {
    delete process.env.FCC_ECFS_BUREAU;
  }
});

test('surfaces an API error response as a thrown error rather than silently returning nothing', async () => {
  await withMockedFetch(
    () => new Response(JSON.stringify({ error: { code: 'API_KEY_UNAUTHORIZED', message: 'bad key' } }), { status: 200 }),
    async () => {
      const { fetchFilings } = await import('../src/sources/fcc-ecfs.js?t=' + Date.now());
      await assert.rejects(() => fetchFilings({ seenCaseNumbers: new Set() }), /API_KEY_UNAUTHORIZED/);
    }
  );
});

test('surfaces a non-OK HTTP response as a thrown error', async () => {
  await withMockedFetch(
    () => new Response('rate limited', { status: 429 }),
    async () => {
      const { fetchFilings } = await import('../src/sources/fcc-ecfs.js?t=' + Date.now());
      await assert.rejects(() => fetchFilings({ seenCaseNumbers: new Set() }), /HTTP 429/);
    }
  );
});
