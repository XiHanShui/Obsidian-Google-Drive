# GDrive Vault Sync

**English** · [简体中文](README.zh-CN.md)

Sync your Obsidian notes and attachments across devices through Google Drive. Files keep their names and folder structure, so you can browse them directly in Drive. After the first sync, the plugin transfers only changed files.

> [!IMPORTANT]
> **Deletions sync in both directions.** Keep an independent backup of your vault. Disable other sync plugins for this vault before you start. If you're switching from another plugin, use a new, dedicated folder in Drive.

## Install the plugin

You'll need Obsidian 1.6.6 or later, a Google account, and your own Google OAuth client. Set up the first device on desktop before adding a phone or another computer.

1. If you downloaded the source code from GitHub, [build the plugin](#build-from-source) to generate `main.js`. If you have a plugin package, unzip it.
2. Create `.obsidian/plugins/gdrive-vault-sync-xhs/` inside your vault. Place all three files directly in that folder.

   ```text
   .obsidian/plugins/gdrive-vault-sync-xhs/
   ├── main.js
   ├── manifest.json
   └── styles.css
   ```

3. Restart Obsidian and enable **GDrive Vault Sync** under **Settings → Community plugins**.

## Connect Google Drive

### Set up your first device

On desktop, select the sync arrows in the left ribbon or **Connect Google Drive** in the status bar. The setup dialog includes links to Google Cloud. Opening it does not start sign-in or sync.

1. In the [Google Cloud console](https://console.cloud.google.com/), enable the **Google Drive API** for your project and configure the OAuth consent screen. If the app is in testing, add your Google account as a test user if needed. Refresh tokens can expire while the app is in testing.
2. Create a **Desktop app** OAuth client. Download its JSON file. In the setup dialog, select **Import JSON**, choose the file and select **Import**. You can also paste the JSON. This fills the client ID and secret without saving them or starting sign-in. Keep the file outside your vault.
3. The default `drive.file` scope covers files managed by the plugin. You can change **Drive access scope** in the setup dialog before signing in. See [Permissions and privacy](#permissions-and-privacy) if you also want to sync files added directly in Drive.
4. Select **Sign in with Google** and keep the setup dialog open while you authorize in your browser. If the 10-minute window expires or you see `ERR_CONNECTION_REFUSED`, close the old browser tab and start sign-in again from Obsidian. The browser redirects to a temporary address on your computer at `127.0.0.1`. Return to Obsidian to check the result.
5. Check the verified Google account ID and **Remote folder name**. A blank name uses the local vault name. Select **Save connection** → **Check folder**. This compares both sides without creating, tagging or syncing anything. If you select **Later**, return with **Sync now**.
6. Verify the local vault, actual Drive folder name and visible item count. Use **Open folder in Google Drive** to check the destination, even if it looks empty. Resolve duplicate names or restore access to a missing bound folder before continuing.
7. If no match is visible, choose **Create folder and sync** only for a new library. For an existing folder, select **Merge both sides** to preview uploads, downloads and conflicts, then **Confirm merge**. Files that still exist on one side can reappear on the other. Wait for sync to finish before adding another device.

### Add a phone or another computer

Install the plugin on the new device. Use the same Google account, OAuth client, and Drive folder on every device. If your local vaults have different names, set **Remote folder name** to the same value on each device.

To transfer your credentials, open **Settings → GDrive Vault Sync → Connection → Export JSON** on desktop. Send the JSON privately to your other device and select **Connection → Import JSON** there. Choose the file or paste the JSON, then select **Import**. On mobile, use a plugin export from a signed-in desktop. Select **Verify account**, check the access scope and folder, then select **Save connection** → **Check folder**. Verify the destination with **Open folder in Google Drive**. If you expected an existing folder and only see **Create folder and sync**, cancel and verify the account, access scope and folder name.

Choose **Receive only → Confirm downloads** to download missing files without uploads or deletions. Identical files stay in place. When versions differ, Drive copies go into the excluded **GDrive recovery** folder. Automatic sync stays paused across restarts, failed downloads and closed previews. Select **Sync now** to see remaining downloads and choose an action.

- **Retry downloads → Confirm downloads** fetches only outstanding items. It preserves local edits and known deletions, and skips verified recovery copies of the same revision.
- **View recovery copies** opens a list of local copies. Select one to inspect it.
- **Review two-way sync** shows local-only files, proposed Drive writes and deletions. For a normal conflict, the plugin moves a verified recovery copy beside the original and uploads it, then updates the Drive original with your local version. Edited recovery files stay in place. Only **Enable two-way sync** approves this plan and releases the receive-only hold.

> [!WARNING]
> The exported JSON contains your client secret and refresh token. Keep it out of your vault, public repositories, issue reports, and logs. Clear your clipboard after transferring it.

## Everyday use

On Obsidian 1.8.7 and later, the plugin follows the Simplified Chinese interface setting for commands, dialogs, sync notices and logs. Other languages and older hosts use English.

On desktop or mobile, open **Settings → GDrive Vault Sync**. The overview shows the saved Drive folder, last successful sync, indexed item count, current mode, active triggers and any action needed. It reads local records without contacting Google Drive. Use **Preview sync** to verify the current destination and review changes, or **Sync now** for routine sync. Choose **Back to overview** from any group.

- **Connection** manages the folder, device label and private imports or exports. Select **Reconnect Google Drive** to change accounts or permissions. Your current connection stays active until you save the replacement.
- **Sync content** controls Markdown, other files, selected preferences and ignore patterns on this device. **Paused paths** lists individual exceptions separately. If saved exclusions are damaged, automatic sync pauses. Check both groups and restore missing exclusions before choosing **Review and resume**. A failed settings save leaves the previous rules active.
- **Maintenance** includes the log, read-only checks, deletion threshold, full rescan and index reset.

Automatic sync is off by default. Run the first sync manually on each device. Under **Automatic triggers**, each rule works independently. Turning off edit sync disables the delay field and keeps the saved value. Every trigger syncs edits and deletions in both directions.

| Setting | When the plugin syncs |
| --- | --- |
| **Sync on startup** | When Obsidian starts |
| **Sync on window focus** | When you switch back to Obsidian |
| **Auto sync after local edits** | After you stop editing for 15 seconds by default (configurable from 3–600 seconds), or promptly when switching notes or leaving Obsidian |
| **Background poll interval (minutes)** | Maximum interval between background checks (1–120 minutes). Set this to `0` to turn polling off. Timers may pause while the operating system suspends Obsidian. |
| **Adaptive polling** | Enabled by default when polling is on. Checks every 25 seconds while active, backs off exponentially to the poll interval when idle, pauses while hidden, and checks immediately on focus or network reconnect (with cooldown). Turn off for a strict fixed interval. |

### Pause automatic sync

Select the desktop status bar, or choose **Pause automatic sync** in settings or a preview. Pause for 15 minutes, one hour or until you resume manually. The pause stays on this device for this vault across restarts. It blocks startup, focus, edit and poll triggers without changing your preferences. Active operations finish and save their progress before stopping.

While paused, you can check health and preview changes. Manual sync and saving a local Drive copy require confirmation and keep automation paused. Closing a normal preview keeps the existing schedule, which can still apply deletions.

When time runs out, or you choose **Review and resume**, the plugin checks for pending changes. Select **Sync and resume** to approve them. Closing keeps sync paused until you resume manually. With no changes, the original triggers resume immediately. A missing or invalid connection, **Receive only** or an individually paused path still needs separate attention.

### Preview, inspect and recover

- **Preview sync** in settings or the command palette shows transfers, moves, conflicts and proposed deletions on each side. Expand a group for paths. Cancelling leaves files and the sync checkpoint unchanged. Confirmation runs another check and presents a changed plan again. Previously enabled timers continue after closing the preview.
- In **Maintenance → Diagnostics** or the command palette, choose **Quick check** to verify the Google account, bound Drive folder, local index and saved change cursor. It skips note contents. The saved item count may be stale. Duplicate paths and pending changes remain unchecked.
- **Deep verification** reads all included local files and lists the visible Drive tree. It checks for duplicate paths, compares content checksums and reports conflicts and proposed deletions on each side. If a check fails, restore access or resolve duplicate names and try again. Use **Preview sync** to review individual paths or verify an unbound destination.
- Both checks are read-only. They leave files, the folder binding, the index and the cursor unchanged. **Maintenance → Full rescan and sync** can apply changes and deletions after you review and approve the plan, even for one deletion.
- Open the file menu → **Drive actions**. Connect or review setup if prompted. Single-file sync skips unrelated changes and refuses moves and deletions. You can still inspect a paused file.
- **View Drive version** previews supported text up to 1 MiB. Other files open in Drive. **Save Drive copy** retrieves the current accessible version, checks the account, folder chain, file identity and checksum, and leaves the original and sync cursor untouched. Unrelated duplicate names do not block recovery. If the target is ambiguous, moved, inaccessible or changes during download, check Drive and preview vault sync.
- Copies get unique names under **GDrive recovery/**, excluded from sync. Choose **Open copy** or **Compare with original** to open both files side by side. Move a copy out to sync it.
- **Drive actions → Drive version history** lists available revisions in pages of 20. Choose **Save copy** for a revision up to 10 MiB with a verifiable size and checksum. [Google requires Keep forever for downloads of earlier file versions](https://developers.google.com/workspace/drive/api/guides/manage-revisions). The plugin never changes retention. Use Drive to manage versions or restore trashed files.
- **File sync history** shows recent actions for that path. In **Maintenance → View log**, search for a path or action. The log keeps up to 200 entries in memory on this device and clears on reload. The last failure summary is stored separately.
- **Pause Drive sync for this path** excludes one exact path on this device. Renaming the file changes its path. Resume from the file menu or **Paused paths → Resume**. Review both versions before resuming.

### Choose what to sync

**Notes and attachments** sync by default. Markdown notes and all other files have separate switches. To exclude files, enter one vault-relative path or glob per line under **Additional ignore patterns**. For example, `private/**` excludes everything inside that folder, and `*.tmp` excludes temporary files at the vault root.

**Obsidian settings** stay local by default. Enable **Sync Obsidian configuration directory** to choose bookmarks, hotkeys, appearance, themes, CSS snippets and app preferences separately. The plugin always excludes workspace files, the community plugin list, and all community plugin folders, including its own code, settings, and credentials.

## Conflicts and deletion protection

**Sync content → Merge independent Markdown edits** is off by default. With this option on, direct sync can combine two edits separated by unchanged lines in a UTF-8 note. The common version must be available from an earlier transfer in this plugin session. The cache holds up to 128 notes, 128 KiB each and 1 MiB total. Reloading the plugin or disabling the option clears it.

Before writing the merged note, the plugin saves your original in **GDrive recovery/** with “before merge” in its name. The Drive version remains a conflict copy on both sides. Previews, overlapping edits, ambiguous changes, front matter, fenced code and missing versions use the default behavior below. A failed verification stops the operation.

**Compare versions** reads both files without changing either. Choose **Use this device** to replace the Drive original or **Use cloud version** to replace the local file. Check the updated transfer counts and confirm the sync. No backup is created by this choice. Changed versions need a new review. **Leave unresolved** lets other work proceed while both originals stay in place. Pending preferences remain visible after restart. Temporarily excluding a preference preserves the unresolved choice. Background sync skips these conflicts without downloading copies or prompting again.

| What happened | How the plugin handles it |
| --- | --- |
| Two devices made different edits to the same note | Keeps the local version and saves the Drive version as a conflict copy. Set **Device label** to help identify copies. |
| One device deleted a file while another edited it offline | Keeps the edited version and syncs it to the other side. |
| Two versions of a configuration file conflict | Keeps both originals. Open **Preview sync → Compare versions** beside the affected preference, such as **Bookmarks**. |
| A folder was deleted | Checks its contents for unsynced changes and removes empty local folders deepest first. Local vault files follow Obsidian's trash preferences. |
| A Drive item is no longer visible | Keeps the local copy if the item is missing or access was lost. Before deleting a local folder, the plugin verifies that each missing descendant is in Drive trash. A moved or inaccessible child stops the operation. |

By default, the plugin asks for confirmation before deleting **20 or more files and folders** in one sync. Each descendant counts, even when a single Drive operation moves the entire folder to trash. Adjust **Bulk deletion guard threshold** to change the limit. Set it to `0` to disable the count limit. Folder deletions always require confirmation.

Ignored items, changes to a visible Drive folder during sync, or a failed prerequisite can block folder deletion. If the plugin detects a change during a transfer, it stops the affected operation. Another edit can still occur between the final check and the write, so keep an independent backup.

## Troubleshooting

Start with **Maintenance → View log** in the plugin settings or **View sync log** in the command palette. Compare your local files with the Drive copies before retrying.

After confirmation, a notice shows verification, transfer progress and saving on desktop and mobile. The result counts completed transfers, folder changes, moves and trash actions. Check the listed conflict copies before editing either version.

If sync stops partway through, check network access and available local storage. Open **Preview sync** to review outstanding changes, especially deletions. The plugin retains the previous cursor and rechecks completed transfers. In receive-only mode use **Sync now → Retry downloads** to keep uploads disabled.

**View sync log** shows the latest failure after a restart. The device-only file `local-failure.json` contains the time, completed counts, up to three failed paths, up to three copy destinations, and recovery instructions. The summary includes only a count for unresolved configuration conflicts. It excludes note text, credentials and raw server responses. File names can be private. **Clear log** or a successful vault sync clears the summary. If removal fails, check local storage and try **Clear log** again.

| Problem | What to do |
| --- | --- |
| The Drive folder is missing or inaccessible | Restore the folder or your access first. Sync can stop if an item was permanently deleted, moved outside the sync folder, or became inaccessible. |
| The index seems out of date | Select **Full rescan and sync** to refresh Drive metadata and recalculate local checksums while retaining the last shared state. **Approving the plan can propagate deletions.** |
| Drive contains duplicate names, or a file and folder share a path | Rename the conflicting items so each path identifies exactly one file or folder, then sync again. |
| You changed the Google account, OAuth client, access scope, or folder name | Verify the new destination, select **Reset local index**, then select **Sync now**. Changing the scope requires a new sign-in before you can save the replacement. |
| The local index is unreadable | Sync stops. Check both copies and your backup before deciding whether to reset the index. |

After confirmation, **Maintenance → Reset local index** clears this device's connection to the sync target, the last shared state, and the Drive change cursor. It leaves local and Drive files in place. Automatic sync waits until you set up this vault manually. Merging can bring back previously deleted files.

### Upgrading an existing index

- Back up your vault and local plugin folder before upgrading. The next full index write converts a v1 or v2 index linked to an account to the more compact v3 format. Older builds cannot read v3. Avoid restoring an outdated index after other devices have made changes.
- An index without a verified account blocks automatic requests and transfers. Check the account and folder, reset the local index, then run **Sync now** manually. Current trigger preferences survive the upgrade. Settings from before version 2 of the settings format require you to enable triggers again.

## Permissions and privacy

| Drive access scope | What the plugin can see |
| --- | --- |
| `drive.file` (default) | Files managed by the plugin. Files added manually or by another app may be invisible, even inside a folder being moved to trash. Keep unrelated files out of the dedicated sync folder. |
| `drive` | Full Drive access, including files you add manually. The plugin may receive metadata about unrelated changes, but only the selected folder and its contents are kept in the sync index. |

The plugin connects only to Google OAuth and Google Drive. It sends credentials directly to Google. Sync sends file contents, names, folder relationships, timestamps, and a root folder marker to Drive. Files remain readable in Drive. The plugin adds no end-to-end encryption and collects no telemetry.

**Credentials are stored in plain text in the local plugin settings.** Protect your device and backups, and check what other tools may copy from the plugin folder. Each device can keep the following private files in that folder.

- `local-state.json` stores the account identifier, sync target, paths, file metadata, last shared state, and checkpoint in compact v3 format. While replacing the index, `local-state.json.next` and `local-state.json.previous` hold the new and previous snapshots. They may remain after an interruption.
- `local-state.wal` is a checksummed append-only write-ahead log recording incremental index deltas between compact snapshots, automatically compacted at 64 entries, 16 KiB, or full rescans.
- `local-cursor.json` records where to resume reading Drive changes for a specific index revision.
- `local-failure.json` holds the last failure summary described in Troubleshooting.
- During receipt, `local-receipt.log` records paths before local writes and adds the Drive ID and modification time on completion. The next saved index absorbs these records. If a write was interrupted and the file is missing, **Retry downloads** skips it to protect a possible local deletion. Check **Review two-way sync** before deciding whether to restore it.

## How sync works

- **Change detection.** The plugin compares local files and Drive metadata against the last shared state. When the folder structure and cached Drive metadata match, only changed files need this three-way comparison. Drive changes that match the saved metadata do not force a full index write.
- **Idle checks and adaptive polling.** With an existing index, valid credentials, and one page of changes, an unchanged poll short-circuits with one lightweight Drive changes request and zero disk writes or vault scans. With adaptive polling on, checks run every 25 seconds during active editing or post-focus windows, back off exponentially to the configured poll interval when idle, suspend while hidden, and wake on focus or reconnect with cooldown. Token refreshes, additional pages, full scans, and writes require more requests.
- **Folder renames.** When a folder stays under the same parent and all files match unambiguously, the plugin renames the whole folder in one Drive `PATCH` operation without re-reading unchanged note bodies or listing the Drive subtree. Before renaming it in Drive, the plugin verifies local folder structure and metadata (stat checks). Empty folders, ambiguous matches, and mixed changes use individual operations. Hidden or newly discovered items can block the rename. Destructive folder deletions still verify the full Drive subtree before trashing. Check the sync log before retrying.
- **Optimistic updates and Revisions rescue.** When updating an existing tracked note with a known Drive version, the plugin issues a direct optimistic `PATCH` without pre-write `GET` checks. If the returned Drive `version` jumps by more than `1`, the plugin queries Drive Revisions (paginated and `headRevisionId`-aware) to distinguish benign async Drive version drift from real concurrent edits, rescuing any overwritten concurrent revision into a verified conflict copy. Legacy index entries without a numeric version and configuration files retain explicit pre-write checks.
- **Parallel work, AIMD concurrency, and Drive Batch API.** Small file transfers use AIMD adaptive concurrency (starting at 8 up to 16 on desktop, 4 to 8 on mobile), halving immediately on `429`/rate-limit responses while keeping medium files (512 KiB–5 MiB) capped at 4 and large files (≥ 5 MiB) strictly serial. Bulk metadata operations (level-grouped folder creation, multi-file moves, and remote trashes) are combined via Google Drive's `/batch/drive/v3` endpoint (up to 50 sub-requests per batch) with per-part retry isolation. The plugin appends compact WAL deltas on routine commits and keeps the previous cursor after a partial failure.
- **Edits during sync.** With automatic sync after edits enabled, the plugin suppresses its own write events via a bounded self-write ledger and checks remaining file events against the completed sync. Unconfirmed edits trigger one follow-up check. The queue holds up to 512 paths. If it overflows, the plugin recalculates local file checksums.
- **Large attachments.** The plugin processes large files one at a time. Uploads over 5 MiB use 2 MiB chunks and can resume from the last byte Drive acknowledged in the current session. Obsidian still holds the entire file in memory. If the session ends, the next sync may restart the upload.
- **Bootstrap snapshot (optional).** **Maintenance → Bootstrap snapshot** is off by default. When enabled, the plugin asynchronously maintains one hidden gzipped archive (`.gdrive-sync-bootstrap.v1.gz`) in the Drive root in the background after clean syncs with changes (at most once every 24 hours or 50 changed files, or on demand via **Update bootstrap snapshot**), excluding ignored, paused, configuration, and > 2 MiB files (capped at 64 MiB unpacked on desktop, 16 MiB on mobile). All real notes and attachments remain plain readable Drive files. During new-device setup, matching files are extracted and MD5-verified from that single download while protecting existing local drafts; missing or corrupted snapshots fall back automatically to normal per-file downloads.
- **Disabling the plugin.** The plugin stops scheduling work, closes the sign-in listener, and prevents further operations. Requests and writes already in progress may finish.

## Build from source

Install Node.js and npm, then run these commands from the repository root.

```bash
npm ci
npm run build
```

The build generates `main.js` in the repository root. Copy it alongside `manifest.json` and `styles.css` into your vault's plugin folder as described in [Install the plugin](#install-the-plugin).

Use `npm run dev` to rebuild as you edit. To run the tests and lint checks, use the following commands.

```bash
npm run test
npm run smoke
npm run lint
```

The tests simulate Obsidian and Drive. Run `npm run test:buttons` with Chrome to click through both settings API branches in an isolated browser profile. Set `CHROME_PATH` if needed. This uses simulated host controls. The [folder rename regression test](tests/safety.test.ts) checks that a rename preserves the IDs of 10 folders and 183 files. Before syncing important notes, test sign-in, two-way sync, conflict handling, and recovery in two disposable vaults.
