import { BRAND, escapeHtml, emailShell, dashboardButtonHtml, recordsTableHtml, titleLabelFor } from './emailTheme.js';

/**
 * ⚠️ UNVERIFIED AGAINST LIVE RESEND DOCS. This session had no network path to
 * resend.com (same sandbox restriction that blocked nlrb.gov earlier in this
 * project), so the Audiences/Broadcasts endpoint shapes below are written
 * from training-era knowledge, not confirmed against current documentation.
 * Before setting BROADCAST_ENABLED=true for real:
 *   - Confirm POST /broadcasts (create a draft) and POST /broadcasts/:id/send
 *     (trigger it) are still the current two-step shape, and that the field
 *     names (audience_id, from, subject, html) are current.
 *   - Confirm the unsubscribe merge-tag literal syntax ({{{RESEND_UNSUBSCRIBE_URL}}}
 *     below) and whether Resend requires it to be present or just recommends it.
 *   - Confirm whether creating/sending a Broadcast needs an API key with
 *     "Full access" rather than "Sending access only".
 * The BROADCAST_DRY_RUN mode and the one-person-test-audience procedure in
 * the README exist specifically so a wrong assumption here surfaces as a
 * loud, safe error instead of a silent failure.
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
  const footerHtml = `
    <p style="margin:0 0 10px;font-size:11px;">
      You're receiving this because you asked to be notified of new NLRB filings.
      <a href="{{{RESEND_UNSUBSCRIBE_URL}}}" style="color:${BRAND.textMuted};text-decoration:underline;">Unsubscribe</a>
    </p>
    <p style="margin:0 0 8px;">
      <a href="mailto:filings@chom.ps" style="color:${BRAND.accent};text-decoration:none;">filings@chom.ps</a>
    </p>
    <p style="margin:0;">&copy; ${new Date().getFullYear()} Chomp Chomp</p>`;

  return emailShell(inner, Array.from(bySource.keys()), { footerHtml });
}

async function createBroadcastDraft({ apiKey, audienceId, from, subject, html }) {
  const res = await fetch(`${RESEND_API_BASE}/broadcasts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ audience_id: audienceId, from, subject, html }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Resend broadcast create error ${res.status}: ${body}`);
  }
  return res.json();
}

async function triggerBroadcastSend({ apiKey, broadcastId }) {
  const res = await fetch(`${RESEND_API_BASE}/broadcasts/${broadcastId}/send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Resend broadcast send error ${res.status}: ${body}`);
  }
  return res.json();
}

/**
 * Sends (or, in dry-run mode, just logs) a subscriber broadcast for a flat
 * list of already-deduplicated records. Never includes a CSV attachment or
 * any subscriber/owner address — Resend resolves the unsubscribe link and
 * recipient list server-side from the audience, which this code never reads.
 *
 * @param {object[]} records
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ dryRun: boolean, broadcastId?: string }>}
 */
export async function sendBroadcast(records, env) {
  const {
    RESEND_BROADCAST_API_KEY,
    RESEND_BROADCAST_AUDIENCE_ID,
    RESEND_BROADCAST_FROM,
    NOTIFY_EMAIL_FROM,
    DASHBOARD_URL,
    BROADCAST_DRY_RUN,
  } = env;

  if (!RESEND_BROADCAST_API_KEY || !RESEND_BROADCAST_AUDIENCE_ID) {
    throw new Error(
      'Missing RESEND_BROADCAST_API_KEY or RESEND_BROADCAST_AUDIENCE_ID environment variables'
    );
  }
  const from = RESEND_BROADCAST_FROM || NOTIFY_EMAIL_FROM;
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
    console.log(`[broadcast]   audience: ${RESEND_BROADCAST_AUDIENCE_ID}`);
    console.log(`[broadcast]   from: ${from}`);
    console.log(`[broadcast]   subject: ${subject}`);
    console.log(`[broadcast]   record count: ${records.length}`);
    return { dryRun: true };
  }

  const draft = await createBroadcastDraft({
    apiKey: RESEND_BROADCAST_API_KEY,
    audienceId: RESEND_BROADCAST_AUDIENCE_ID,
    from,
    subject,
    html,
  });
  await triggerBroadcastSend({ apiKey: RESEND_BROADCAST_API_KEY, broadcastId: draft.id });
  return { dryRun: false, broadcastId: draft.id };
}
