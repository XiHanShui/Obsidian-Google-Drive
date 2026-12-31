# Sync architecture verification · 2026-12-31

**Automated checks passed after review fixes. Physical acceptance remains open.** This report follows the [architecture specification](https://github.com/XiHanShui/Obsidian-Google-Drive/issues/21) and [verification task](https://github.com/XiHanShui/Obsidian-Google-Drive/issues/32). The [earlier workflow results](acceptance.md) cover a different build.

## Reproduce the checks

Use separate clean checkouts of `a230ea555e1906bcd264b5630d35025681703e0b` and `72f27129d17ab537c267c052b8e6cfceb445906b`. Use the same lockfile dependencies (Node 26.8.1, npm 11.19.0, Vitest 4.1.12). Run `npm test`, `npm run lint`, `npm run build` and `npm run smoke`. Smoke repeats the TypeScript check and production build, then loads the resulting main.js. Use `shasum -a 256 main.js manifest.json styles.css` to identify the build. Both manifests say 0.2.0.

| Check | Reviewed baseline | Integrated build |
| --- | --- | --- |
| Regular tests | 201 passed | 231 passed in 15 files |
| Packaged scenarios | 94 passed | 116 passed |
| ESLint | Prior workflow record | Passed without diagnostics |
| TypeScript and production build | Passed | Passed |
| main.js SHA-256 | `7297ebe8c976c9040bb512d3b44e15a715734690cf872a3b18467a29e55875d9` | `d07a87813c9b423ec03873286f12dc87815108d40541ccc8813bbd8f701f2ff5` |

Unchanged assets have SHA-256 `bccc18d719f42c5104db7767e17ae7f1aca27564136d8309b570345f760faf72` (manifest.json) and `9637803fe339a7271765941569bb74046877a8c5bfa5260c451b5642fd53d068` (styles.css).

The initial comparison of Vitest JSON reports found three renamed or replaced baseline cases. The single-file lost response case now covers file → file, file → vault and vault → file. The lifecycle case retains opt-in, coalescing and unload checks. Packaged tests now verify reconciliation by observing uploads after same-stat edits and manual retry after rejection. The interrupted receipt case adds a second store, Drive renames, deleted parents and copy counts. The final review added nine regular cases, including a renamed-path variant of the unacknowledged write test. The Drive doubles now expose uploaded copies in parent listings immediately.

## Ownership review

The comparison uses the source diff and call sites. Graph traces alone missed adapter methods and callbacks.

| Decision | Change from the baseline |
| --- | --- |
| Receipt | [Receive only](../src/sync/receive-only.ts) selects outstanding paths, remembers drafts, wraps a local creation with intent and completion, and validates replay against the revision and path. The local writer no longer pairs separate callbacks. [SyncStore](../src/state/sync-store.ts) retains serialized append and staged replacement. The executor calls `prepareLocalWrites` once for each batch. |
| Conflict copies | [Conflict copies](../src/sync/conflict-copies.ts) reserves paths, matches evidence, calculates effects, checks writes and retires the reservation after the original succeeds. Vault preparation supplies its snapshot. [Single-file preparation](../src/sync/single-file.ts) supplies scoped sibling evidence. The executor records the verified sibling directly without inventing a convergence action. |
| Approval | [Approval](../src/sync/approval.ts) selects review triggers, validates account and target, binds compared choices and descendants to the rebuilt effects and supplies deletion checks. The workflow presents decisions. Transfer and directory code still verify actual destinations, versions and subtrees at write time. |
| Scheduling | [Scheduler](../src/sync/scheduler.ts) owns serialization, tracking, deadlines, pause expiry, reconciliation and cleanup. The plugin supplies persistence. Workflow and settings callers run operations without choosing queue completion flags or sequencing timer resets. |

### Review fixes

- **Receipt setup.** The [executor](../src/sync/executor.ts) no longer sequences copy reservation and receipt logging. Receipt setup saves the checkpoint even with zero conflicts and reuses the same save for a mixed batch. An interrupted save prevents logging and creation. The existing `mid-transfer`, `parallel download` and `interrupted retry` cases exercise replay. The new `unacknowledged local write` variant also keeps a deleted item missing after a Drive rename and another retry. The prior node identity links the protected paths without creating a shared baseline.
- **Conflict copies.** Both entry points reject a newly ambiguous sibling before updating the original. A change to the original Drive version alone invalidates a reservation. An edit during the destination check leaves the recovery file excluded with zero moves or uploads. Unloading immediately before or after a move allows a restart with zero further downloads. If a move did not complete, cancellation can save its source back to the matching checkpoint. This extra save is limited to interrupted moves.
- **Directory rename.** The outbound rename checks the Drive subtree and root again after reading local contents. Both a local edit during Drive verification and a Drive addition during local verification stopped the rename.

The diff preserves command registrations, manifest, settings and index formats, authentication storage, exclusion rules, lockfile and worker limits. Ordinary small transfers use up to four workers, conflicts two or one during receipt. Attachments of at least 5 MiB run individually. There is no new background trigger. Packaged `0.1.0 target`, `unverified binding`, `private partial receipt`, `authorization responses` and the [setup suite](../tests/setup.test.ts) exercise upgrade, credentials, bindings, exclusions, cursor, saved preferences, redaction and retry. Desktop and mobile flags exercise entry points. The synthetic stores keep device state separate.

## Scenario results

Rows follow the specification matrix. Story numbers refer to that specification. Search the [packaged tests](../tests/packaged.smoke.ts) for the phrases below. Additional executor evidence comes from [review](../tests/review.test.ts), [safety](../tests/safety.test.ts) and [configuration](../tests/config-conflicts.test.ts). The [host](../tests/smoke-host.ts) uses synthetic notes, independent device stores, a controlled clock and simulated Drive responses.

| Row | Stories | Observed result and evidence |
| --- | --- | --- |
| 1 | 1, 2, 3, 4, 6, 7 | `retries just one` skipped identical content, preserved drafts, an offline edit, the original and one recovery copy. After reload only the failed download ran. Removed items stayed missing through Drive renames. The receiving device issued only GETs. |
| 2 | 3, 4, 5, 7 | Review `deliberate deletion`, `unacknowledged local write`, `removed folder` and `parallel download` preserved completed work and held uncertain missing paths through unload, a lost acknowledgement and retry. No child recreated its parent. |
| 3 | 2, 8, 9 | Review `interrupted retry` truncated staging or failed replacement. Reload retained the hold and prior work. Only the outstanding file downloaded. Review `saving the index` and packaged `previous checkpoint` preserved a safe cursor on failure. |
| 4 | 10, 11, 17, 18 | `two-way conflict transfers` kept local at the original, saved Drive at the displayed path and matched ↑2 ↓1. `reviewed local recovery copy` made no Drive write. `moving a received copy` retried either side of an interrupted move at ↑2 ↓0. Configuration originals stayed unresolved. |
| 5 | 12, 13, 14 | Review `lost copy upload` and packaged `repeated original failures` switched entry points after reload. One verified copy survived. Completion took ↑1 ↓0. The next unchanged vault run took ↑0 ↓0. File sync left the vault cursor alone. |
| 6 | 12, 15, 16, 17 | `changed recovery copy`, `late Drive collision`, `distinct recovery copies` and review `verified sibling becomes` protected edited, partial, occupied, ambiguous and same-named paths. Unrelated duplicates and an unreadable attachment did not block an independently verified note. |
| 7 | 18, 26 | Configuration `temporary exclusion`, `cached match` and `stale approval` protected bookmarks after revert, restart and generic approval. An explicit comparison had to remain valid before replacement. |
| 8 | 19–24, 26, 27 | `signed-in account changed`, `saved binding vanishes`, `new destination`, `same-stat`, `descendant revision` and `draft bookmark upload` stopped unsafe writes or asked again. An irrelevant skipped draft kept receipt approval. Review `preview cancellation` left the checkpoint intact. |
| 9 | 23–25 | `full rescan` required review for one deletion. `ordinary deletions` allowed 19, prompted at 20 and allowed 20 at zero. A directory still required review. `unlisted new child` and safety `child of a trashed Drive folder` protected new, moved and inaccessible children. |
| 10 | 28–31 | `original edit deadline` kept the second-15 run after opening at 3 and closing at 4. `one overdue run` coalesced edits. Approval consumed the run and rejection caused no retry loop. |
| 11 | 30–32, 35, 36 | `same-stat edits during an upload` sent only the latest outstanding change. `unrelated deadline` preserved other edits through diagnostics, file sync and rejected settings saves. Setup `effective schedule`, `keeps polling` and unload checks preserved saved rules and prevented stale or duplicate runs. |
| 12 | 9, 33, 34, 36 | `automatic pause`, `closes a single deletion` and `in-flight operations` distinguished dismissal from pause. Manual pause survived reload. Cancelled resume stayed paused. Timed expiry respected receipt and exact-path holds. Completed operations persisted. |

## Measured costs

Use the integrated packaged host for both production bundles. Reset `driveIO`, vault reads and adapter reads immediately before each operation. Count vault binary reads plus adapter binary reads of Markdown paths. Count Drive requests and sum the sent and received payload bytes separately. Exclude OAuth, URLs, headers and transport overhead. Arrows count logical content transfers. These figures describe fixture I/O only.

For `trackedNotes()`, establish the 337 matching notes first. Run idle sync, quick check, preview and confirmation without unloading. The packaged `tracking gap` case separately reloads before the first confirmation. The read-only deep check uses the same initial data. Both builds produced these values.

| Operation | Body reads | Drive requests | Sent bytes | Received bytes | Transfers |
| --- | ---: | ---: | ---: | ---: | --- |
| Idle incremental | 0 | 1 | 0 | 41 | ↑0 ↓0 |
| Quick check | 0 | 3 | 0 | 151 | ↑0 ↓0 |
| Open preview | 0 | 2 | 0 | 129 | ↑0 ↓0 |
| Confirm unchanged | 0 | 3 | 0 | 164 | ↑0 ↓0 |
| First confirmation after reload | 337 | 3 | 0 | 164 | ↑0 ↓0 |
| Deep verification | 337 | 5 | 0 | 59,619 | ↑0 ↓0 |

`tracking was offline` and `tracking limit` detected changes after a gap and queue overflow. Deep verification found an equal-size edit at the original timestamp.

The `183-file` safety fixture verified all 193 remapped identities across ten folders, exactly one Drive rename and zero uploads, downloads or trash calls on both revisions. The fixture runs without preview at a deletion threshold of one. The second local read checks for same-stat edits. The final Drive pass protects children added during local verification. These adapter counts exclude HTTP pagination and payload measurements.

| Directory operation | Reviewed baseline | Integrated build |
| --- | ---: | ---: |
| Vault body reads across 183 paths | 183 | 366 |
| Local directory listings | 10 | 10 |
| Drive subtree listings | 1 | 2 |
| Drive checks of the renamed folder metadata | 1 | 2 |
| Drive renames | 1 | 1 |

For writes, measure only the named action using the corresponding packaged scenario setup. Each pair reads baseline → integrated. Multipart boundary lengths vary, so upload payload sizes are sample observations.

| Action | Body reads | Drive requests | Sent bytes | Received bytes | Transfers |
| --- | ---: | ---: | ---: | ---: | --- |
| First ribbon upload in `sends a ribbon edit` | 2 → 2 | 5 → 6 | 258 → 255 | 544 → 579 | ↑1 ↓0 |
| Confirm merge in `two-way conflict transfers` | 2 → 4 | 11 → 15 | 619 → 619 | 1,012 → 2,061 | ↑2 ↓1 |
| Confirm `reviewed Drive deletion` on device | 2 → 2 | 4 → 5 | 0 → 0 | 482 → 687 | ↑0 ↓0 |
| Confirm Drive folder trash with `removedFiles(1, true, 0)` and no late child | 0 → 0 | 7 → 7 | 16 → 16 | 636 → 636 | ↑0 ↓0 |

The direct upload rechecked account identity. The conflict checked sibling names before local creation and again before upload. It fetched copy metadata, confirmed that the uploaded copy was the sole matching sibling and checked local contents before replacing the original. Larger folders can require more listing pages. Local trash rechecked the Drive item. Remote trash checked for local restoration without another Drive call.

## Remaining evidence

Keep [physical acceptance](https://github.com/XiHanShui/Obsidian-Google-Drive/issues/19) open. Rerun affected flows on the final bundle using two disposable vaults and a dedicated Drive folder. No live OAuth, Drive, installed Obsidian UI, personal vault or physical crash was exercised. An abrupt process exit can prevent the interrupted-move checkpoint repair. Adapter faults cannot establish filesystem crash durability. Concurrent changes between a last check and a write remain possible.
