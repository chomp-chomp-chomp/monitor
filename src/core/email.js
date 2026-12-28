import { toCsv } from './csv.js';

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

// Mirrors chom.ps's brand: Inter + an email-safe fallback stack, and the
// site's accent red. Email clients vary wildly in CSS support, so this
// stays to inline styles and a light theme rather than trying to replicate
// the site's dark-mode variant.
const BRAND = {
  fontStack: "'Inter',-apple-system,'Segoe UI',Roboto,'Source Sans 3',Arial,sans-serif",
  accent: '#e73b42',
  text: '#353535',
  textMuted: '#7d7d7d',
  border: '#e0e0e0',
  bg: '#f5f5f5',
  panelBg: '#fdfdfd',
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * "Chomp X NLRB", "Chomp X SEC & NLRB", etc. — framed as a specific
 * collaboration/release rather than site-wide branding, so adding another
 * source later is just another "Chomp X ___".
 */
function titleLabelFor(sourceLabels) {
  const unique = Array.from(new Set(sourceLabels));
  return unique.length === 1 ? unique[0] : unique.join(' & ');
}

/**
 * Wraps inner content in the shared chom.ps-branded shell: a "Chomp × ___"
 * title, white panel, and a footer matching the site's.
 */
function emailShell(innerHtml, sourceLabels) {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
</head>
<body style="margin:0;padding:0;background-color:${BRAND.bg};font-family:${BRAND.fontStack};">
  <div style="max-width:600px;margin:0 auto;padding:24px 12px;">
    <div style="background-color:${BRAND.panelBg};border:1px solid ${BRAND.border};border-radius:12px;overflow:hidden;">
      <div style="padding:24px 28px 16px;text-align:center;border-bottom:1px solid ${BRAND.border};">
        <h1 style="margin:0 0 4px;font-size:20px;font-weight:600;color:${BRAND.text};">Chomp X ${escapeHtml(titleLabelFor(sourceLabels))}</h1>
        <p style="margin:0 0 2px;font-size:13px;color:${BRAND.text};">A Filings Monitor</p>
        <p style="margin:0;font-size:13px;color:${BRAND.textMuted};font-style:italic;">Baked by Chomp Editions</p>
      </div>
      <div style="padding:24px 28px;">
        ${innerHtml}
      </div>
      <div style="padding:18px 28px;border-top:1px solid ${BRAND.border};text-align:center;font-size:12px;color:${BRAND.textMuted};">
        <p style="margin:0 0 8px;">
          <a href="mailto:filings@chom.ps" style="color:${BRAND.accent};text-decoration:none;">filings@chom.ps</a>
        </p>
        <p style="margin:0;">&copy; ${new Date().getFullYear()} Chomp Chomp</p>
      </div>
    </div>
  </div>
</body>
</html>`;
}

function dashboardButtonHtml(dashboardUrl) {
  if (!dashboardUrl) return '';
  return `
    <p style="text-align:left;margin:0 0 20px;">
      <a href="${escapeHtml(dashboardUrl)}" style="display:inline-block;border:1px solid ${BRAND.accent};color:${BRAND.accent};text-decoration:none;font-weight:500;font-size:13px;padding:8px 16px;border-radius:6px;">View the dashboard &rarr;</a>
    </p>`;
}

function recordsTableHtml(records) {
  const headerCell = (label) =>
    `<th style="text-align:left;padding:6px 8px;border-bottom:1px solid ${BRAND.border};color:${BRAND.textMuted};font-size:11px;text-transform:uppercase;letter-spacing:0.03em;font-weight:500;">${label}</th>`;
  const rows = records
    .map(
      (r) => `
      <tr>
        <td style="padding:8px;border-bottom:1px solid ${BRAND.border};">${escapeHtml(r.caseName)}</td>
        <td style="padding:8px;border-bottom:1px solid ${BRAND.border};"><a href="${escapeHtml(r.url)}" style="color:${BRAND.accent};text-decoration:none;">${escapeHtml(r.caseNumber)}</a></td>
        <td style="padding:8px;border-bottom:1px solid ${BRAND.border};">${escapeHtml(r.dateFiled)}</td>
        <td style="padding:8px;border-bottom:1px solid ${BRAND.border};">${escapeHtml(r.caseType)}</td>
        <td style="padding:8px;border-bottom:1px solid ${BRAND.border};">${escapeHtml(r.location)}</td>
      </tr>`
    )
    .join('');
  return `
    <table cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;font-size:13px;">
      <thead>
        <tr>
          ${headerCell('Case Name')}${headerCell('Case Number')}${headerCell('Date Filed')}${headerCell('Case Type')}${headerCell('Location')}
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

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

function base64(str) {
  return Buffer.from(str, 'utf8').toString('base64');
}

async function sendViaResend({ apiKey, from, to, subject, html, attachments }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from, to, subject, html, attachments }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Resend API error ${res.status}: ${body}`);
  }
  return res.json();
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
    from: NOTIFY_EMAIL_FROM,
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
    from: NOTIFY_EMAIL_FROM,
    to: NOTIFY_EMAIL_TO,
    subject: `Filings monitor: fetch failed (${failures.map((f) => f.sourceLabel).join(', ')})`,
    html: emailShell(inner, failures.map((f) => f.sourceLabel)),
  });
}
