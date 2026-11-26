# Collected-edition publication

This is the publication step of the Avrana single-issue to TPB pipeline. It copies a checked, staged collected edition into its owned series folder under the Omnibus library branch, registers the series in the quiet-arrivals ledger so the import does not show in "New to Avrana", and (optionally) asks Komga to index it and applies edition metadata.

It is **off by default**. Originals (single issues) are never moved, modified or deleted. The staged download is never moved or deleted. There is no retirement logic. Nothing in this lane deletes a published archive.

## What gets published

- `VALIDATED` intents: the archive's embedded ComicInfo identifies the exact collected item. Published automatically once publishing is on.
- `HELD` intents (readable archive, `identityVerified=false`): published only after an administrator uses **Approve identity** on `/collected-acquisitions` with a short note. Approval records the approver, time, note and the exact staged SHA-256 (re-hashed at approval time; refused if it changed). It is refused for members and for API-key/on-behalf callers. `coverageVerified` is never changed, and the acquisition row is not modified. If the staged archive is later replaced and re-checked, the old approval no longer matches and the entry is held as `approval_stale` (before anything is copied). An administrator can approve again from that state only; the new file is re-hashed first and the new approval (approver, time, note, hash) is recorded and audited.
- The scheduler still treats `HELD`, `VALIDATED` and published editions as owned, so it never reacquires them.

## Layout

One series folder per reviewed run, below the publish root:

```text
<publish root>/<publisher>/<series folder>/<Series> - <NNN> - <Volume title>.<original extension>
/data/library/Image/Invincible - Collected Editions (Original TPBs)/Invincible - 005 - The Facts of Life.cbr
```

The original archive extension is kept; nothing is repacked. Built-in layouts exist for Invincible (Image) and Absolute Batman (DC Comics), matching the folders the earlier host operator created. A Core catalog run can supply `publication: {publisher, folder, series, komgaSeriesTitle?, publisherName?, language?}`. A run without a layout waits with "no library folder is set for this series"; nothing is guessed.

Each series folder carries `avrana-edition-publication.json`, a multi-volume ownership marker (`version: 2`, a `volumes` list of plan hash, file name, SHA-256, size, item id). It is replaced atomically (exclusive temp file in the same folder, fsync, rename). The earlier single-plan marker (`{plan_sha256, edition_id, created_at, policy}`) is accepted as Avrana ownership and upgraded the first time a volume is added; the old object is kept verbatim under `legacy`. A folder that exists without a marker is never written into, with one exception: a folder that holds nothing but this lane's own leftovers (an `.avrana-<hash>.partial` or `.avrana-marker-<uuid>.tmp` file, or nothing at all), as left by a crash or a failed write between creating the folder and writing its first marker, is claimed and marked. Any other content keeps the entry held as `destination_unowned`.

## States

| State | Meaning | Monitor words |
|---|---|---|
| `PLANNED` | Journal entry exists; plan computed on the next pass | Waiting to publish |
| `LEDGERED` | Series path registered in the quiet ledger | Copying |
| `COPIED` | Final file exists (or an earlier one was adopted); marker updated | Copied, waiting for Komga |
| `INDEX_REQUESTED` | Komga scan requested; waiting to see the book | Waiting for Komga to index |
| `INDEXED` | Komga series and book ids bound (also into the ledger record) | In Komga |
| `METADATA_APPLIED` | Series title/publisher/language and book title/number/ComicVine link set, with locks | In Komga |
| `PUBLISHED` | Done | Published |
| `WAITING` (reason, resume state) | A condition outside Omnibus; retried every pass | Waiting: ... |
| `HELD` (reason) | Needs a person; never retried automatically | Held: ... |
| `ADOPTED_UNVERIFIED` | A hand-made copy of this volume exists but cannot be proven identical; journal only | Published earlier by hand, not verified |

Wait reasons: `copy_in_progress`, `komga_unconfigured`, `komga_key_unreadable`, `komga_unreachable`, `komga_rejected`, `ledger_unconfigured`, `ledger_missing`, `ledger_malformed`, `ledger_unwritable`, `ledger_busy`, `ledger_full`, `ledger_conflict`, `low_space`, `destination_unmapped`, `destination_unwritable`, `source_unavailable`, `publish_unconfigured`.
Hold reasons: `destination_conflict`, `destination_unowned`, `partial_retained`, `source_changed`, `marker_malformed`, `plan_changed`, `link_unsupported`, `path_refused`, `approval_stale`, `komga_ambiguous`.

