# Sync workflow verification · 2026-12-31

**Automated checks passed. Two-device acceptance remains open.** The [verification issue](https://github.com/XiHanShui/Obsidian-Google-Drive/issues/19) requires physical devices before sign-off. No live Google account, installed Obsidian client or personal vault was used. No release was made.

## Reproduce the run

The tested revision was `345c7c9587f90ddac1c386712d8dd386f66ba336`, including the review fixes. The manifest still says 0.2.0, so use the hashes to distinguish this build from the [reviewed build](upgrade-baseline.md).

| File | SHA-256 |
| --- | --- |
| main.js | `7297ebe8c976c9040bb512d3b44e15a715734690cf872a3b18467a29e55875d9` |
| manifest.json | `bccc18d719f42c5104db7767e17ae7f1aca27564136d8309b570345f760faf72` |
| styles.css | `9637803fe339a7271765941569bb74046877a8c5bfa5260c451b5642fd53d068` |

On macOS 26.6.2 arm64 with Node 26.8.1, npm 11.19.0 and Vitest 4.1.12, using the project dependencies, run these commands in order.

| Command | Observed |
| --- | --- |
| `npm test` | 201 passed in 15 files |
| `npm run lint` | Passed without diagnostics |
| `npm run build` | TypeScript checks of source and tests passed. esbuild produced main.js |
| `npm run smoke` | Rebuilt and passed 94 cases loading main.js with the manifest |

[Packaged tests](../tests/packaged.smoke.ts) use a [simulated Obsidian host](../tests/smoke-host.ts), fake clock, synthetic OAuth and Drive requests, and in-memory storage. Two separate stores replay an upload from a desktop ribbon action as a mobile download. [Paused path](../tests/paused.test.ts) and [configuration](../tests/config-conflicts.test.ts) cases use two stores sharing a Drive double. Platform flags exercise UI logic only. No visual layout, live OAuth, actual network or filesystem behavior was verified.

## Results against the specification

The numbers below follow the [parent specification](https://github.com/XiHanShui/Obsidian-Google-Drive/issues/1) in order. Each row records the expected behavior observed in passing assertions. Test names in backticks are searchable fragments. Additional evidence comes from [setup](../tests/setup.test.ts), [review](../tests/review.test.ts) and [safety](../tests/safety.test.ts).

| Matrix | Stories | Expected and observed | Evidence |
| --- | --- | --- | --- |
| 1. Path pause and exclusions | 18, 19, 20 | An unchanged pair stays put. One-sided edits win. Confirmed deletions propagate without a stale upload. Simultaneous edits keep local at the original and Drive in a copy. Missing access stops the operation. Filters preserve ignored children. | Paused path suite, review `turning off`, packaged `keeps the parent` and `missing shared version` |
| 2. Edit-only sync | 14 | Opening review at second 3 and closing at 4 keeps the 15-second deadline. Edits during review coalesce. Rejection causes no retry loop. | Packaged `original edit deadline`, `one overdue run` |
| 3. Automatic pause | 15, 16, 17 | Closing preserves focus sync. Pausing blocks startup, edits, focus and polling. The 15-minute, one-hour and indefinite cases retain preferences. Cancellation keeps the hold. Expiry respects receipt and paused paths. | Packaged `automatic pause`, `closes a single deletion` |
| 4. Effects and totals | 13, 21, 22, 23, 24, 29 | One ribbon click uploads one edit. New downloads and replacements have separate groups. An ordinary conflict shows and performs ↑2 ↓1 with the exact proposed copy. A folder-only result counts one creation. A 101-file move expands in pages. A 183-file rename takes one write and no upload. Trash counts include descendants per side. | Packaged `sends a ribbon edit`, `two-way conflict transfers`, `empty local folder`, `folder move descendants`. Safety `183-file`, `reviews trash separately` |
| 5. Changed approval | 25 | A changed account stops execution. A new target, local edit, occupied copy path or revised descendant requires review. An unexpected child prevents trash. | Packaged `signed-in account changed`, `new destination`, `same-stat`, `copy destination`, `unlisted new child` |
| 6. Rescan, reset and deletion | 26, 27 | Full rescan asks before one deletion. Cancelling reset retains binding and cursor. Confirming leaves files and blocks automation until setup. Default guard allows 19 ordinary items and asks at 20. Zero allows 20 but still guards a folder. | Packaged `full rescan`, `reset`, `ordinary deletions`. Review `one empty directory` |
| 7. Setup | 1, 2, 3, 4, 5, 6, 7, 8, 9 | Disconnected ribbon opens setup. Desktop clients fill drafts. Mobile accepts signed-in exports only. Incomplete credentials cannot export. Scope warnings, failed saves and cancellation protect the old connection. Setup identifies account, vault, folder and count. Ambiguity or missing access stops binding. Only explicit creation after recheck creates a root. | Setup suite. Packaged `folder name resolve`, `new destination`, `unverified binding`. Review `only creates` |
| 8. First receipt and retry | 10, 11, 12 | Identical files transfer nothing. Receive-only leaves local drafts and originals intact. A failed download stays outstanding after reload. Retry gets only that item. Known deletions stay deleted. Users can open copies and close two-way review without sharing. | Packaged `counts identical`, `retries just one`, `opens held recovery copies`. Review `outstanding downloads` |
| 9. File actions | 30, 31, 32 | One panel limits actions by connection and hold. A verifiable file syncs despite an unrelated unreadable attachment or duplicate. No vault cursor change. Recovery rejects unsafe targets, keeps same-named copies distinct and opens both versions. | Packaged `previews and recovers`, `limits Drive actions`, `stops recovery`, `distinct recovery`, `syncs a selected note`. Review `unreadable attachment` |
| 10. Failure and recovery | 33, 34 | Unresolved bookmarks keep both originals through reload. Explicit comparison and approval select a replacement. Failure retains completed work and the prior cursor. A redacted receipt directs retry to unfinished work. | Configuration suite. Packaged `compares bookmarks`, `private partial receipt`. Review `saving the index is interrupted`, `interrupted conflict upload` |
| 11. Read costs | 35, 36 | Quick and deep diagnostics leave the checkpoint untouched. Deep verification detects an equal-size, same-timestamp edit. See measured costs below. | Packaged `337` and `deep verification reads` |
| 12. Upgrade and UI | 28, 37, 38, 39 | A synthetic 0.1.0 snapshot keeps credentials, verified binding, index, newer cursor, exclusions and triggers. A missing binding blocks automation. Reload rejects duplicate registrations and checks timer counts. Both platform flags show verification, transfer and saving. Overview shows last success, mode and active triggers. Disabled edit sync disables delay. Unload clears notices, commands, listeners and timers. | Packaged `0.1.0 target`, `saved binding`, `progress visible`, `on unload`. Setup `edit delay` |

### All 13 original audit experiments

The rows follow the 0.2.0 operation review. The matrix above identifies the suites for each result. Arrows count logical uploads and downloads.

| Audit | Matrix | Observed on rerun |
| --- | --- | --- |
| 1. Paused remote edit through full scan | 1 | Drive version became the local original, ↑0 ↓1, no conflict |
| 2. Paused incremental edit or deletion | 1 | Remote edits survived cursor advancement. Approved Drive trash removed the local file with ↑0 |
| 3. Close one deletion preview | 3 | No write on close. Next focus trashed one item. Explicit pause prevented it until approval |
| 4. Rescan one deletion | 6 | Preview appeared. Cancellation preserved the checkpoint and caused no trash request |
| 5. Interrupted receipt | 8 | One failed download was visible. After restart retry fetched one file, kept the offline edit and draft, and made zero Drive writes. Account checks can still run during the hold |
| 6. Unchanged vault | 11 | See table below |
| 7. Empty directory | 4 | Both modes reported one folder created |
| 8. Receipt then merge | 4, 8 | Receipt kept both originals and saved one local recovery copy. Merge moved that copy beside the original and kept the local original on Drive. With one additional draft the plan and writes matched ↑3 ↓0. The verified Drive content was uploaded once |
| 9. Close with only edits enabled | 2 | One upload at the original deadline, no extra run over the next 90 seconds |
| 10. Sync A while B is unreadable | 9 | A synced independently. B stayed pending |
| 11. Bookmark conflict | 10 | Unresolved ↑0 ↓0, visible after restart, no repeated download. Choosing Drive replaced only the local file. Choosing local updated Drive after retry |
| 12. Recover A with duplicates elsewhere | 9 | Saving A produced one verified copy and preserved the local edit and cursor. A duplicate of A itself blocked recovery |
| 13. New versus replacement | 4 | Mobile preview separated one new file and one replacement. Neither changed before approval. Two downloads followed, with zero writes to Drive |

### 337 unchanged synthetic notes

Each line measures one operation after establishing the initial state. Counts include Drive API request and response payloads, excluding OAuth, URLs, headers and network overhead. They measure fixture I/O only.

| Operation | Local note body reads | Drive requests | Bytes sent | Bytes received |
| --- | ---: | ---: | ---: | ---: |
| Idle incremental | 0 | 1 | 0 | 41 |
| Quick check | 0 | 3 | 0 | 151 |
| Open preview | 0 | 2 | 0 | 129 |
| Confirm with continuous tracking | 0 | 3 | 0 | 164 |
| First confirmation after reload | 337 | 3 | 0 | 164 |
| Deep verification | 337 | 5 | 0 | 59,619 |

After reload the first confirmation verifies bodies because changes could have occurred offline. A separate same-stat edit case required renewed approval. The [English](../README.md) and [Simplified Chinese](../README.zh-CN.md) guides agree with the exercised actions for imports, receipt, pause versus close, diagnostics, full rescan, reset, conflict decisions, current-version recovery and deletion guards.

## Additional review checks

Independent review of `cdcf3af` found five workflow failures. Regression tests reproduced each issue before the fixes. The rerun also checked the privacy, lifecycle and settings findings. The named cases below are included in the totals above.

| Area | Evidence and observed result |
| --- | --- |
| Trashed parent | Safety `child of a trashed Drive folder` covers both a moved child and denied access. Neither reached deletion approval. Verified folder deletion still propagated across simulated devices. |
| Completed and uncertain local writes | Review `deliberate deletion` and `unacknowledged local write` preserved a deletion after a completed or interrupted local write. If an interrupted write has no recorded result, retry conservatively skips the path until two-way review. |
| Interrupted index replacement | Review `interrupted retry` truncated the staged snapshot or failed the second rename. Reload retained the receive-only hold. Retry retrieved the outstanding file with no upload. The adapter double cannot establish crash durability on a real filesystem. |
| Unresolved preferences | Configuration `temporary exclusion` left the local bookmarks untouched even after a revert and generic approval. |
| Lost upload response | Review `verified sibling` reused a matching copy after restart. Only the original was uploaded on retry. |
| Private paths | Review `limits failure receipts` verified three failed paths, three copy paths and intact retry guidance. Packaged `private log entries` simulated a rejected removal and verified the next successful sync cleared the persisted summary. |
| Settings and upgrade | Setup `damaged settings` and `effective schedule` held automation on invalid exclusions and preserved effective rules after a rejected save. Packaged `unverified binding` made no automatic Google requests and retained trigger preferences. |
| Unload | Packaged `panel on unload` closed an open credential export, Drive actions panel and log. |

## Pending physical checks

Use two disposable vaults and a dedicated test Drive folder with synthetic data. Record the build hash, platform and Obsidian versions, expected and observed original and copy locations, transfer counts, warnings and retry results for each direction. Omit identifiers, credentials, note contents and raw responses. All rows remain unobserved on physical devices.

- [ ] Upgrade in place from the prior build. Verify credentials, folder, index, exclusions, offline edits and automation survive. Reload twice and check each command, timer and listener runs once.
- [ ] Confirm first receipt, interrupt downloads, restart, retry and explicitly merge. Check the hold, drafts, known deletions and copy reuse.
- [ ] Reverse device roles for offline and simultaneous edits, pause through restart, cancel and resume. Verify originals and copies independently.
- [ ] Move a nested folder and delete a folder in each direction. Check descendant counts, new-child protection, trash and retries.
- [ ] Recover and compare current versions. Resolve configuration conflicts in each direction. Interrupt a write and confirm the saved failure and safe retry after restart.
- [ ] Check desktop and available mobile progress, status and guidance against both guides. Record unavailable platforms and rerun affected cases after any fix.

Keep acceptance open for missing evidence or any unresolved safety failure. A final check and a remote write can still be separated by a concurrent edit. The simulated runs cannot establish live Drive behavior in that interval.
