# NLRB filing-alerts signup worker

A small Cloudflare Worker that replaces the plain `mailto:` request link on
the chom.ps filings page with an actual approval flow:

1. Visitor submits name + email on chom.ps.
2. Worker emails the owner (`OWNER_EMAIL`) with Approve / Decline links.
3. **Approve** sends the *requester* a separate "confirm your subscription"
   email — nobody is added to the Resend segment yet.
4. Only when the requester clicks that confirm link are they actually added
   (via Resend's contacts API) to the segment.
5. **Decline** does nothing further; no email goes to the requester either
   way until they've been approved.

Nothing is persisted anywhere — no database, no KV. Every step's state
(name, email, what's being approved) lives entirely inside a short-lived,
HMAC-signed token embedded in that step's email link, so there's nothing to
clean up and no stored PII beyond what's briefly in-flight in an email.

## Deploying

```
cd worker/signup
npx wrangler deploy
```

Requires a Cloudflare API token with Workers edit access, and the account ID
already set in `wrangler.toml`.

## Configuration

Non-secret, in `wrangler.toml`'s `[vars]`:

| Variable | Purpose |
|---|---|
| `WORKER_BASE_URL` | This worker's own URL, used to build the approve/decline/confirm links. Already set to the deployed `*.workers.dev` URL. |
| `ALLOWED_ORIGIN` | CORS origin allowed to POST `/request` - `https://chom.ps`. |
| `OWNER_EMAIL` | Where the approval-request email goes. Defaults to `filings@chom.ps`. |
| `RESEND_SEGMENT_ID` | The Resend segment confirmed subscribers are added to. **Empty until you set it** - see "Safe testing" below. |

Secrets, set via `wrangler secret put <NAME>` (never written to this repo):

| Secret | Purpose |
|---|---|
| `RESEND_API_KEY` | A **Full access** Resend API key (same requirement as the main repo's broadcast feature) - used both to send the approval/confirmation emails and to add contacts to the segment. |
| `APPROVAL_SECRET` | Signs the approve/decline/confirm tokens. Already generated and set for this deployment - nothing to do unless rotating it. |

## Safe testing

1. Set `RESEND_SEGMENT_ID` to a one-person test segment first (same
   discipline as the broadcast feature) - edit `wrangler.toml` and redeploy,
   or `wrangler secret put` it instead if you'd rather not have even the ID
   in version control.
2. Set `RESEND_API_KEY` via `wrangler secret put RESEND_API_KEY`.
3. Submit a test request through the chom.ps form using your own email as
   the requester.
4. Check `OWNER_EMAIL`'s inbox for the approval email; click Approve.
5. Check the requester inbox for the confirmation email; click Confirm.
6. Verify in the Resend dashboard that the test contact landed in the test
   segment, then remove it.
7. Once that round-trips cleanly, switch `RESEND_SEGMENT_ID` to the real
   segment.

`wrangler tail` (run from this directory) streams the worker's logs live,
useful while testing.

## Rollback

Nothing on chom.ps depends on this worker being up except the signup
button - if it's broken or disabled, reverting `filings/nlrb/index.html` and
`script.js` to use the old `mailto:` link is a clean fallback with no other
side effects.
