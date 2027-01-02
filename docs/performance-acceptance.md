# Sync performance optimization verification · 2027-01-02

**Automated performance budgets, fault-injection suites, Chrome settings-DOM checks, and disposable-folder live API contracts passed on the production bundle. Physical two-device acceptance remains open.** This report verifies the [performance optimization specification](https://github.com/XiHanShui/Obsidian-Google-Drive/issues/34) and [final verification ticket](https://github.com/XiHanShui/Obsidian-Google-Drive/issues/46) across tickets `#35`–`#46`.

## Reproduce the checks

Compare clean checkouts of the `#35` baseline (`af020be13878b458d57bca79bdea12344bc1de56`) and the integrated build using the same lockfile dependencies (`Node v26.8.1`, `npm 11.19.0`, `Vitest 4.1.12`). Run:

```bash
npm test && npm run lint && npm run smoke && npm run test:buttons
```

`npm run smoke` runs `tsc -noEmit -skipLibCheck` and `node esbuild.config.mjs production` to compile `main.js`, then executes the packaged Vitest suite against the built `main.js` artifact. Identify release assets with `shasum -a 256 main.js manifest.json styles.css`.

| Check | Result |
| --- | --- |
| Regular unit & integration tests (`npm test`) | 336 passed in 21 files |
| Packaged smoke scenarios (`npm run smoke`) | 152 passed in 1 file (`tests/packaged.smoke.ts`) |
| Chrome settings-DOM tests (`npm run test:buttons`) | Passed on both modern (`1.13.0+`) and legacy host API branches |
| ESLint (`npm run lint`) | Passed with 0 errors and 0 warnings |
| TypeScript & production build (`npm run build`) | Passed cleanly |
| `main.js` size & SHA-256 | `244,052 B` · `d8ec0d29fb6ed608011eb97dac0d6b5bbb1142775fc5f69cc698dc1ddd0b3feb` |
| `manifest.json` SHA-256 (`0.2.0`, `isDesktopOnly: false`) | `bccc18d719f42c5104db7767e17ae7f1aca27564136d8309b570345f760faf72` |
| `styles.css` SHA-256 | `085a95bc5d2db3f9ae9d7d0b3f57dbfab0a1b6400c20f1ef9479ea1becfd0948` |

## Measured before vs after metrics

All figures below were measured on the packaged `main.js` smoke harness (`tests/smoke-host.ts`) with `driveIO`, `stateIO`, `bodyReads`, and `vault.getAllLoadedFiles` probes reset immediately before each operation. Baseline figures come from `#35` (`af020be`); integrated figures come from the current production bundle (`main.js` above). Byte figures marked `~` vary by ±1–6 B due to base36 `state.revision` and multipart upload boundary suffixes.

| Scenario | Drive Requests | Drive Sent (B) | Drive Received (B) | State Reads (# / B) | State Writes (# / B) | Local Body Reads (#) | Vault Scans (`getAllLoadedFiles`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **1. Idle poll** (337-note vault, steady state) | `1` → **`1`** | `0` → **`0`** | `41` → **`41`** | `1 / ~70,696` → **`0 / 0`** | `1 / ~296` → **`0 / 0`** | `0` → **`0`** | `1` → **`0`** |
| **2. Single edited note** (337-note vault, 1 edit) | `5` → **`2`** | `~258` → **`~261`** | `508` → **`227`** | `1 / ~70,695` → **`0 / 0`** | `1 / ~70,693` → **`1 / ~175`** *(404× less)* | `2` → **`2`** *(0 reconcile)* | `1` → **`1`** |
| **3. Folder rename** (183 notes, `Box/` → `RenamedBox/`) | `8` → **`3`** | `21` → **`21`** | `63,467` → **`268`** *(237× less)* | `1 / ~38,146` → **`0 / 0`** | `1 / ~39,438` → **`1 / ~17,873`** | `183` → **`0`** | `1` → **`1`** |
| **4. Single-file sync** (depth 3, `a/b/c/note.md`) | `20` → **`2`** *(10× fewer)* | `~261` → **`~255`** | `2,347` → **`229`** *(10.2× less)* | `2 / ~2,218` → **`0 / 0`** | `1 / ~1,110` → **`1 / ~161`** *(6.9× less)* | `2` → **`2`** | `0` → **`0`** |
| **5. Two-way conflict** (1 synced note, both sides edited) | `12` (+1 `/token`) → **`4`** | `~616` → **`~323`** *(0 copy-upload bytes)* | `~1,862` → **`720`** | `2 / ~509` → **`0 / 0`** | `2 / ~2,006` → **`2 / ~1,227`** | `4` → **`4`** | `1` → **`1`** |

Additional measured footprint and throughput reductions on the packaged bundle:

- **Snapshot disk size (337-note fixture)**: `~70,696 B` (legacy v2) → **`31,256 B`** (compact v3, **2.26× smaller** / −55.8%).
- **First idle poll advancing cursor (`initial → next`)**: `1` Drive request (`41 B`), `0` vault scans, `0` body reads, `0` state reads, `1` cursor write (`296 B`); all subsequent unchanged polls do **`0` writes**.
- **Cold-start listing (`drive.file`, 337 items across depth 3)**: **`1`** `files.list` call (`q=trashed=false`), falling back to BFS automatically when `>50%` of page 1 lies outside the bound root.
- **Bulk metadata (30 folder creates / 20 moves)**: **`1`** `POST /batch/drive/v3` HTTP request for 30 folder creates, and **`2`** `POST /batch/drive/v3` HTTP requests (`batchGetNodes` pre-verification + `batchMoveOrRename`) for 20 moves, instead of 30 / 40 individual calls.
- **Opt-in bootstrap snapshot cold start (319 files, 1 newer file, non-conflicting draft)**: **`2`** media GET requests (`1` snapshot archive + `1` incremental tail file) instead of `319` individual downloads (**159.5× fewer media downloads**).

## Verification matrix (all 14 scenarios from Issue #34)

Every required observable scenario from Issue `#34` is locked by automated tests on the built `main.js` bundle (`tests/packaged.smoke.ts`) and backed by deterministic fault-injection unit suites:

| # | Scenario (Issue #34) | Observed result & exact test evidence |
| --- | --- | --- |
| 1 | **Idle poll on 337-note vault** | `0` vault scans, `0` body reads, `0` state reads, `0` state writes, `1` Drive request (`/drive/v3/changes`, `41 B`). Verified by packaged `records baseline performance budgets...` and `short-circuits idle polls in O(1) on 337 notes and resumes full planning on local edits, remote changes, or retry after error`. |
| 2 | **Single edited note sync (337-note vault)** | `2` Drive requests (`/drive/v3/changes` + `/upload/drive/v3/files/id0`, zero `/about`, zero `requireRoot`, zero pre-PATCH `GET`), `0` state reads, `~175 B` (`< 300 B`) WAL append, `0` post-sync reconcile reads. Verified by packaged `records baseline performance budgets...`, `suppresses plugin self-write events without reconcile body reads...`, and `tests/self-writes.test.ts`. |
| 3 | **Single new note sync × 3 sequential runs** | `generateIds?count=1000` called once on run 1 and `0` times on runs 2–3; `0` `/about` calls; both caches invalidated on credential rotation and cross-account mismatch blocks writes. Verified by packaged `reuses cached accountId and plugin-scoped count=1000 ID pool across syncs, and clears both on credential change` and `tests/drive-client.test.ts`. |
| 4 | **Folder rename (183 notes across 10 folders)** | `0` vault body reads (down from 183/366), `0` `listSubtree` calls, `1` Drive `PATCH` rename, followed by O(1) idle poll on new paths. Verified by packaged `renames a 183-note 10-subfolder directory with 0 body reads, 0 subtree listings and 1 Drive rename while keeping folder-trash subtree checks` and `tests/safety.test.ts`. |
| 5 | **Folder delete (destructive)** | Still executes full Drive subtree verification before `trashFile` and blocks deletion if another device added an unlisted child. Verified by packaged `renames a 183-note 10-subfolder directory...` (trash phase), `protects an unlisted new child on the final subtree check even when the count limit is off`, and `tests/safety.test.ts`. |
| 6 | **Single-file sync at depth 3** | `2` Drive requests (`/drive/v3/changes` + `/upload/drive/v3/files/deep`, down from `20`), `0` vault scans, succeeds despite unrelated duplicate Drive names, unreadable local attachments, and pending remote changes without advancing the vault cursor; matches vault conflict behavior. Verified by packaged `syncs a depth-3 note via incremental changes in 2 requests, isolated from unrelated duplicates, unreadable files, and pending remote changes` and `resolves two-way conflicts via server-side files.copy...` (part 2). |
| 7 | **Two-way conflict on 1 file** | `4` Drive requests (down from `12–15`), `0` upload bytes for remote conflict copy via `POST /files/{id}/copy` (`< 200 B` JSON metadata even on 32 KiB remote file), both local and Drive copies MD5-verified across vault sync, single-file sync, and opt-in Markdown auto-merge; aborts safely before overwriting original if copy fails or MD5 mismatches. Verified by packaged `resolves two-way conflicts via server-side files.copy in <= 4 Drive requests with 0 copy upload bytes across vault, single-file, and Markdown auto-merge (#41)`, `stops safely without overwriting the original Drive file if server-side conflict copy fails or returns an unverified checksum`, and `tests/review.test.ts`. |
| 8 | **Concurrent edit race during optimistic `PATCH`** | Fast path `+1` version takes `2` requests (`4` for 3-file batch); benign async Drive version drift (`+2` with backdated `modifiedTime`, live contract Quirks 1 & 2) yields `0` false conflict copies; real concurrent edit rescues exact prior revision locally & on Drive; unrecoverable failure halts cursor, emits EN/ZH warning notice even on auto-sync, and records `revisionRescue` in Sync log. Verified by packaged `handles optimistic PATCH fast path, benign async version drift, concurrent revision rescue, and unrecoverable failures (#42)` and `tests/executor.test.ts`. |
| 9 | **Cold-start initial list (`drive.file`, 337 items, depth 3)** | `1` `files.list` call (`q=trashed=false`) filters out foreign items cleanly; aborts flat pagination and falls back to BFS when `>50%` of page 1 is outside root. Verified by packaged `lists a 337-item depth-3 vault in 1 files.list call under drive.file and falls back to BFS when >50% is outside root (#43)` and `tests/drive-client.test.ts`. |
| 10 | **Bulk transfer (319 small files) with AIMD & 429 burst** | Desktop ramps concurrency `>4` (up to `16`), halves immediately on `429` burst, mobile bounded to `4–8`, `≥5 MB` files strictly serial (`peakDuringLarge === 1`), zero media sent via `/batch/drive/v3`. Verified by packaged `scales AIMD concurrency >4 for 319 small files, halves on 429 burst, bounds mobile, and keeps >=5 MB serial (#43)` and `tests/aimd.test.ts`. |
| 11 | **Bulk metadata (30 folders / 20 moves) via Batch API** | `30` folder creates execute in `1` `POST /batch/drive/v3` call, and `20` moves execute in `2` `POST /batch/drive/v3` calls (`batchGetNodes` + `batchMoveOrRename`); mixed `200 + 429 + 404` partial batch retries ONLY the `429` item without duplicating succeeded siblings and reports `404`. Verified by packaged `batches 30 folder creates and 20 moves into single /batch/drive/v3 calls and retries only 429 in mixed partial batches (#43)` and `tests/batch.test.ts`. |
| 12 | **Adaptive polling & focus/blur** | Active `25 s` cadence backs off `50 s → 100 s → 200 s → 300 s` with O(1) idle polls, resets to `25 s` on activity, suspends to `0` timers when `hidden`, wakes immediately on `visible`/`focus`/`online` with cooldown, supports fixed-interval toggle; `3 s` edit debounce + immediate flush on `active-leaf-change`/`blur` without overlapping syncs; automatic pause and manual mode respected. Verified by packaged `runs adaptive polling with O(1) idle backoff, hidden suspension, online/focus wake cooldown, and fixed-interval toggle (#44)`, `supports 3-second edit delay and flushes pending edits promptly on note switch or window blur without overlapping syncs (#44)`, and `tests/lifecycle.test.ts`. |
| 13 | **WAL crash recovery & v2→v3 upgrade** | Legacy v2 `local-state.json` + `local-cursor.json` loads cleanly with `0` spurious uploads and `0` idle writes, upgrades automatically to compact v3 (`< 55%` size) on first mutation while removing legacy cursor, appends `< 300 B` WAL deltas thereafter, and recovers safely from truncated WAL tails and interrupted compaction (`.previous` only) with localized EN/ZH Sync log warnings. Verified by packaged `upgrades a legacy v2 local-state.json + cursor cleanly to compact v3 + WAL and localizes partial WAL recovery warnings (#46)`, `recovers from a truncated WAL tail and interrupted compaction on restart in the packaged plugin`, and `tests/sync-store.test.ts`. |
| 14 | **Opt-in bootstrap snapshot (P2)** | Disabled by default (`0` snapshot requests, uploads, downloads, or vault files); enabled publishes hidden `.gdrive-sync-bootstrap.v1.gz` in Drive root (keeping all plain Drive files intact), accelerates 319-file cold start to `1` snapshot download + `1` incremental tail download while preserving local drafts and recovery copies, supports EN/ZH manual Maintenance refresh and 24h cooldown, and falls back transparently to per-file download on corrupted/invalid archives. Verified by packaged `creates, uploads, and downloads zero bootstrap snapshots... (#45)`, `accelerates 319-file new-device cold start... (#45)`, `falls back transparently to normal per-file download when Drive bootstrap snapshot is corrupted (#45)`, and `tests/bootstrap-snapshot.test.ts`. |

## Code-structure, safety & compatibility audit

- **Removed redundant engine**: Deleted `src/sync/target-file.ts` and removed all cross-cutting `SiblingSource` / `verifyTarget` plumbing from `src/sync/single-file.ts`, `src/sync/conflict-copies.ts`, `src/sync/transfers.ts`, and `src/sync/executor.ts` (`grep` confirms zero remaining references).
- **Added cohesive modules**:
  - `src/drive/batch.ts` — zero-dependency `multipart/mixed` Drive Batch builder/parser with per-part status and retry classification
  - `src/state/codec.ts` & `src/state/wal.ts` — compact v3 snapshot codec (with v1/v2 read compatibility) and FNV-1a checksummed append-only WAL
  - `src/sync/self-writes.ts` — bounded self-write ledger suppressing plugin echo events without masking user same-stat edits
  - `src/sync/revisions-rescue.ts` — optimistic `PATCH` version-jump verification and concurrent revision rescue (`headRevisionId`-aware)
  - `src/sync/bootstrap-snapshot.ts` — opt-in gzipped cold-start snapshot pack using standard Web Streams (`CompressionStream`/`DecompressionStream`) with runtime capability detection
- **Zero runtime npm dependencies**: `package.json` contains no `dependencies` block (`devDependencies` only); `main.js` is self-contained (`244,052 B`).
- **Desktop & mobile compatibility**: `manifest.json` keeps `"isDesktopOnly": false`. `src/` contains zero Node-only imports on the sync hot path; desktop-only OAuth loopback and UI copy remain guarded by `Platform.isDesktopApp`, and AIMD transfer concurrency is bounded to `≤ 8` on mobile (`tests/packaged.smoke.ts` exercises both `isDesktopApp = true` and `isDesktopApp = false`).
- **English & Simplified Chinese UI parity**: Every user-facing setting, modal, notice, overview schedule label, and Sync log warning (including partial WAL recovery warnings fixed during `#46` audit) has paired EN/ZH copy via `tr(en, zh)` / `src/ui/sync-log.ts`. Chrome headless DOM tests (`tests/settings-dom.mjs`) verify navigation and buttons—including `Adaptive polling` and `Update bootstrap snapshot`—on both modern (`1.13.0+`) and legacy Obsidian setting API branches.
- **Redacted diagnostics**: Packaged smoke `bounds and redacts failed paths after a restart and clears the saved summary on request` and `shows the saved binding and active triggers without fetching Drive on desktop = true/false` confirm secrets (`clientSecret`, `refreshToken`, tokens) and private note contents never leak into persisted failure summaries, sync logs, or overview strings.

## Live Drive API contract verification

Before implementing `#41`–`#43`, live Google Drive v3 API contracts were verified on `2027-01-02` under a real `drive.file` OAuth token exclusively inside disposable folders (`_gdrive_sync_contract_smoke_*` and `_gdrive_sync_ver_probe_*`, subsequently trashed and confirmed `trashed: true`). Full request/response evidence is documented in [live-api-contract.md](live-api-contract.md):

1. `POST /drive/v3/files/{id}/copy` succeeds under `drive.file` with `0` uploaded bytes and returns matching `md5Checksum`, `parents`, `size`, and `version`.
2. `POST /batch/drive/v3` accepts `multipart/mixed` metadata batches (5× folder creates, 5× trashes + 1× invalid `404`), returns outer `HTTP 200` with `response-`-prefixed `Content-ID`s, and isolates per-part failures.
3. `PATCH /upload/drive/v3/files/{id}` + `GET /drive/v3/files/{id}/revisions` revealed two production behaviors handled directly in `src/sync/revisions-rescue.ts`: (a) Drive asynchronously bumps `version` in the background while keeping `headRevisionId` unchanged, and (b) `revisions.list` sorts by `modifiedTime` ascending rather than upload order. Both quirks are covered by unit and packaged regression tests.

## Remaining acceptance

- **Physical two-device acceptance** remains open in [Issue #19](https://github.com/XiHanShui/Obsidian-Google-Drive/issues/19). Verify the installable test package (`main.js`, `manifest.json`, `styles.css`) on two real Obsidian devices using two disposable vaults and a dedicated disposable Google Drive folder.
- The user's personal `Work` vault was never read, modified, or targeted by any test or live contract probe.
