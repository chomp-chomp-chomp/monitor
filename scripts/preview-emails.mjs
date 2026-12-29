// Renders every outbound email template in this project with sample data,
// without sending anything, by intercepting the Resend API calls each
// module makes and capturing the HTML it would have sent. Writes one HTML
// file per email to the given output directory (default: ./email-previews).
//
// Usage: node scripts/preview-emails.mjs [outDir]

import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const outDir = path.resolve(process.argv[2] || 'email-previews');
await mkdir(outDir, { recursive: true });

const sampleRecords = [
  {
    source: 'nlrb',
    sourceLabel: 'NLRB',
    caseName: 'Acme Manufacturing, Inc.',
    caseNumber: '14-CA-399001',
    dateFiled: '12/27/2026',
    caseType: 'CA',
    status: 'Open',
    location: 'Kansas City, KS',
    region: 'Region 14, St. Louis, Missouri',
    url: 'https://www.nlrb.gov/case/14-CA-399001',
    archivedAt: '2026-12-28T20:00:00.000Z',
  },
  {
    source: 'nlrb',
    sourceLabel: 'NLRB',
    caseName: 'Teamsters Local Union No. 174',
    caseNumber: '19-CB-402104',
    dateFiled: '12/28/2026',
    caseType: 'CB',
    status: 'Open',
    location: 'Tukwila, WA',
    region: 'Region 19, Seattle, Washington',
    url: 'https://www.nlrb.gov/case/19-CB-402104',
    archivedAt: '2026-12-28T20:02:21.000Z',
  },
];

async function withCapturedFetch(matchHost, fn) {
  const original = globalThis.fetch;
  const captured = {};
  globalThis.fetch = async (url, options) => {
    const target = new URL(url);
    if (target.hostname === matchHost) {
      const body = JSON.parse(options.body);
      captured.html = body.html;
      captured.subject = body.subject;
      return Response.json({ id: 'preview-fake-id' });
    }
    throw new Error('Unexpected fetch during preview: ' + target);
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
  return captured;
}

async function save(name, html) {
  await writeFile(path.join(outDir, `${name}.html`), html, 'utf8');
  console.log(`wrote ${path.join(outDir, name + '.html')}`);
}

// --- Personal "new filings" email ---
{
  const { sendNewFilingsEmail } = await import('../src/core/email.js');
  const result = await withCapturedFetch('api.resend.com', () =>
    sendNewFilingsEmail(
      [{ sourceId: 'nlrb', sourceLabel: 'NLRB', sourceUrl: 'https://www.nlrb.gov', records: sampleRecords }],
      {
        RESEND_API_KEY: 'preview',
        NOTIFY_EMAIL_FROM: 'filings@chom.ps',
        NOTIFY_EMAIL_TO: 'you@example.test',
        DASHBOARD_URL: 'https://chom.ps/filings/nlrb/',
      }
    )
  );
  await save('personal-new-filings', result.html);
}

// --- Personal failure email ---
{
  const { sendFailureEmail } = await import('../src/core/email.js');
  const result = await withCapturedFetch('api.resend.com', () =>
    sendFailureEmail(
      [{ sourceId: 'nlrb', sourceLabel: 'NLRB', error: 'Could not locate the filings table on the NLRB recent-filings page.' }],
      { RESEND_API_KEY: 'preview', NOTIFY_EMAIL_FROM: 'filings@chom.ps', NOTIFY_EMAIL_TO: 'you@example.test' }
    )
  );
  await save('personal-failure', result.html);
}

// --- Subscriber broadcast email ---
{
  const { sendBroadcast } = await import('../src/core/broadcast.js');
  const result = await withCapturedFetch('api.resend.com', () =>
    sendBroadcast(sampleRecords, {
      RESEND_BROADCAST_API_KEY: 'preview',
      RESEND_BROADCAST_SEGMENT_ID: 'preview-segment',
      RESEND_BROADCAST_FROM: 'filings@chom.ps',
      DASHBOARD_URL: 'https://chom.ps/filings/nlrb/',
    })
  );
  await save('broadcast', result.html);
}

// --- Signup flow: owner approval-request + subscriber confirm ---
{
  const worker = (await import('../worker/signup/src/index.mjs')).default;
  const env = {
    WORKER_BASE_URL: 'https://nlrb-signup.logjam.workers.dev',
    ALLOWED_ORIGIN: 'https://chom.ps',
    OWNER_EMAIL: 'filings@chom.ps',
    DASHBOARD_URL: 'https://chom.ps/filings/nlrb/',
    RESEND_SEGMENT_ID: 'preview-segment',
    RESEND_API_KEY: 'preview',
    APPROVAL_SECRET: 'preview-secret-not-real',
  };

  const ownerCapture = await withCapturedFetch('api.resend.com', () =>
    worker.fetch(
      new Request('https://nlrb-signup.logjam.workers.dev/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Jordan Example', email: 'jordan@example.test' }),
      }),
      env
    )
  );
  await save('signup-owner-approval-request', ownerCapture.html);

  const approveMatch = ownerCapture.html.match(/href="([^"]*\/approve\?token=[^"]+)"/);
  const approveUrl = approveMatch[1].replace(/&amp;/g, '&');

  const confirmCapture = await withCapturedFetch('api.resend.com', () => worker.fetch(new Request(approveUrl), env));
  await save('signup-subscriber-confirm', confirmCapture.html);
}

console.log(`\nDone. Open the files in ${outDir} in a browser to see each one.`);
