// NLRB filing-alerts signup worker.
//
// Flow: visitor submits name+email on chom.ps -> this worker emails the
// owner (OWNER_EMAIL) with Approve/Decline links -> Approve sends the
// REQUESTER a separate "confirm your subscription" email -> only once they
// click that does the worker add them to the Resend segment. Declining (or
// never confirming) does nothing further. No step stores name/email
// anywhere except inside short-lived, HMAC-signed tokens embedded in the
// email links themselves - there is no database.

// Shares the site's branded email shell/colors with the rest of the
// pipeline. Safe to import here even though emailTheme.js also exports a
// base64() helper that uses Node's Buffer (unavailable in the Workers
// runtime) - that reference only resolves if base64() is actually called,
// which nothing in this worker does.
import { BRAND, escapeHtml, emailShell } from '../../../src/core/emailTheme.js';

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESEND_API_BASE = 'https://api.resend.com';

function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

function jsonResponse(env, obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(env) },
  });
}

function htmlResponse(html, status = 200) {
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
     <style>body{font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;background:#f5f5f5;margin:0;padding:40px 16px;}
     .card{max-width:480px;margin:0 auto;background:#fdfdfd;border:1px solid #e0e0e0;border-radius:12px;padding:28px;text-align:center;}
     h1{font-size:18px;margin:0 0 10px;color:#353535;}p{color:#7d7d7d;font-size:14px;margin:0;}</style></head>
     <body><div class="card">${html}</div></body></html>`,
    { status, headers: { 'Content-Type': 'text/html;charset=utf-8' } }
  );
}

function base64urlEncode(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

async function signToken(secret, payload) {
  const key = await hmacKey(secret);
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const payloadB64 = base64urlEncode(payloadBytes);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  return `${payloadB64}.${base64urlEncode(new Uint8Array(sig))}`;
}

async function verifyToken(secret, token) {
  if (!token || !token.includes('.')) return null;
  const [payloadB64, sigB64] = token.split('.');
  // Any malformed input (bad base64, truncated, garbage) must fail closed
  // as "invalid token", never bubble up as an unhandled exception.
  let valid;
  try {
    const key = await hmacKey(secret);
    valid = await crypto.subtle.verify(
      'HMAC',
      key,
      base64urlDecode(sigB64),
      new TextEncoder().encode(payloadB64)
    );
  } catch {
    return null;
  }
  if (!valid) return null;
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(base64urlDecode(payloadB64)));
  } catch {
    return null;
  }
  if (!payload.exp || Date.now() > payload.exp) return null;
  return payload;
}

function isValidEmail(email) {
  return typeof email === 'string' && email.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function sendResendEmail(env, { to, subject, html }) {
  const res = await fetch(`${RESEND_API_BASE}/emails`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'NLRB Filings <filings@chom.ps>', to, subject, html }),
  });
  if (!res.ok) throw new Error(`Resend send failed: ${res.status} ${await res.text()}`);
}

async function addContactToSegment(env, { email, name }) {
  const firstName = (name || '').trim().split(/\s+/)[0] || undefined;
  const createRes = await fetch(`${RESEND_API_BASE}/contacts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, firstName, segments: [{ id: env.RESEND_SEGMENT_ID }] }),
  });
  if (createRes.ok) return;
  // Most likely cause of failure here: the contact already exists globally.
  // Fall back to adding the existing contact to the segment directly.
  const addRes = await fetch(
    `${RESEND_API_BASE}/contacts/${encodeURIComponent(email)}/segments/${env.RESEND_SEGMENT_ID}`,
    { method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}` } }
  );
  if (!addRes.ok) {
    throw new Error(`Resend add-to-segment failed: ${addRes.status} ${await addRes.text()}`);
  }
}

async function handleRequestSubmission(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(env, { error: 'Invalid request body' }, 400);
  }
  const name = String(body.name ?? '').trim().slice(0, 200);
  const email = String(body.email ?? '').trim().slice(0, 320);
  if (!name) return jsonResponse(env, { error: 'Name is required' }, 400);
  if (!isValidEmail(email)) return jsonResponse(env, { error: 'A valid email is required' }, 400);

  const requestedAt = new Date();
  const approvalToken = await signToken(env.APPROVAL_SECRET, {
    purpose: 'owner-approval',
    name,
    email,
    requestedAt: requestedAt.toISOString(),
    exp: Date.now() + TOKEN_TTL_MS,
  });
  const declineToken = await signToken(env.APPROVAL_SECRET, {
    purpose: 'owner-decline',
    name,
    email,
    exp: Date.now() + TOKEN_TTL_MS,
  });

  const approveUrl = `${env.WORKER_BASE_URL}/approve?token=${encodeURIComponent(approvalToken)}`;
  const declineUrl = `${env.WORKER_BASE_URL}/decline?token=${encodeURIComponent(declineToken)}`;
  const requestedAtFormatted = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(requestedAt) + ' ET';

  await sendResendEmail(env, {
    to: env.OWNER_EMAIL,
    subject: `Filing alerts request: ${name}`,
    html: emailShell(
      `
      <p style="margin:0 0 20px;color:${BRAND.textMuted};">New request for filing alerts.</p>
      <p><strong>Name:</strong> ${escapeHtml(name)}</p>
      <p><strong>Email:</strong> ${escapeHtml(email)}</p>
      <p><strong>Requested:</strong> ${escapeHtml(requestedAtFormatted)}</p>
      <p style="margin-top:20px;">
        <a href="${approveUrl}" style="padding:10px 18px;background:${BRAND.accent};color:#fff;text-decoration:none;border-radius:6px;margin-right:10px;">Approve</a>
        <a href="${declineUrl}" style="padding:10px 18px;border:1px solid ${BRAND.textMuted};color:${BRAND.text};text-decoration:none;border-radius:6px;">Decline</a>
      </p>
      <p style="color:${BRAND.textMuted};font-size:12px;margin-top:20px;">Approving sends them a confirmation link - they aren't added until they click it.</p>
    `,
      ['NLRB']
    ),
  });

  return jsonResponse(env, { ok: true });
}

// A plain form whose only job is to turn a GET into a real user click
// before anything happens. Email link-scanners (Microsoft Safe Links,
// Proofpoint, Mimecast, and similar "time-of-click" protection) fetch
// every link in an inbox automatically to check it for phishing/malware -
// sometimes repeatedly, on an ongoing basis, not just once at delivery.
// A GET that sends an email or adds a contact as a side effect gets
// triggered by those scanners with no human involved at all. Keeping GET
// read-only and requiring an explicit button click (a POST) is the
// standard fix - scanners don't submit forms or run the JS that would be
// needed to fake one.
function actionFormPage({ title, description, buttonLabel, action, token }) {
  return htmlResponse(`
    <h1>${escapeHtml(title)}</h1>
    <p>${description}</p>
    <form method="POST" action="${escapeHtml(action)}" style="margin-top:20px;">
      <input type="hidden" name="token" value="${escapeHtml(token)}">
      <button type="submit" style="padding:10px 18px;background:${BRAND.accent};color:#fff;border:none;border-radius:6px;font-size:14px;cursor:pointer;">${escapeHtml(buttonLabel)}</button>
    </form>
  `);
}

async function readTokenFromForm(request) {
  const contentType = request.headers.get('Content-Type') || '';
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(await request.text());
    return params.get('token');
  }
  try {
    const form = await request.formData();
    return form.get('token');
  } catch {
    return null;
  }
}

async function showApprovePage(url, env) {
  const payload = await verifyToken(env.APPROVAL_SECRET, url.searchParams.get('token'));
  if (!payload || payload.purpose !== 'owner-approval') {
    return htmlResponse('<h1>Link expired or invalid</h1><p>This approval link is no longer valid.</p>', 400);
  }
  return actionFormPage({
    title: 'Approve filing alerts request?',
    description: `${escapeHtml(payload.name)} (${escapeHtml(payload.email)}) asked to receive NLRB filing alerts. Approving sends them a confirmation link - they aren't added until they click it.`,
    buttonLabel: 'Approve',
    action: '/approve',
    token: url.searchParams.get('token'),
  });
}

