# Avrana collected-edition acquisition MVP

Local implementation, 2026-11-21. Branch `avrana/collected-acquisition-mvp`, based on the deployed Avrana fork `83db79220ec2eab0c2176e65aec4c09e8502301b`. No production code, database, configuration, acquisitions or library files were changed during implementation.

## What is implemented

This is an actual acquisition lane inside Omnibus, not a virtual volume or an archive made by joining singles:

1. Select one of three reviewed publisher editions.
2. Verify its exact collected catalog item against ComicVine.
3. Search with Omnibus's configured Prowlarr indexers/categories, retaining the edition title. No whole-series request expansion or DDL fan-out occurs.
4. Select a short-lived, server-held release observation. Downloader URLs are encrypted with Omnibus's existing AES-GCM secret storage and excluded from API responses.
5. A session-authenticated administrator explicitly approves a staged transfer through the existing `DownloadService` and configured SAB client.
6. Reconcile the durable SAB job id, or recover a lost submission receipt by its unique job name.
7. Validate the separately staged CBZ or supported CBR's integrity, every decoded image, metadata identity and SHA-256. Hold missing/conflicting identity for review.

The pilot stops at a staged, checked archive. It does **not** publish into Komga/Core, claim complete story coverage, migrate progress, suppress singles or retire files. A validated metadata id is not proof that the archive actually contains every advertised story. `coverageVerified` remains false and `requiresContentReview` remains true.

## Review UI and feature switches

The opt-in page is `/collected-acquisitions`. It supports member search/selection and administrator transfer/reconciliation/validation. It reuses normal Omnibus sessions. Core can use the existing on-behalf mechanism for intent creation, search and selection; that mechanism cannot approve a transfer or borrow an accompanying admin cookie.

Both switches default off:

| Setting | Meaning |
|---|---|
| `OMNIBUS_COLLECTED_ACQUISITIONS=on` | Exposes the page and API. |
| `OMNIBUS_COLLECTED_TRANSFERS=on` | Allows explicit administrator-approved submissions. Searching does not require this. |
| `OMNIBUS_COLLECTED_SAB_CLIENT` | Existing DownloadClient id, type `sab`. |
| `OMNIBUS_COLLECTED_SAB_CATEGORY` | Dedicated category, absent from **every** normal downloader category list. |
| `OMNIBUS_COLLECTED_STAGE_ROOT` | Existing absolute staging directory, separate from all libraries, watched and unmatched roots. |

Do not set these against production as part of testing. The additive `CollectedAcquisition` model requires the normal Prisma generation/schema rollout before enablement. No schema push was made against production. The existing container's startup schema-push behavior must be reviewed with a current configuration/database backup before an approved deployment.

## Staging requirements

SAB's dedicated category must already exist. Its absolute directory must match the real staging root visible to Omnibus; remote/local path remapping is deliberately unsupported in this pilot. Category scripts must be absent/`None`; enabled SAB sorters are refused. The stage and all configured library/watched/unmatched roots must exist so missing mounts fail closed. A symlink cannot turn a stage into a library path.

Keep that category/configuration fixed through the pilot. The adapter checks category scripts, global pre-queue scripts and sorting. An external watcher or administrator-installed extension still needs separate review.

