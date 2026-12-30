// FCC Electronic Comment Filing System (ECFS) — not just rulemaking
// comments: also carries adjudicatory/enforcement filings between private
// parties (e.g. Enforcement Bureau orders), which is the more
// case-like, less commonly tooled angle this source is meant to surface.
//
// Verified directly against the live API (publicapi.fcc.gov is the real
// API host — www.fcc.gov itself blocks this environment's requests
// outright, unrelated to the API). The /ecfs/filing/{id} public page
// pattern below is corroborated by several independent third-party tools
// built on this same API, not an FCC-published spec - worth re-confirming
// if it ever 404s in practice.
//
// Bureau is NOT a working server-side filter on this API - confirmed by
// testing every plausible parameter name (bureau, bureau_id, bureau_code,
// bureaus, bureaus.name, bureaus.code, bureau_name, bureaus_name,
// bureaus_description, proceedings_bureau): every one of them was silently
// ignored, returning the identical unfiltered result set regardless of
// value. (proceedings_name, by contrast, does work - confirmed scoping to
// a single docket - and is exposed here as FCC_ECFS_PROCEEDINGS.) Each
// filing's own `bureaus` field IS reliably populated, so bureau scoping is
// done client-side: fetch broadly, keep only matching rows.

export const id = 'fcc-ecfs';
export const label = 'FCC ECFS';
export const sourceUrl = 'https://www.fcc.gov/ecfs/search/search-filings';

const API_BASE = 'https://publicapi.fcc.gov/ecfs/filings';
const USER_AGENT =
  'FilingsMonitorBot/1.0 (+https://github.com/chomp-chomp-chomp/monitor; low-frequency automated public-data check)';
const PAGE_SIZE = 50;
// Bureau-filtering (the default production config) discards most fetched
// filings client-side - Enforcement Bureau is roughly 0.2% of all ECFS
// filings historically - so most pages in a run may contain zero matches.
// A higher cap here just means more scanning, not more matches kept; it's
// still only ~1 API call per page, trivially within rate limits even on
// the shared DEMO_KEY (40/hour) at a 4-hourly cadence.
const MAX_PAGES = 30;

function apiKey() {
  // The shared api.data.gov DEMO_KEY works out of the box (40 calls/hour,
  // shared globally with every other DEMO_KEY user) but is not meant for
  // production use. Get a free personal key at https://api.data.gov/signup/
  // and set FCC_ECFS_API_KEY.
  return process.env.FCC_ECFS_API_KEY || 'DEMO_KEY';
}

// ECFS dates are ISO timestamps representing a calendar date (the time
// component isn't meaningful here) - format in UTC to avoid shifting the
// date depending on the runner's local timezone.
function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${mm}/${dd}/${d.getUTCFullYear()}`;
}

function filingUrl(idSubmission) {
  return `https://www.fcc.gov/ecfs/search/search-filings/filing/${encodeURIComponent(idSubmission)}`;
}

// Confirmed real, exact submissiontype.description values (pulled from
// live samples) covering adjudicatory/legal-adversarial content that,
// unlike bureau, doesn't depend on the bureau tag being populated at all
// (most filings' `bureaus` array is empty - see FCC_ECFS_TYPES below).
// "PETITION" is deliberately generic rather than an exact "PETITION TO
// DENY" string - no such distinct value was confirmed to exist, and
// petitions to deny are filed under the plain "PETITION" type.
const DEFAULT_ADJUDICATORY_TYPES = [
  'COMPLAINT',
  'PETITION',
  'PETITION FOR RULEMAKING',
  'OPPOSITION',
  'WAIVER',
  'ORDER',
  'REPORT AND ORDER',
];

// Kept if it matches EITHER configured scope (broadening, not narrowing):
// a specific bureau (FCC_ECFS_BUREAU), or one of the adjudicatory filing
// types (FCC_ECFS_TYPES). If neither is configured, everything matches.
function matchesScope(filing, bureauFilter, typeFilters) {
  if (!bureauFilter && typeFilters.length === 0) return true;
  if (bureauFilter) {
    const bureaus = filing.bureaus ?? [];
    if (bureaus.some((b) => b.name === bureauFilter || b.code === bureauFilter)) return true;
  }
  if (typeFilters.length > 0) {
    const st = filing.submissiontype ?? {};
    if (typeFilters.some((t) => t === st.description || t === st.short || t === st.type)) return true;
  }
  return false;
}

