// Shared visual system for all outbound email from this pipeline — the
// personal/failure notifications (core/email.js) and the subscriber
// broadcast (core/broadcast.js) should look like the same product, not
// drift apart. Calibri leads the font stack (a real font most email
// clients, including Outlook, already have installed) with system-font
// fallbacks for anything that doesn't.

export const BRAND = {
  fontStack: "Calibri,'Segoe UI',Roboto,Arial,sans-serif",
  accent: '#e73b42',
  text: '#353535',
  textMuted: '#7d7d7d',
  border: '#e0e0e0',
  bg: '#f5f5f5',
  panelBg: '#fdfdfd',
};

/**
 * Overrides whatever display name is baked into a configured from-address
 * (e.g. a secret set to "Monitor <onboarding@resend.dev>") with a fixed
 * one, keeping only the actual email address. Lets the sender name stay
 * consistent regardless of how the underlying secret happens to be
 * formatted.
 */
export function formatFromAddress(raw, displayName) {
  if (!raw) return raw;
  const match = raw.match(/<([^>]+)>/);
  const email = match ? match[1] : raw.trim();
  return `${displayName} <${email}>`;
}

export function escapeHtml(value) {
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
export function titleLabelFor(sourceLabels) {
  const unique = Array.from(new Set(sourceLabels));
  return unique.length === 1 ? unique[0] : unique.join(' & ');
}

/**
 * Wraps inner content in the shared chom.ps-branded shell: a "Chomp × ___"
 * title, white panel, and a footer matching the site's.
 *
 * @param {string} innerHtml
 * @param {string[]} sourceLabels
 * @param {{ footerHtml?: string }} [options] - override the default footer
 *   (used by the broadcast email to add the unsubscribe link).
 */
export function emailShell(innerHtml, sourceLabels, options = {}) {
  const footer =
    options.footerHtml ??
    `
        <p style="margin:0 0 8px;">
          <a href="mailto:filings@chom.ps" style="color:${BRAND.accent};text-decoration:none;">filings@chom.ps</a>
        </p>
        <p style="margin:0;">&copy; ${new Date().getFullYear()} Chomp Chomp</p>`;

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
        <p style="margin:0;font-size:13px;color:${BRAND.textMuted};font-style:italic;">Monitored by Chomp Editions</p>
      </div>
      <div style="padding:24px 28px;">
        ${innerHtml}
      </div>
      <div style="padding:18px 28px;border-top:1px solid ${BRAND.border};text-align:center;font-size:12px;color:${BRAND.textMuted};">
        ${footer}
      </div>
    </div>
  </div>
</body>
</html>`;
}

export function dashboardButtonHtml(dashboardUrl, label = 'View the dashboard') {
  if (!dashboardUrl) return '';
  return `
    <p style="text-align:left;margin:0 0 20px;">
      <a href="${escapeHtml(dashboardUrl)}" style="display:inline-block;border:1px solid ${BRAND.accent};color:${BRAND.accent};text-decoration:none;font-weight:500;font-size:13px;padding:8px 16px;border-radius:6px;">${escapeHtml(label)} &rarr;</a>
    </p>`;
}

/**
 * @param {object[]} records
 * @param {{ columns?: string[] }} [options] - which columns to show; defaults
 *   to the personal-email set.
 */
export function recordsTableHtml(records) {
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

export function base64(str) {
  return Buffer.from(str, 'utf8').toString('base64');
}

export async function sendViaResend({ apiKey, from, to, subject, html, attachments }) {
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
