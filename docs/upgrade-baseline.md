# In-place upgrade baseline

The public 0.1.0 revision was `fa80ccbd6299909a34885b15241c1ad07b87aa55`.
The reviewed 0.2.0 source is preserved at `56dce98bb99e94dc7e227741c0c3dfd204b86fe7`.
Its production bundle matched the reviewed local bundle byte for byte
(SHA-256 `159fcab891c470fb598e7956f8a1b73882a58092fa0bd83a41eb91175a8661f1`).

The reviewed build adds preview and explicit folder creation, receive-only setup with
a persistent hold, per-path pause, Drive version and recovery tools, a health check,
and separate note, attachment and configuration controls. The public bundle failed
the packaged preview check because it lacked the preview command.

Both builds use plugin ID `gdrive-vault-sync-xhs`, minimum Obsidian version 1.6.6,
settings version 2 and the same local snapshot and cursor files. No reset, credential
migration or new permissions are needed. If the existing folder lacks a verified
account and destination, check the account and folder manually. Automatic sync
cannot replace that binding.

## Reproduce

Use the locked npm dependencies. Run `npm test`, `npm run lint` and `npm run smoke`.
The last command type-checks, builds the production bundle and loads it with the
real manifest in a simulated desktop host. The host provides synthetic OAuth and
Drive responses, a controllable clock and an in-memory vault.

At this baseline, 123 existing tests passed. The package checks exercise cancelled
setup, receiving a real fixture note, restarting with the hold, explicitly enabling
two-way sync, and loading a 0.1.0 snapshot with a newer cursor. They check startup,
focus, edits, polling, exclusions, offline edits, unverified bindings and cleanup.
These checks do not exercise an installed client, live Google accounts or two
physical devices. No release was published.