async function handleApprove(request, env) {
  const token = await readTokenFromForm(request);
  const payload = await verifyToken(env.APPROVAL_SECRET, token);
  if (!payload || payload.purpose !== 'owner-approval') {
    return htmlResponse('<h1>Link expired or invalid</h1><p>This approval link is no longer valid.</p>', 400);
  }

  const confirmToken = await signToken(env.APPROVAL_SECRET, {
    purpose: 'subscriber-confirm',
    name: payload.name,
    email: payload.email,
    exp: Date.now() + TOKEN_TTL_MS,
  });
  const confirmUrl = `${env.WORKER_BASE_URL}/confirm?token=${encodeURIComponent(confirmToken)}`;

  await sendResendEmail(env, {
    to: payload.email,
    subject: 'Confirm your NLRB filing alerts subscription',
    html: emailShell(
      `
      <p>Hi ${escapeHtml(payload.name)},</p>
      <p>Your request for NLRB filing alerts has been approved. Click below to confirm and start receiving them.</p>
      <p style="margin-top:20px;">
        <a href="${confirmUrl}" style="padding:10px 18px;background:${BRAND.accent};color:#fff;text-decoration:none;border-radius:6px;">Confirm subscription</a>
      </p>
      <p style="color:${BRAND.textMuted};font-size:12px;margin-top:20px;">If you didn't request this, you can ignore this email - you won't be subscribed unless you click the link above.</p>
      <p style="color:${BRAND.textMuted};font-size:12px;margin-top:20px;border-top:1px solid ${BRAND.border};padding-top:16px;">
        See the filings this covers at <a href="${env.DASHBOARD_URL}" style="color:${BRAND.accent};">${escapeHtml(env.DASHBOARD_URL)}</a>.
        Questions? <a href="mailto:${env.OWNER_EMAIL}" style="color:${BRAND.accent};">${escapeHtml(env.OWNER_EMAIL)}</a>
      </p>
    `,
      ['NLRB']
    ),
  });

  return htmlResponse(
    `<h1>Approved</h1><p>A confirmation email was sent to ${escapeHtml(payload.email)}. They'll be added once they confirm.</p>`
  );
}

