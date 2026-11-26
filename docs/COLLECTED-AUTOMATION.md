# Completed-series acquisition automation

This extends the isolated collected acquisition lane with scheduled, additive downloads. It does not publish into Komga, change original files, migrate reading progress or retire singles.

## Current reviewed scope

`src/lib/collected/invincible-registry.json` is an acquisition snapshot compiled from the library inventory, ComicVine products and publisher coverage assertions. It includes 25 original Invincible trades and exact canonical IDs for main issues #1–144. The source catalog remains in Avrana's research package; a future Core export should replace this snapshot boundary. Additional material (#0, The Astounding Wolf-Man #11 and Invincible Returns #1) is recorded in the evidence catalog, not silently reidentified as main-run issues. Artifact coverage remains unverified until actual content comparison.

The administrator grants one **stage-only** policy at `/collected-automation`. The grant records the real administrator, time, exact runtime registry fingerprint, source authorization and budgets. Policy/audit writes are atomic. API keys/on-behalf headers cannot enable it or borrow an administrator cookie. Fresh role checks and a recheck immediately before submission revoke new actions if permissions or the policy change. A changed registry fingerprint invalidates the grant.

## Enablement and behavior

Both `OMNIBUS_COLLECTED_AUTOMATION=on` and `OMNIBUS_COLLECTED_ACQUISITIONS=on` are required. New submissions also require `OMNIBUS_COLLECTED_TRANSFERS=on`. A missing/disabled saved policy does nothing. Existing BullMQ scheduling adds `COLLECTED_RECONCILE` every 15 minutes while the automation flag is on; its handler calls the same tested acquisition functions as the review API. A session-authenticated administrator can queue one check with the normal UI's Run check now button.

The worker uses a ten-minute compare-and-swap database lease and processes one bounded action per check. It reconciles SUBMITTING/DOWNLOADING jobs before new acquisitions, validates staged artifacts, and never resends an uncertain submission. Failed archive checks retain the artifact and mark the intent failed without repeated automatic decoding. HELD/VALIDATED/FAILED intents are not reacquired automatically. Ambiguous releases require review. Duplicate observations of the same title and size collapse for acquisition selection only; this is not a content-equivalence assertion.

Each original's real path must stay inside its bound series directory. Its bounded ComicInfo must match the reviewed issue ID and number; absent imported issue IDs are verified from the archive without rewriting the catalog. The complete 144-issue main-run check occurs on policy enable and before a new submission. It does not fully decode all originals on every run and is not permission to retire them.

Limits: one active collected transfer; operator chooses 1–3 new volumes per UTC day; 6 GiB daily indexed-byte budget; at least 10 GiB free plus three times the selected release size for staging overhead. Search attempts are recorded before provider calls and back off for one day, including errors. Existing per-archive 2 GiB bounds apply. No source URL, API key, cookie or network header is included in policy status or errors.

Pause disables further automated checks/submissions. It does not cancel an already submitted SAB job or remove staged content. The review page remains available for observation and recovery. No code in this feature deletes original files or suppresses ordinary issue acquisition.

## Acceptance boundaries

Local tests exercise grant revocation, default-off behavior, session-only activation, cross-origin rejection, concurrent leases, daily/disk limits, unchanged original holdings, search backoff, ambiguous candidates, uncertain submission recovery and failed-artifact retention. Existing integration coverage exercises real SQLite persistence and HTTP transfer receipts. Production rollout must separately verify the saved policy, actual queue registration and at least one worker cycle against the live original files.

Broader completed-series automation requires fresh closure and collected-product maps for additional series. A title marked Ended or Have=Total is insufficient. The current scope is intentionally visible in the UI; it must not be presented as all-series support. Publishing readable trades, preserving issue-level navigation/progress, Mylar suppression and verified binary recovery remain distinct work before any replacement policy.

## Choosing among several releases (2026-11-26)

When a search returns more than one screened release, the scheduler chooses only if every candidate passes the existing title/volume screen and all are the same product: same core title, volume marker and a single stated year. It prefers cbz, then cbr, then an unstated format, then the larger size, provided the largest is at most three times the smallest; ties break by title. Deluxe, hardcover/HC, oversized, absolute edition, library edition, omnibus, compendium and box set releases are different products: such a marker anywhere in the title, including inside brackets, fails the screen, and the scheduler never chooses across them. The choice and its reason are written to the audit log (`COLLECTED_AUTOMATION_RELEASE_CHOSEN`) and shown in the monitor. Otherwise the intent stays in review and the monitor shows why (different editions, no clear year, a title that fails the screen, or sizes too far apart). Publication is described in `COLLECTED-PUBLICATION.md`.