The plan hash binds acquisition id, item id, revision, staged SHA-256, size and the relative destination. Every step re-observes the filesystem, ledger and Komga, so a crash at any point resumes without a second download or copy:

1. **Plan + ledger.** Refuses roots that are not canonical directories, paths outside the publish root, any symlink between the root and the target, publish/stage overlap, and folders without a marker. Registers `series_path` (Komga's view) in the ledger. The ledger is written only under a `quiet.json.lock` file, via temp file, fsync and rename; all other records and unknown fields are preserved. A malformed, oversized (over 1 MiB or 1000 records), symlinked or missing ledger is never rewritten: publication waits. If the path is already registered (for example by Core), no write is needed, so a read-only ledger still works for that series.
2. **Copy.** Requires 10 GiB free plus the file size. Copies into an exclusive `.avrana-<plan hash>.partial`, fsyncs, re-verifies SHA-256, size and source stability, **re-reads and validates the ledger**, then creates the final name with a hard link (never overwrites) and removes only its own partial. A partial younger than 15 minutes (by modification time) may belong to a copy still running in an overlapping pass, so the entry waits (`copy_in_progress`); an older partial is retained and the entry is held (`partial_retained`). A partial is never truncated or adopted. The worker lease (10 minutes) is renewed by compare-and-swap before the copy, every 30 seconds while copying, before the final re-hash and after it, and before archive validation; a lost lease aborts the copy before the final name exists. A crash after the link is recognized (identical bytes, same inode) and finishes without copying again.
   The ledger lock `quiet.json.lock` contains `{pid, token, created_at}` and is created with exclusive create (`wx`). A lock older than five minutes (by `created_at` and modification time) is treated as stale: it is renamed aside, its content is checked to be the same stale lock, a new lock is created with `wx`, and the ledger is re-read under it. If anything is in doubt (the lock changed while being moved, another writer won the race, the lock is unreadable) publication waits as `ledger_busy`. Only the holder's own lock (matching token) is removed. Core and legacy Home only read `quiet.json`. **Any other writer, including a person editing it by hand, must take `quiet.json.lock` the same way** (exclusive create, write within five minutes, temp file plus rename, then remove only its own lock).
3. **Komga.** Without configuration the entry waits as `komga_unconfigured` after the file step (this is the production behavior today). Once configured, a pass first looks for the book (Komga's own periodic scan may already have found it), otherwise requests `POST /api/v1/libraries/{id}/scan?deep=false` and observes later, rescanning every 30 passes. The book is matched by exact decoded path. Fields someone already locked in Komga with a different value are left alone.

At most one journal entry is advanced per `COLLECTED_RECONCILE` pass (bounded to 8 steps), after the acquisition work and inside the same lease. Entries waiting only for Komga are skipped while Komga is unconfigured, so other volumes still get their file step.

## Adoption of earlier hand publications

When a series folder already holds a file for the same volume (`<Series> - 0*<N> - *.cbz|cbr`, any extension, for example the old operator's repacked `.cbz`):

- Identical bytes at the exact destination name: adopted (`adopted_identical`), no copy.
- Different name or bytes: adopted as verified (`adopted_verified`) only when proven by the marker plus an old plan receipt from `OMNIBUS_COLLECTED_ADOPTION_PLANS_DIR`: the plan's Python `json.dumps(sort_keys=True, separators=(',', ':'))` SHA-256 (or an applied result receipt's `plan_sha256`) equals the marker's `plan_sha256`, its `identity_review` is `cover_and_story_pairs_reviewed`, and its destination file name, series folder, SHA-256, size and edition id match. Verified adoptions continue through the ledger and Komga steps without copying; this also applies to `HELD` intents, because the earlier operator recorded a human identity review.
- Otherwise: `ADOPTED_UNVERIFIED`, journal only. The file, the marker and the ledger are not touched, and the volume is never copied again.

Root-owned files left by the earlier operator are only read; nothing is chmodded or renamed.

## Switches and environment

| Setting | Meaning |
|---|---|
| `OMNIBUS_COLLECTED_PUBLICATION=on` | Required. Exposes the journal, the Approve identity action and the publishing toggle. Default off. |
| Saved toggle on `/collected-automation` | "Turn on publishing" / "Pause publishing" (admin session, audited). Required in addition to the switch. |
| `OMNIBUS_COLLECTED_AUTOMATION=on`, `OMNIBUS_COLLECTED_ACQUISITIONS=on` | The existing worker that runs `COLLECTED_RECONCILE`. Publication may run while the acquisition policy is paused. |
| `OMNIBUS_COLLECTED_PUBLISH_ROOT` | Omnibus's view of the publish root, e.g. `/data/library`. Must be a canonical existing directory, not overlapping the stage. |
| `OMNIBUS_COLLECTED_KOMGA_PATH_PREFIX` | Komga's view of the same root, e.g. `/avrana_media/avrana_media/comics`. Komga path = prefix + path relative to the publish root. |
| `OMNIBUS_COLLECTED_QUIET_LEDGER_FILE` | Absolute path of the quiet-arrivals ledger. Defaults to `quiet.json` beside `OMNIBUS_COLLECTED_CATALOG_FILE`. The file must already exist (at least `{"version":1,"records":[]}`). |
| `OMNIBUS_COLLECTED_STAGE_ROOT` | Existing setting; publication reads the staged archive from here. |
| `OMNIBUS_COLLECTED_ADOPTION_PLANS_DIR` | Optional, read-only folder of the earlier operator's plan/result JSON files, used only to prove adoptions. |
| `OMNIBUS_COLLECTED_KOMGA_URL` | Optional. Komga base URL (http/https, no credentials). |
| `OMNIBUS_COLLECTED_KOMGA_LIBRARY_IDS` | Optional. Comma-separated Komga library ids to scan and search. |
| `OMNIBUS_COLLECTED_KOMGA_KEY_FILE` | Optional. Absolute path of a file holding a Komga API key (sent as `X-API-Key`). Read on each use; never stored in the database, logged or returned. All three Komga settings are needed, otherwise Komga is treated as unconfigured. |

No Komga key is approved today, so leave the three Komga settings unset.

## Host mounts (Avrana)

Omnibus runs as uid/gid 1000.

| Host path | Container path | Mode |
|---|---|---|
| `/mnt/avrana_media/comics_omnibus/library` | `/data/library` | rw (already) |
| `/mnt/avrana_media/incoming/avrana-tpb-stage` | stage root (existing) | ro is fine |
| `/srv/avrana-editions` (holds `quiet.json`) | e.g. `/srv/avrana-editions` | **rw** (owner approved; currently ro). The directory must be writable for the lock and temp files, not only the file. |
| old operator plan receipts | `OMNIBUS_COLLECTED_ADOPTION_PLANS_DIR` | ro, optional |
| Komga key file | `OMNIBUS_COLLECTED_KOMGA_KEY_FILE` | ro, optional, mode 600 |

The publish root must be on one filesystem with the series folders (hard links are used for the no-overwrite final step; `link_unsupported` holds the entry otherwise).

## Database

The additive `CollectedPublication` model is in `prisma/schema.prisma`; the image's startup `prisma db push` creates it. The reviewed SQLite DDL is `docs/pilot/migrations/20261125-collected-publication.sql`. Take a backup before the first start. Never roll back by starting an older image with automatic schema push: it would drop this journal and `CollectedAcquisition`.

## Rollback

Turn publishing off: "Pause publishing", or unset `OMNIBUS_COLLECTED_PUBLICATION`. Nothing is deleted: published files, markers, ledger records and journal rows stay. With the switch off the monitor and review page behave exactly as before and the journal table is not read.

## Operator checklist for enabling

1. Back up the Omnibus database, the ledger file and the series folders' markers.
2. Confirm the new image is deployed and `CollectedPublication` exists.
3. Make `/srv/avrana-editions` rw for uid 1000 and confirm `quiet.json` is valid JSON with `version: 1`.
4. Set `OMNIBUS_COLLECTED_PUBLISH_ROOT=/data/library`, `OMNIBUS_COLLECTED_KOMGA_PATH_PREFIX=/avrana_media/avrana_media/comics`, `OMNIBUS_COLLECTED_QUIET_LEDGER_FILE=<container path of quiet.json>`, and optionally `OMNIBUS_COLLECTED_ADOPTION_PLANS_DIR`. Leave the Komga settings unset.
5. Set `OMNIBUS_COLLECTED_PUBLICATION=on` and restart.
6. On `/collected-automation`, choose "Turn on publishing". Watch `/collected-monitor`: the Zoo and Invincible Vol. 1 should show as recognized (verified, or "Published earlier by hand, not verified"); validated volumes go to "Copied, waiting for Komga".
7. Check one new file on the host, its marker entry and its ledger record; confirm Home does not list it as new after Komga's own scan.
8. Approve held identities one at a time on `/collected-acquisitions` after checking cover and stories.
