# monitor

A small, source-agnostic pipeline for polling public regulator filings
reports and surfacing what's new. Currently watches the NLRB's [Recent
Charges and Petitions Filings](https://www.nlrb.gov/reports/graphs-data/recent-filings)
report; built so additional sources are a contained addition (see
[Adding a new source](#adding-a-new-source)).

## How it works

A GitHub Actions workflow (`.github/workflows/monitor.yml`) runs every 4
hours (6x/day) and, for each registered source:

1. Fetches the source's public report (politely — sequential requests with
   a delay between pages, capped page count).
2. Diffs the fetched case numbers against a ledger of previously-seen case
   numbers (`data/seen/<source>.json`), deduplicating by case number within
   each fetch so only genuinely new filings surface.
3. Appends new filings to a daily archive file
   (`data/archive/<source>/<YYYY-MM-DD>.json`), and regenerates a browsable
   HTML archive under `docs/archive/<source>/`.
4. Regenerates the dashboard (`docs/index.html`) — always current, updated
   every run regardless of whether anything new was found. Besides "new this
   check," it shows a **Recently seen** panel (last 25 archived filings,
   with a "view more" link to the last 100) so there's always something to
   look at even on a quiet run. All displayed timestamps are in US Eastern
   time.
5. Rebuilds a consolidated, fetchable JSON index at
   `docs/search-index/<source>.json` — every archived record for that
   source flattened into one array (newest first, one row per case number),
   plus `earliestArchivedDate`
   and `sourceUrl`. Meant for external consumers (e.g. a search page on
   another site) that want the whole dataset in one request instead of
   walking per-day archive files themselves.
6. Rebuilds a rolling 7-day digest at `docs/digest/<source>.json` —
   unique cases picked up by the monitor in the trailing week (by
   `archivedAt`, not `dateFiled`), plus a count by case type.
   Recomputed every run (not just once a week), so "weekly" describes the
   window, not the update cadence — it's never more than one run-cycle
   stale. Public and fetchable, same as the search index; this is what
   `chom.ps/filings/nlrb` uses for its "this week" summary instead of
   depending on a claude.ai artifact (those require a Claude account to
   view even when "shared publicly" — there's no truly anonymous view).
   The search index, digest and recently-seen view also defensively deduplicate
   archived records by case number.
7. Sends **one** email (via [Resend](https://resend.com)) only if at least
   one source has new filings — quiet runs send nothing. The email has a
   readable HTML table, a CSV attachment of the new rows, and links back to
   both the source's public report page and the dashboard.
8. Commits and pushes the changed `data/` and `docs/` files back to the
   branch the workflow ran on. If another run has pushed in between (two
   runs close together, or a manual re-run racing the schedule), a plain
   `git pull --rebase` isn't safe here — the generated files differ on
   nearly every line between any two runs, so it hits real conflicts. Instead
   the push step falls back to `scripts/reconcile-push-conflict.mjs`, which
   merges the two runs' ledger and archive entries (append-only data, so
   nothing is dropped — whichever case either run saw survives), keeps this
   run's own broadcast pending-queue state (not append-only — a successful
   send clears it, so blindly unioning it back in would resend something
   already sent), and regenerates the dashboard/search-index/digest from
   that merged state before retrying the push.


If a source's fetch fails (network error, or the page's structure changed
enough that the parser can't find the filings table), that source's ledger
and archive are left untouched — no data is lost or corrupted — and a
separate failure email is sent. The workflow run itself is also marked
failed, so a failure is never silent even if email delivery is broken too.

### First run per source (bootstrap)

The very first time a source runs, there's no ledger yet, so there's no
sensible "new" to report — everything on the page is, from the monitor's
perspective, pre-existing. That first run seeds the ledger with whatever's
on the first page of results and sends **no** notification, but it *does*
archive those filings (they're real, just not "new" as of right now) so
they show up in "Recently seen" and the archive like anything else. Every
run after that behaves normally. This avoids a first-run email blast of the
site's entire recent history.

## One-time setup

### 1. Repository secrets

Add these under Settings → Secrets and variables → Actions:

| Secret | Purpose |
|---|---|
| `RESEND_API_KEY` | API key from [resend.com](https://resend.com) (free tier: 3,000 emails/mo). |
| `NOTIFY_EMAIL_FROM` | Sender address, e.g. `Filings Monitor <onboarding@resend.dev>`. Without a verified domain in Resend, you're limited to the `onboarding@resend.dev` sender and to sending to the email address on your Resend account. |
| `NOTIFY_EMAIL_TO` | Where notifications go, e.g. `dboman@gmail.com`. |

Optionally, add a repository **variable** (Settings → Secrets and variables →
Actions → Variables tab, not Secrets — it's not sensitive) named
`DASHBOARD_URL` if you want notification emails' "View the live dashboard"
button to point somewhere other than the default
(`https://chom.ps/filings/nlrb/`, the public, branded page this data feeds —
see the `chomp-chomp-chomp/chomp` repo).

### 2. GitHub Pages

Settings → Pages → Deploy from a branch → select this branch (or `main`,
once merged) and **`/docs`** — not `/ (root)`. This matters: if the source
is left at the repo root, GitHub Pages falls back to rendering `README.md`
as the homepage (since there's no `index.html` there), which looks like the
dashboard is broken when it's actually just misconfigured. The real
dashboard will be live at the resulting `*.github.io` URL (or your custom
domain) once the workflow has run at least once and committed a
`docs/index.html`.

### 3. Merge to the default branch

GitHub only fires the `schedule` trigger for workflow files that live on
the repo's **default branch**. Until this branch is merged, the cron won't
fire on its own — use the "Run workflow" button (Actions tab →
"Filings Monitor" → "Run workflow") to trigger it manually for testing.

## Adding a new source

Everything in `src/core/` (ledger, archive, dashboard, email, CSV) is
generic and works off a plain record shape:

```js
{
  source,       // stable source id, e.g. "nlrb"
  sourceLabel,  // display name, e.g. "NLRB"
  caseName,
  caseNumber,   // must be a stable, unique identifier for diffing
  dateFiled,
  caseType,
  status,
  location,
  region,
  url,          // link to the public case page
}
```

To add a source:

1. Create `src/sources/<id>.js` exporting `id`, `label`, and
   `async function fetchFilings({ seenCaseNumbers })` that returns an array
   of records in the shape above. `seenCaseNumbers` is a `Set` of
   already-known case numbers — use it to stop paginating once you've
   caught up to previously-seen results.
2. Register it in `src/sources/index.js`.

Nothing else changes — diffing, archiving, the dashboard, and email all
pick it up automatically.

### FCC ECFS

`src/sources/fcc-ecfs.js` tracks the FCC's Electronic Comment Filing
System — not just rulemaking comments, but real adjudicatory/enforcement
filings between private parties too. Scoped two independent ways, each
applied client-side (ECFS has no working server-side filter for either —
confirmed by testing every plausible parameter name for both):

- `FCC_ECFS_BUREAU` (default `Enforcement Bureau`, a bureau name or code)
- `FCC_ECFS_TYPES` (default `COMPLAINT,PETITION,PETITION FOR RULEMAKING,OPPOSITION,WAIVER,ORDER,REPORT AND ORDER`)
  — matters, since a live sample found **most ECFS filings carry no bureau
  tag at all** (193 of 200 in one check), so bureau scoping alone misses a
  lot of genuinely adjudicatory content. "PETITION" is deliberately generic
  rather than a specific "Petition to Deny" string — no such distinct
  value was confirmed to exist; petitions to deny are filed under the
  plain "PETITION" type and are caught by it.

A filing is kept if it matches **either** scope — this broadens coverage,
it doesn't narrow it further. `FCC_ECFS_PROCEEDINGS` optionally scopes to
one specific docket instead (a real, working server-side filter, usable
alongside or instead of the above). Set `FCC_ECFS_API_KEY` (free, instant
signup at [api.data.gov/signup](https://api.data.gov/signup/)) before
relying on this for real — it defaults to the shared `DEMO_KEY`,
rate-limited to 40 calls/hour across every other DEMO_KEY user, not this
project alone. `MAX_PAGES` in that file is higher than NLRB's for the same
reason bureau/type scoping needs it: most fetched pages get discarded, not
kept.

An FCC-wide "Daily Digest" of all Commission releases exists but has no
API at all (email/HTML only, archived at `fcc.gov/edocs/daily-digest/...`)
— tracking it would mean HTML-scraping a domain that already blocks this
project's requests outright, the same fragility that broke the NLRB source
once already. Not pursued for that reason.

Registering a new source here does **not** automatically add it to the
subscriber broadcast (see below) — that needs its own explicit opt-in via
`BROADCAST_SOURCES`, so existing subscribers never start receiving a
different source's content just because it was added to the pipeline.

## Subscriber broadcasts (optional, opt-in)

Separate from the personal email above, the monitor can also notify a
curated list of subscribers via [Resend
Broadcasts](https://resend.com/docs/dashboard/broadcasts/introduction) — a
different Resend feature from the transactional `/emails` API the personal
notification uses. This is **off by default** and requires explicit
configuration to do anything at all; leaving it unconfigured is identical
to it not existing.

> **Verified against Resend's own docs** (a `llms-full.txt` export of their
> documentation, read directly — this development environment still has no
> network path to resend.com itself). Worth knowing: in November 2025
> Resend replaced "Audiences" with "Segments" (the Audiences API is
> deprecated), so this integration targets Segments throughout. Creating a
> broadcast requires a **Full access** API key — a "Sending access" key can
> only call the separate send-an-existing-broadcast-by-ID endpoint, not
> create one — so `RESEND_BROADCAST_API_KEY` needs Full access. The
> unsubscribe merge tag (`{{{RESEND_UNSUBSCRIBE_URL}}}`) and the
> create-with-`send:true` single-call shape used here both match current
> docs. Also confirmed: Resend's free plan gives Marketing/Broadcast sends
> their own allowance — unlimited sends to up to 1,000 contacts/month — kept
> entirely separate from the personal transactional quota (100/day,
> 3,000/month), so this can't exhaust your personal email allowance or vice
> versa.

### What it sends

A single HTML email per run with new filings since the last successful
broadcast (not necessarily since the last run — see "Reliability" below):
a table linking to each case's official NLRB page, a link to the chom.ps
dashboard, and Resend's unsubscribe link (which leads to a preference page
where a recipient can unsubscribe from everything, or just this kind of
email if you later set up Resend's Topics). No CSV attachment, and no
subscriber or owner email address ever appears in the body — the recipient
list lives entirely in Resend's Segment, which this code never reads.

### Configuration

Nothing is auto-created. You create the Segment by hand once in the Resend
dashboard (name it **NLRB Filing Alerts**, or whatever you like — the name
itself isn't read by this code, only its ID is), then add:

| Type | Name | Purpose |
|---|---|---|
| Secret | `RESEND_BROADCAST_API_KEY` | A **separate**, **Full access** Resend API key from the personal `RESEND_API_KEY`. Full access is required to create a broadcast at all — Sending access isn't enough. |
| Secret | `RESEND_BROADCAST_FROM` | Optional. Sender address for broadcasts; falls back to `NOTIFY_EMAIL_FROM` if unset. |
| Variable | `RESEND_BROADCAST_SEGMENT_ID` | The Segment's ID from the Resend dashboard. |
| Variable | `BROADCAST_ENABLED` | Must be the literal string `true` to send anything at all. Unset/anything else = fully inert. |
| Variable | `BROADCAST_DRY_RUN` | `true` to compute and log what *would* be sent (subject, record count) without making any network call. |
| Variable | `BROADCAST_SOURCES` | Comma-separated source ids allowed to broadcast to this segment. Defaults to `nlrb` only — a source has to be explicitly added here, so registering a new one in `src/sources/index.js` never silently starts sending its content to subscribers who opted into a different one. |

### Safe testing procedure

1. Set `BROADCAST_ENABLED=true` and `BROADCAST_DRY_RUN=true`. Run the
   workflow manually and check the job summary / logs for a `[broadcast]
   DRY RUN` line with the content you'd expect. No email is sent and no
   state changes.
2. Create a **second, temporary** Resend Segment with just your own email
   in it. Point `RESEND_BROADCAST_SEGMENT_ID` at that one, set
   `BROADCAST_DRY_RUN=false`, and run the workflow manually (ideally when
   there's a real new filing, or temporarily edit the ledger to manufacture
   one). Confirm you receive it, the unsubscribe link works, and nothing
   looks wrong. (Resend's dashboard composer also has its own "Send Test
   Email" button, independent of this — a quick extra sanity check if
   you're ever composing a broadcast by hand instead.)
3. Only then point `RESEND_BROADCAST_SEGMENT_ID` at the real "NLRB Filing
   Alerts" segment.

For the initial 50-person cap: Phase 1 doesn't manage the subscriber list
programmatically at all. You add approved contacts to the Segment by hand
in Resend's dashboard, which also shows you the current contact count,
delivery stats per broadcast, and who's unsubscribed — no separate tooling
needed for that.

### Reliability

A broadcast send can fail (API error, quota, bad config) independently of
everything else in the pipeline. When it does, the run is marked failed
(visible in the Actions tab) but the personal email and all the public
data files are completely unaffected — failures here never touch
`sendFailureEmail` or the ledger. The filings that were due for that
failed broadcast are written to `data/broadcast/<source>-pending.json`
and retried on the *next* run, merged with whatever's newly new then,
however many runs that takes — they're only cleared once a send actually
succeeds. This matters because the ledger (what counts as "new") advances
regardless of whether the broadcast succeeded, so without this queue a
failed send's filings would never be offered again.

### Rollback

Set `BROADCAST_ENABLED` to anything other than `true` (or delete the
variable). Nothing else needs to change — there's no schema migration or
workflow restructuring to undo, since this feature is purely additive and
gated behind that one switch.

## Signup approval worker (optional)

A small Cloudflare Worker, separate from everything above, backs the
"Request filing alerts" form on the chom.ps filings page: it emails the
owner for approval, then the requester for confirmation, and only adds
them to the Resend segment once both have happened. See
[`worker/signup/README.md`](worker/signup/README.md) for setup, configuration,
and safe-testing steps. It has its own test suite (`test/signupWorker.test.js`,
included in `npm test`) and no shared state with the rest of this repo.

## Local development

```bash
npm install
RESEND_API_KEY=... NOTIFY_EMAIL_TO=... NOTIFY_EMAIL_FROM=... npm start
```

Running locally writes to `data/` and `docs/` in your working copy just
like the workflow does — useful for testing a source's parser against the
live site before pushing.

To see what every outbound email looks like (personal, failure, broadcast,
and both signup-flow emails) without sending anything real:

```bash
node scripts/preview-emails.mjs [outDir]
```

Writes one HTML file per email to `outDir` (default `./email-previews/`) —
open them in a browser.