async function handleDecline(url, env) {
  // No side effect beyond showing this page - nothing is sent or added,
  // so an automated scanner fetching this link causes no harm. Left as a
  // plain GET.
  const payload = await verifyToken(env.APPROVAL_SECRET, url.searchParams.get('token'));
  if (!payload || payload.purpose !== 'owner-decline') {
    return htmlResponse('<h1>Link expired or invalid</h1><p>This link is no longer valid.</p>', 400);
  }
  return htmlResponse('<h1>Declined</h1><p>No email was sent and nothing was added.</p>');
}

async function showConfirmPage(url, env) {
  const payload = await verifyToken(env.APPROVAL_SECRET, url.searchParams.get('token'));
  if (!payload || payload.purpose !== 'subscriber-confirm') {
    return htmlResponse('<h1>Link expired or invalid</h1><p>This confirmation link is no longer valid - please submit a new request.</p>', 400);
  }
  return actionFormPage({
    title: 'Confirm your subscription',
    description: 'Click below to start receiving NLRB filing alerts.',
    buttonLabel: 'Confirm subscription',
    action: '/confirm',
    token: url.searchParams.get('token'),
  });
}

async function handleConfirm(request, env) {
  const token = await readTokenFromForm(request);
  const payload = await verifyToken(env.APPROVAL_SECRET, token);
  if (!payload || payload.purpose !== 'subscriber-confirm') {
    return htmlResponse('<h1>Link expired or invalid</h1><p>This confirmation link is no longer valid - please submit a new request.</p>', 400);
  }
  try {
    await addContactToSegment(env, { email: payload.email, name: payload.name });
  } catch (err) {
    return htmlResponse(`<h1>Something went wrong</h1><p>${escapeHtml(err.message)}</p>`, 500);
  }
  return htmlResponse("<h1>You're subscribed</h1><p>You'll start receiving NLRB filing alerts by email.</p>");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }
    if (request.method === 'POST' && url.pathname === '/request') {
      return handleRequestSubmission(request, env);
    }
    if (request.method === 'GET' && url.pathname === '/approve') {
      return showApprovePage(url, env);
    }
    if (request.method === 'POST' && url.pathname === '/approve') {
      return handleApprove(request, env);
    }
    if (request.method === 'GET' && url.pathname === '/decline') {
      return handleDecline(url, env);
    }
    if (request.method === 'GET' && url.pathname === '/confirm') {
      return showConfirmPage(url, env);
    }
    if (request.method === 'POST' && url.pathname === '/confirm') {
      return handleConfirm(request, env);
    }
    return new Response('Not found', { status: 404 });
  },
};
