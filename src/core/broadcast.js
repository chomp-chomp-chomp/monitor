import { BRAND, escapeHtml, emailShell, dashboardButtonHtml, recordsTableHtml, titleLabelFor, formatFromAddress } from './emailTheme.js';

/**
 * Verified against Resend's own docs (a user-provided llms-full.txt export,
 * read directly — this sandbox has no network path to resend.com itself).
 * Key points, each citable to that export:
 *   - In November 2025 Resend replaced "Audiences" with "Segments" — the
 *     Audiences API is deprecated. The create-broadcast field is now
 *     `segment_id`, not `audience_id`.
 *   - POST /broadcasts accepts `send: true` to create and send in one call
 *     (used here, for atomicity — no orphaned-draft state if the network
 *     call itself fails). A separate POST /broadcasts/:id/send also still
 *     exists for a create-then-send-later flow, but isn't needed here.
 *   - The unsubscribe merge tag is exactly `{{{RESEND_UNSUBSCRIBE_URL}}}`,
 *     as already used below.
 *   - Creating a broadcast requires a **Full access** API key — the
 *     lighter-weight "Sending access" permission can only call the
 *     separate by-ID send endpoint, not create one, so splitting into two
 *     calls would not have allowed using a more restricted key anyway.
 *   - Resend's current free plan gives Marketing/Broadcast sends their own
 *     allowance — "unlimited emails to up to 1,000 contacts per month" —
 *     entirely separate from the personal transactional quota
 *     (100/day, 3,000/month), so broadcasts can't exhaust the personal
 *     email allowance or vice versa.
 */

const RESEND_API_BASE = 'https://api.resend.com';

function buildBroadcastHtml(records, dashboardUrl) {
  const bySource = new Map();
  for (const r of records) {
    const label = r.sourceLabel || 'Filings';
    if (!bySource.has(label)) bySource.set(label, []);
    bySource.get(label).push(r);
  }

  const sections = Array.from(bySource.entries())
    .map(
      ([label, recs]) => `
      <div style="margin-bottom:24px;">
        <h2 style="margin:0 0 6px;font-size:16px;font-weight:600;color:${BRAND.text};">${escapeHtml(label)} — ${recs.length} new filing${recs.length === 1 ? '' : 's'}</h2>
        ${recordsTableHtml(recs)}
      </div>`
    )
    .join('');

  const inner = `
    <p style="margin:0 0 20px;font-size:14px;color:${BRAND.textMuted};">${records.length} new filing${records.length === 1 ? '' : 's'} since the last update.</p>
    ${dashboardButtonHtml(dashboardUrl, 'View on chom.ps')}
    ${sections}`;

  // The literal {{{RESEND_UNSUBSCRIBE_URL}}} tag is resolved per-recipient by
  // Resend at send time — it never touches our code, so no subscriber or
  // owner address is ever read, logged, or stored by this pipeline.
  const forwardLine = dashboardUrl
    ? `Know someone else who'd want these alerts? Forward this email, or point them to <a href="${escapeHtml(dashboardUrl)}" style="color:${BRAND.accent};">${escapeHtml(dashboardUrl)}</a> to request access.`
    : `Know someone else who'd want these alerts? Forward this email along.`;
  const footerHtml = `
    <p style="margin:0 0 14px;font-size:12px;color:${BRAND.text};">
      ${forwardLine}
    </p>
    <p style="margin:0 0 10px;font-size:12px;">
      You're receiving this because you asked to be notified of new NLRB filings. There's no fixed
      schedule &mdash; we only email when something's actually new, so it could be several times a
      week or quiet for a stretch.
      <a href="{{{RESEND_UNSUBSCRIBE_URL}}}" style="color:${BRAND.text};text-decoration:underline;font-weight:600;">Unsubscribe</a>
    </p>
    <p style="margin:0 0 8px;">
      <a href="mailto:filings@chom.ps" style="color:${BRAND.accent};text-decoration:none;">filings@chom.ps</a>
    </p>
    <p style="margin:0;">&copy; ${new Date().getFullYear()} Chomp Chomp</p>`;

  return emailShell(inner, Array.from(bySource.keys()), { footerHtml });
}

async function createAndSendBroadcast({ apiKey, segmentId, from, subject, html }) {
  const res = await fetch(`${RESEND_API_BASE}/broadcasts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ segment_id: segmentId, from, subject, html, send: true }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Resend broadcast error ${res.status}: ${body}`);
  }
  return res.json();
}

/**
 * Sends (or, in dry-run mode, just logs) a subscriber broadcast for a flat
 * list of already-deduplicated records. Never includes a CSV attachment or
 * any subscriber/owner address — Resend resolves the unsubscribe link and
 * recipient list server-side from the segment, which this code never reads.
 *
 * @param {object[]} records
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ dryRun: boolean, broadcastId?: string }>}
 */
export async function sendBroadcast(records, env) {
  const {
    RESEND_BROADCAST_API_KEY,
    RESEND_BROADCAST_SEGMENT_ID,
    RESEND_BROADCAST_FROM,
    NOTIFY_EMAIL_FROM,
    DASHBOARD_URL,
    BROADCAST_DRY_RUN,
  } = env;

  if (!RESEND_BROADCAST_API_KEY || !RESEND_BROADCAST_SEGMENT_ID) {
    throw new Error(
      'Missing RESEND_BROADCAST_API_KEY or RESEND_BROADCAST_SEGMENT_ID environment variables'
    );
  }
  const from = formatFromAddress(RESEND_BROADCAST_FROM || NOTIFY_EMAIL_FROM, 'NLRB Filings');
  if (!from) {
    throw new Error(
      'Missing RESEND_BROADCAST_FROM (or NOTIFY_EMAIL_FROM as a fallback) environment variable'
    );
  }

  const sourceLabels = Array.from(new Set(records.map((r) => r.sourceLabel).filter(Boolean)));
  const subject = `${records.length} new filing${records.length === 1 ? '' : 's'} — ${titleLabelFor(sourceLabels)}`;
  const html = buildBroadcastHtml(records, DASHBOARD_URL);

  if (BROADCAST_DRY_RUN === 'true') {
    console.log('[broadcast] DRY RUN — no network call made. Would send:');
    console.log(`[broadcast]   segment: ${RESEND_BROADCAST_SEGMENT_ID}`);
    console.log(`[broadcast]   from: ${from}`);
    console.log(`[broadcast]   subject: ${subject}`);
    console.log(`[broadcast]   record count: ${records.length}`);
    return { dryRun: true };
  }

  const result = await createAndSendBroadcast({
    apiKey: RESEND_BROADCAST_API_KEY,
    segmentId: RESEND_BROADCAST_SEGMENT_ID,
    from,
    subject,
    html,
  });
  return { dryRun: false, broadcastId: result.id };
}
