import { toCsv } from './csv.js';
import { BRAND, escapeHtml, emailShell, dashboardButtonHtml, recordsTableHtml, base64, sendViaResend, formatFromAddress } from './emailTheme.js';

const CSV_COLUMNS = [
  { header: 'Case Name', key: 'caseName' },
  { header: 'Case Number', key: 'caseNumber' },
  { header: 'Date Filed', key: 'dateFiled' },
  { header: 'Case Type', key: 'caseType' },
  { header: 'Status', key: 'status' },
  { header: 'Location', key: 'location' },
  { header: 'Region', key: 'region' },
  { header: 'Link', key: 'url' },
  { header: 'Source', key: 'sourceLabel' },
];

function buildNewFilingsHtml(groups, dashboardUrl) {
  const totalNew = groups.reduce((sum, g) => sum + g.records.length, 0);
  const sourceNames = groups.map((g) => g.sourceLabel).join(', ');

  const sections = groups
    .map(
      (g) => `
      <div style="margin-bottom:24px;">
        <h2 style="margin:0 0 6px;font-size:16px;font-weight:600;color:${BRAND.text};">${escapeHtml(g.sourceLabel)} — ${g.records.length} new filing${g.records.length === 1 ? '' : 's'}</h2>
        ${g.sourceUrl ? `<p style="margin:0 0 12px;font-size:13px;"><a href="${escapeHtml(g.sourceUrl)}" style="color:${BRAND.accent};text-decoration:none;">View source report on ${escapeHtml(g.sourceLabel)} &rarr;</a></p>` : ''}
        ${recordsTableHtml(g.records)}
      </div>`
    )
    .join('');

  const inner = `
    <p style="margin:0 0 20px;font-size:14px;color:${BRAND.textMuted};">${totalNew} new filing${totalNew === 1 ? '' : 's'} across ${escapeHtml(sourceNames)}</p>
    ${dashboardButtonHtml(dashboardUrl)}
    ${sections}`;

  return emailShell(inner, groups.map((g) => g.sourceLabel));
}

/**
 * @param {{sourceId: string, sourceLabel: string, sourceUrl?: string, records: object[]}[]} groups
 */
export async function sendNewFilingsEmail(groups, env) {
  const { RESEND_API_KEY, NOTIFY_EMAIL_TO, NOTIFY_EMAIL_FROM, DASHBOARD_URL } = env;
  if (!RESEND_API_KEY || !NOTIFY_EMAIL_TO || !NOTIFY_EMAIL_FROM) {
    throw new Error(
      'Missing RESEND_API_KEY, NOTIFY_EMAIL_TO, or NOTIFY_EMAIL_FROM environment variables'
    );
  }

  const totalNew = groups.reduce((sum, g) => sum + g.records.length, 0);
  const sourceNames = groups.map((g) => g.sourceLabel).join(', ');
  const date = new Date().toISOString().slice(0, 10);

  const allRecords = groups.flatMap((g) =>
    g.records.map((r) => ({ ...r, sourceLabel: g.sourceLabel }))
  );

  await sendViaResend({
    apiKey: RESEND_API_KEY,
    from: formatFromAddress(NOTIFY_EMAIL_FROM, 'NLRB Filings'),
    to: NOTIFY_EMAIL_TO,
    subject: `${totalNew} new filing${totalNew === 1 ? '' : 's'} — ${sourceNames}`,
    html: buildNewFilingsHtml(groups, DASHBOARD_URL),
    attachments: [
      {
        filename: `new-filings-${date}.csv`,
        content: base64(toCsv(CSV_COLUMNS, allRecords)),
      },
    ],
  });
}

export async function sendFailureEmail(failures, env) {
  const { RESEND_API_KEY, NOTIFY_EMAIL_TO, NOTIFY_EMAIL_FROM, DASHBOARD_URL } = env;
  if (!RESEND_API_KEY || !NOTIFY_EMAIL_TO || !NOTIFY_EMAIL_FROM) {
    // Nothing we can do — surface loudly in logs so the Actions run itself fails visibly.
    console.error('Cannot send failure email: missing RESEND_API_KEY/NOTIFY_EMAIL_TO/NOTIFY_EMAIL_FROM');
    return;
  }

  const inner = `
    <p style="margin:0 0 4px;font-size:15px;font-weight:600;color:${BRAND.accent};">Fetch failed</p>
    <p style="margin:0 0 16px;font-size:14px;color:${BRAND.text};">
      The filings monitor failed to check ${failures.length} source${failures.length === 1 ? '' : 's'} during this run.
      No archive or ledger data was changed for the affected source${failures.length === 1 ? '' : 's'}, so nothing was lost.
    </p>
    <ul style="margin:0 0 20px;padding-left:20px;font-size:14px;color:${BRAND.text};">
      ${failures.map((f) => `<li style="margin-bottom:6px;"><strong>${escapeHtml(f.sourceLabel)}</strong>: ${escapeHtml(f.error)}</li>`).join('')}
    </ul>
    ${dashboardButtonHtml(DASHBOARD_URL)}`;

  await sendViaResend({
    apiKey: RESEND_API_KEY,
    from: formatFromAddress(NOTIFY_EMAIL_FROM, 'NLRB Filings'),
    to: NOTIFY_EMAIL_TO,
    subject: `Filings monitor: fetch failed (${failures.map((f) => f.sourceLabel).join(', ')})`,
    html: emailShell(inner, failures.map((f) => f.sourceLabel)),
  });
}
