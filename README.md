# GDrive Vault Sync

Two-way Google Drive sync for Obsidian notes and attachments. The plugin mirrors files in a dedicated Drive folder. Every sync can upload, download, rename and propagate deletions in both directions. Keep an independent backup.

## Install and connect

1. Copy `main.js`, `manifest.json` and `styles.css` into `<Vault>/.obsidian/plugins/obsidian-gdrive-sync/`. Enable the plugin in **Settings → Community plugins**.
2. In [Google Cloud Console](https://console.cloud.google.com/), enable the Google Drive API, configure the consent screen and create a **Desktop app** OAuth client. Add your test account if required. Google may expire refresh tokens for apps in testing.
3. In the desktop plugin settings, enter the client ID and secret. Select **Sign in with Google**. The browser returns to a temporary listener on 127.0.0.1. Check the result in Obsidian.
4. Choose a dedicated **Remote folder name**. The default is the vault name. An existing visible folder with that name at the Drive root may be adopted. Use the same name, Google account and OAuth client across devices.
5. Back up the vault and run **Sync now** manually on one device. Wait for it to finish before adding another device. An unbound index cannot start automatically. The first sync merges the two file sets. It can reintroduce previously deleted files.
6. For mobile, transfer **Export JSON** privately to **Import JSON** on your own device. Verify the target, especially if the local vault names differ. Never share the JSON or paste it into logs.

Startup, focus, edit and polling triggers are off by default. Enable only the triggers you want. All run the same two-way sync. With edit sync enabled, the plugin compares events received during a run against the committed files. Unconfirmed edits schedule one follow-up check. The queue holds up to 512 paths and falls back to rehashing local files on overflow. Polling runs while the host permits timers.

## Upgrading and changing targets

- Disable any other sync plugin for this vault before enabling this one. Use a separate folder when migrating from another plugin.
- The next full index write upgrades a bound v1 index to the compact v2 format. Older builds cannot read v2. Back up your vault and local plugin directory before upgrading. Avoid restoring stale sync state after other devices have made changes.
- Upgrading from the original unbound index disables automatic triggers. An old index without a verified account binding is blocked. Verify the Google account and folder, select **Reset local index**, then run **Sync now**. Re-enable automatic triggers as desired.
- If the bound folder is missing, restore it or restore access first. **Full rescan** refreshes Drive metadata and rehashes local files while preserving the baseline. It can propagate deletions.
- To switch accounts, OAuth clients, scopes or folder names, verify the intended destination before resetting the local index. Changing scope clears the saved refresh token and requires signing in again. Resetting forgets the baseline and cursor. It does not delete vault or Drive files.
- If the index cannot be read, sync stops. Inspect the local files and backup before resetting. Duplicate Drive names or file/folder path collisions must be resolved before syncing.

## Data and privacy

- Google OAuth and Drive are the only external services. OAuth credentials are sent directly to Google. The plugin sends file contents, names, folder relationships, timestamps and a root folder marker to Drive. Files remain readable in Drive. There is no additional end-to-end encryption or telemetry.
- The default `drive.file` scope is for app-managed items. Use a dedicated app-managed folder. Other items can be invisible to the plugin, including children of a folder being trashed. Do not mix unrelated files into that folder. Full `drive` access allows manually added items and can return metadata about unrelated changes. Only the selected subtree is retained in the sync index.
- Credentials are stored in local plugin settings in plain text. Exported JSON includes the refresh token and client secret. Protect the clipboard, backups and any other tools syncing the vault.
- `local-state.json` contains the account identifier, target, paths, file metadata, baseline and checkpoint. `local-cursor.json` holds a small checkpoint tied to a specific index revision. Both live in the plugin directory. This plugin excludes all community plugin folders, including itself, and does not transfer plugin code or plugin settings.
- Configuration sync is optional and off by default. It includes selected Obsidian preferences, themes and snippets. Workspace files and the community plugin list are excluded. Resolve conflicting configuration files manually. Additional ignore rules use vault-relative paths and globs such as `private/**`.

## Safety and performance

- Local metadata and Drive checksums are compared with the last shared version. Divergent note edits keep the local version and save the remote version as a conflict copy. A change detected during transfer stops the affected operation. Review **View sync log** and retry. Concurrent changes cannot be ruled out between a final check and a write.
- A missing item or access-loss event alone cannot authorize a local deletion. An explicit Drive trash change can propagate to descendants. Full scans check missing items against Drive. If an item was permanently deleted, moved outside the vault or became inaccessible, sync can stop. Check access and both copies before deciding whether to reset and merge.
- A complete same-parent folder rename with unambiguous file matches can be applied as a single folder operation. The plugin checks the local directory and verifies the visible Drive subtree before a remote rename. Empty, ambiguous and mixed changes use individual operations. A newly discovered or hidden child can stop the rename. Check the sync log and resolve excluded children before retrying.
- The default deletion threshold is 20 affected items, counting descendants before combining Drive trash calls. Set 0 to disable. Ignored children, changes to a visible remote subtree or failed preparatory operations block unsafe folder deletion. Local files follow Obsidian trash preferences. Empty directories are checked deepest first.
- A warm idle poll normally makes one single-page Drive changes request and writes only a small cursor. Authentication, additional pages, full scans and writes require more requests. An idle check still scans local metadata. When the directory structure and cached Drive metadata agree, only changed files need a three-way comparison. Drive echoes matching the saved metadata do not force a full index write. A single note update checks the folder and file in parallel. Folder creation and small transfers share the same limit of four simultaneous tasks in separate phases. Completed operations are saved at the end of a run. Partial runs keep the previous cursor.
- Large attachments are processed serially. Uploads above 5 MiB use 2 MiB chunks and resume from the last byte confirmed by Drive within the active session. The host still holds an entire file in memory. Interrupted sessions may restart on the next run.
- Disabling the plugin stops scheduling, closes the sign-in listener and prevents subsequent operations. A request or write already sent to the host may complete.

## Development

Use Node.js with npm. Run `npm install`, `npm run test`, `npm run lint` and `npm run build`. Tests use simulated Obsidian and Drive APIs. The 183-file regression in `tests/safety.test.ts` checks a ten-folder rename and all retained IDs. Before using important data, verify sign-in, sync and recovery in two disposable vaults.