Staged submissions use file upload only, `script=None`, and `pp=2` (repair/unpack, without deleting the transport files). These options and returned `nzo_ids` follow [SAB's API contract](https://sabnzbd.org/wiki/configuration/4.2/api). The staged lane has **no addurl fallback** after an addfile timeout: SAB may already have accepted the first upload. Existing ordinary download behavior remains unchanged.

The normal Omnibus Request and Issue tables are never written by this lane. A staged job's category is not among normal importer categories, and its destination is outside scanner/watched roots. No library path, raw download URL or publish destination can be supplied in the new API body.

## Exact identity and state

| Reviewed seed | Singles series | Collected series/item | Contents |
|---|---|---|---|
| `absolute-batman-the-zoo` | CV 160294 | CV 167340 / 1136229 | #1–6 |
| `nightwing-leaping-into-the-light` | CV 92569 | CV 148290 / 972359 | #78–83 |
| `invincible-family-matters-original` | CV 17993 | CV 39340 / 265714 | #1–4 |

This small registry is a reviewed pilot seed, not a replacement canonical catalog. Core remains the intended owner of the full edition/component graph. In particular, the newer seven-issue Invincible volume is not the original four-issue Family Matters product. A catalog item #1 is never substituted for canonical story #1, and no print ISBN is inferred for an uninspected digital file.

```mermaid
stateDiagram-v2
    [*] --> REVIEW: idempotent intent
    REVIEW --> SELECTED: choose unexpired candidate
    SELECTED --> REVIEW: change release before submission
    SELECTED --> SUBMITTING: admin approval and staging preflight
    SUBMITTING --> DOWNLOADING: unique SAB receipt or job-name recovery
    DOWNLOADING --> STAGED: completed job in isolated stage
    DOWNLOADING --> FAILED: observed failure
    STAGED --> VALIDATED: archive checks and exact metadata identity
    STAGED --> HELD: readable archive with unknown/conflicting identity
```

Archive/transport failure leaves the staged file and intent available for operator review. No automated cleanup or destructive reset exists. A submission with no observed receipt remains `SUBMITTING`: absence from a bounded SAB observation does not prove no job exists. The operator reconciles; the service never silently submits again. History retention or renamed jobs can therefore require manual reconciliation.

The unique `(userId, idempotencyKey)` binds a request to an immutable target fingerprint/revision. Reusing the key for another edition conflicts. A separate unique release reservation prevents another intent, even under a different key, from selecting the same indexer release. Reservation uses the server's indexer/GUID observation, or URL digest where no GUID exists. It does not prove that two differently named releases contain different content; that remains Core's future reconciliation responsibility.

Approver id/time, exact target, release selection, downloader client/category/job identity and validation receipt persist across restarts. Actor ids intentionally do not cascade with account deletion, so a possibly submitted external job does not lose its receipt/reservation. Fresh owner permissions are required for search, selection and submission. Administrators can still observe/check existing jobs after owner access is revoked. This MVP keeps the latest state/receipt; a full append-only lifecycle event ledger remains future work.

## API for Core

Single exact route: `GET/POST /api/collected-acquisitions`. Existing service headers are `X-Api-Key` and `X-Omnibus-User`; no new credential is created here. They resolve the named non-admin member and recheck current Request permission. GET returns that member's intents, or one `?id=...`; a session-admin may review all. Cross-origin browser POSTs are refused. Errors never echo provider/client exception URLs.

```json
{"operation":"create","idempotencyKey":"core-stable-intent-id","pilotId":"absolute-batman-the-zoo"}
```

Subsequent bodies use the returned `id`:

```json
{"operation":"search","id":"<intent-id>"}
{"operation":"select","id":"<intent-id>","candidateId":"<server-observation-id>"}
{"operation":"changeSelection","id":"<unsubmitted-intent-id>"}
```

Administrator session only, with transfers explicitly enabled for submission:

```json
{"operation":"submit","id":"<intent-id>","authorizedSource":true}
{"operation":"reconcile","id":"<intent-id>"}
{"operation":"validate","id":"<staged-intent-id>"}
```

Candidates expire after 15 minutes. An expired selected release can be changed/researched only before submission. Catalog/discovery failures are errors rather than empty successful search results. The candidate screen checks title/volume markers to reject obvious singles, annuals and packs; it does not assert semantic equivalence or source entitlement. Automatic source fallback, purchases and arbitrary direct URLs are excluded.

## Archive checks and limits

The validator reads ZIP entries sequentially using `yauzl`, checks CRC and declared/actual lengths for each file, and fully decodes each page with Sharp. It hashes the source and checks for changes during inspection. It rejects unsafe paths, symlinks, duplicate names, encrypted entries, nested archives, active content, unreadable images and oversized expansion. Current limits: 2 GiB archive/expanded content, 32 MiB per entry, 4,096 entries, 2,048 pages and 32 million pixels per decoded image. Nothing is extracted into the library.

CBR support is limited to single-volume RAR5, non-solid, unencrypted archives with explicit size/CRC metadata and dictionaries at most 32 MiB. The installed `lsar` supplies a bounded JSON listing; `unrar p` streams one exact named entry at a time with shell execution, password prompts, configuration files and listfile expansion disabled. All entry sizes/CRCs and every page decode are checked. Unsafe paths, links, nested/active content, wildcards, resource forks and excessive expansion are rejected before decompression. Entry, byte, pixel and subprocess/deadline limits apply. Original files stay untouched. Older RAR formats, solid/encrypted CBR, PDF and EPUB remain unsupported. Outer RAR/ZIP transport sidecars retained by SAB's `pp=2` stay untouched and are counted in the receipt; they are not counted as additional comic books. Multiple comic deliverables are held as ambiguous. The validator never expands a nested archive into the filesystem.

CBZ metadata must identify the exact collected ComicVine item and matching catalog number; a known non-English language is held. Missing metadata is held. Blank language metadata is not a proof of English. Unknown bonus/variant material and issue page boundaries remain content-review questions even after successful archive checks.

## Verification

Tests use fixtures and temporary directories only:

```text
node node_modules/prisma/build/index.js generate
node node_modules/vitest/vitest.mjs run __tests__/integration/collected-acquisition.test.ts __tests__/lib/collected-archive.test.ts __tests__/api/collected-acquisitions.test.ts __tests__/app/collected-review.test.tsx --pool=forks --maxWorkers=1
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

The integration test creates its own fresh SQLite database under `.test-tmp/`, using only that database URL for Prisma schema setup. It uses actual Prisma persistence, encryption, HTTP NZB upload and CBZ decoding, with loopback Prowlarr/SAB fixtures. The fixture SAB creates a synthetic archive; it is not a real NNTP transfer or a live SAB daemon. A deliberate lost upload response proves job-name recovery without a second submission. Concurrency and distinct-key release reservations are exercised. A synthetic original issue's file, catalog id and reading-progress row are asserted unchanged.

Observed results: **35 feature regression tests, one real-SAB transfer test and 48 existing middleware/on-behalf/downloader/importer tests passed**. New-source/test ESLint and TypeScript passed. The additive schema also validates for PostgreSQL; real persistence tests used SQLite, not a running PostgreSQL server.

The real daemon was official SAB **4.2.2**, matching Avrana's version, running privately on Windows/Python 3.12.3. Omnibus uploaded an NZB; SAB fetched a generated yEnc article from a loopback NNTP server, assembled the CBZ, ran `Repair:True, Unpack:True, Delete:False, Script:None`, and staged it. The actual received file SHA-256 matched the generated source; both image pages decoded. No external news server or production acquisition was involved. Windows/Linux and Node-version differences remain part of the Linux image gate.

That real test found and corrected two assumptions in the mock: a missing empty sorter section returns `config: {}` on SAB 4.2.2, and activation is `is_active`, not `enable`. An empty section is accepted only for the verified version; malformed responses/unknown versions still fail closed. Global pre-queue scripts are now refused too. Four regression checks cover these contracts.

The repeatable runner is `scripts/collected-sab-sandbox.py`; the opt-in test is `__tests__/integration/collected-real-sab.test.ts`. Download the official 4.2.2 source, verify archive SHA-256 `dbfa3cf1afe9de41d0b7d5ca03796dd3dee45a4acb4ecf7600d46843d5b02444`, create a dedicated Python venv, install that release's requirements, and pin `setuptools==80.9.0` (the old release requires `pkg_resources`). Then run:

```text
python scripts/collected-sab-sandbox.py --sab-source <explicit-official-4.2.2-source> --python <isolated-venv-python>
```

It binds only loopback, generates a synthetic comic, disables browser/tray/desktop notifications, and shuts down only its own SAB child. Private config/API keys/logs remain in the ignored `.test-tmp/` directory, also excluded from Docker contexts. Only sanitized receipts belong in the research package. The real test skips unless its generated descriptor is explicitly supplied.

Next's production build completed with exit 0 using the fixture database, transfers disabled and a deliberately unavailable loopback Redis endpoint. The default sandbox attempts failed with Windows `EPERM` while creating generated directories. The successful controlled retry used an approved unsandboxed local process, one build worker and a temporary output-directory override under `.next/`; those config changes and Next's generated tsconfig edit were restored. It compiled the application, generated all 88 pages and completed build tracing. Existing Edge-runtime logger/path warnings and expected fixture Redis connection-refused logs were observed. Next's existing configuration skips its built-in lint/type checks, so the independent TypeScript/ESLint passes are the relevant gates. No physical-device or production acquisition acceptance has occurred.

## Next gate

The real-SAB contract gate passed. The next gate is building/attesting the Linux image and approving the exact production rollout. This development device has no Docker CLI; building on Avrana would itself write host/Docker state and needs separate approval under its read-only boundary.

The old image's startup runs `prisma db push --accept-data-loss`. An offline schema comparison confirms that blindly starting the old image against the new schema would drop `CollectedAcquisition`. The reviewed additive SQLite DDL is in `docs/pilot/migrations/20261121-collected-acquisition.sql`; it is not applied automatically by this patch. An approved pilot must take a consistent backup and bypass automatic schema sync on both pilot startup and binary rollback, preserving the receipt table. Prefer disabling the flags as the first rollback step.

No acquisition has been made on production. After a separately approved rollout and source selection, the first real publisher-book transfer should target The Zoo and retain all originals.

Komga/Core publication, issue-boundary review, progress mapping, scheduled new-edition discovery and retirement are subsequent milestones. They must not be inferred from the `VALIDATED` state or silently added to the ordinary importer.