function mapFiling(filing) {
  const proceeding = filing.proceedings?.[0];
  const filer = filing.filers?.[0]?.name || '';
  const bureau = filing.bureaus?.[0]?.name || '';
  const submissionType =
    filing.submissiontype?.short || filing.submissiontype?.type || filing.submissiontype?.description || '';

  return {
    source: id,
    sourceLabel: label,
    // Prefer the proceeding's own description (often a party-vs-party
    // caption for adjudicatory matters, e.g. "Acme v. Example Co.") over
    // the filer's name, which is frequently just a law firm.
    caseName: proceeding?.description || filer || 'Untitled filing',
    caseNumber: filing.id_submission != null ? String(filing.id_submission) : '',
    dateFiled: formatDate(filing.date_received),
    caseType: submissionType,
    status: filing.filingstatus?.description || '',
    // ECFS has no geography; these are the closest analogs to NLRB's
    // location/region columns - who filed it, and which bureau owns it.
    location: filer,
    region: bureau,
    url: filingUrl(filing.id_submission),
  };
}

async function fetchPage(offset, proceedingsFilter) {
  const url = new URL(API_BASE);
  url.searchParams.set('limit', String(PAGE_SIZE));
  url.searchParams.set('offset', String(offset));
  url.searchParams.set('sort', 'date_disseminated,DESC');
  url.searchParams.set('api_key', apiKey());
  // Optional scoping to a single docket (confirmed working filter param);
  // unset by default, which fetches across every active ECFS proceeding.
  if (proceedingsFilter) url.searchParams.set('proceedings_name', proceedingsFilter);

  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`FCC ECFS request failed: HTTP ${res.status} for ${url.toString()}`);
  }
  const data = await res.json();
  if (data.error) {
    throw new Error(`FCC ECFS API error: ${data.error.code} - ${data.error.message}`);
  }
  return Array.isArray(data.filing) ? data.filing : [];
}

/**
 * Fetches recent ECFS filings, newest first, paginating only as far as
 * needed to cover everything not already in seenCaseNumbers.
 *
 * Unfiltered, this covers every FCC docket, not just enforcement matters.
 * Two independent, optional scopes:
 *   - FCC_ECFS_PROCEEDINGS: a single docket number (e.g. "26-248"),
 *     applied server-side (a confirmed-working filter).
 *   - FCC_ECFS_BUREAU: a bureau name (e.g. "Enforcement Bureau") or code
 *     (e.g. "EB"), applied client-side (no working server-side filter
 *     exists for this - see the file-level comment).
 *   - FCC_ECFS_TYPES: comma-separated submissiontype values (e.g.
 *     "COMPLAINT,PETITION"), also client-side. Defaults to
 *     DEFAULT_ADJUDICATORY_TYPES when unset; set to an empty string to
 *     disable type-based scoping entirely. Most filings' `bureaus` array
 *     is empty (confirmed live: 193 of 200 most-recent filings had no
 *     bureau at all), so this catches adjudicatory content that bureau
 *     scoping alone misses.
 *
 * A filing is kept if it matches EITHER configured scope - broadening
 * coverage, not narrowing it further.
 *
 * Because filtering happens after fetching, "caught up to
 * seenCaseNumbers" is evaluated against the filtered (kept) rows, not the
 * raw page - otherwise a page full of non-matching filings (the common
 * case when scoped) would look like "still finding new stuff" forever and
 * never stop. A page with zero matching rows can't answer that question
 * either way, so it falls through to the raw end-of-results check instead.
 *
 * @param {{ seenCaseNumbers: Set<string> }} ctx
 */
export async function fetchFilings({ seenCaseNumbers }) {
  const proceedingsFilter = (process.env.FCC_ECFS_PROCEEDINGS || '').trim();
  const bureauFilter = (process.env.FCC_ECFS_BUREAU || '').trim();
  const types =
    process.env.FCC_ECFS_TYPES === undefined
      ? DEFAULT_ADJUDICATORY_TYPES
      : process.env.FCC_ECFS_TYPES.split(',').map((t) => t.trim()).filter(Boolean);
  const allRows = [];

  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * PAGE_SIZE;
    const filings = await fetchPage(offset, proceedingsFilter);
    if (filings.length === 0) break;

    const matching = filings.filter((f) => matchesScope(f, bureauFilter, types));
    const rows = matching.map(mapFiling).filter((r) => r.caseNumber);
    allRows.push(...rows);

    if (rows.length > 0) {
      const hasNewOnThisPage = rows.some((r) => !seenCaseNumbers.has(r.caseNumber));
      if (!hasNewOnThisPage) break; // caught up to previously-seen matching filings
    }
    if (filings.length < PAGE_SIZE) break; // last page of results
  }

  return allRows;
}
