import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { host, statePath, cursorPath, note } from './smoke-host';

afterEach(() => vi.useRealTimers());

it('cancels setup, receives a note and holds automatic sync across reload until explicit approval', async () => {
	const { load, overview, select, adapter, requests, cursors, messages } = host({ 'private.md': 'local' });
	const unload = await load();
	await select('preview-sync');
	await select('Cancel');
	expect(await adapter.exists(statePath)).toBe(false);
	expect(await adapter.exists('note.md')).toBe(false);
	await select('sync-now');
	await select('Receive only');
	await select('Confirm downloads');
	expect(await adapter.read('note.md')).toBe('abc');
	const held = await adapter.read(statePath);
	unload();

	const stop = await load();
	await vi.advanceTimersByTimeAsync(180000);
	expect(cursors).toEqual([]);
	expect(await adapter.read(statePath)).toBe(held);
	const page = await overview();
	expect(page).toMatch(/Receive only.*Sync now.*review two-way sync/i);
	expect(page).not.toContain('Automatic sync can run');
	await select('sync-now');
	await select('Review two-way sync');
	await select('Enable two-way sync');
	const before = cursors.length;
	await vi.advanceTimersByTimeAsync(180000);
	expect(cursors).toHaveLength(before + 1);
	expect(requests.filter(path => path.endsWith('/note?alt=media'))).toHaveLength(1);
	expect(messages).toContain('Set up this vault');
	expect(await adapter.read('private.md')).toBe('local');
	stop();
});

// 0.1.0 持久化格式，快照与增量游标通过 revision 配对。
function upgrade(verified: boolean) {
	const snapshot = JSON.stringify({
		version: 2, revision: 'saved', rootFolderId: 'folder', changesPageToken: 'older', lastSyncAt: 1000,
		target: verified ? {
			clientId: 'demo', accountId: 'account', vaultName: 'TestVault', folderName: 'Demo', scope: 'drive.file',
		} : undefined,
		base: { 'note.md': ['note', 1000] },
		remoteNodes: { note: {
			id: 'note', parentId: 'folder', type: 'file', name: 'note.md', size: 3, trashed: false,
			md5: note.md5Checksum, modifiedTime: note.modifiedTime,
		} },
	});
	const cursor = JSON.stringify({ revision: 'saved', changesPageToken: 'current', lastSyncAt: 2000 });
	const fixture = host({ 'note.md': 'abc', 'private.md': 'local', [statePath]: snapshot, [cursorPath]: cursor });
	return { ...fixture, snapshot, cursor };
}

it('uses the verified 0.1.0 target and cursor, retaining exclusions and configured triggers', async () => {
	const { load, adapter, settings, snapshot, listeners, cursors, requests } = upgrade(true);
	const original = structuredClone(settings);
	const stop = await load();
	expect(cursors).toEqual(['current']);
	expect(requests).not.toContain('/drive/v3/files');
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(cursors).toEqual(['current', 'next']);
	listeners.get('modify')!({ path: 'note.md' });
	await vi.advanceTimersByTimeAsync(11999);
	expect(cursors).toHaveLength(2);
	await vi.advanceTimersByTimeAsync(1);
	expect(cursors).toHaveLength(3);
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(settings).toEqual(original);
	expect(await adapter.read('private.md')).toBe('local');
	stop();
});

it('requires manual review for an unverified binding without looking up a replacement folder', async () => {
	const { load, select, adapter, messages, requests, snapshot, cursor, settings, listeners } = upgrade(false);
	const before = structuredClone(settings);
	const stop = await load();
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(180000);
	expect(requests).toEqual([]);
	expect(settings).toEqual(before);
	await select('sync-now');
	expect(messages.join(' ')).toMatch(/check your account and folder/i);
	expect(requests.filter(path => path.startsWith('/drive/v3/files') || path.includes('/changes'))).toEqual([]);
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	expect(await adapter.read('note.md')).toBe('abc');
	stop();
});

it('previews an offline edit after upgrade without merging or advancing the checkpoint', async () => {
	const { load, select, adapter, settings, messages, cursors, snapshot, cursor } = upgrade(true);
	settings.syncOnStartup = false;
	await adapter.write('note.md', 'edited offline before upgrade');
	const stop = await load();
	expect(cursors).toEqual([]);
	await select('preview-sync');
	expect(messages.join(' ')).toMatch(/update on drive/i);
	const schedule = messages.find(line => line.includes('Automatic sync can run'));
	expect(schedule).toMatch(/12 seconds after edits.*focus.*every 3 minutes/i);
	expect(schedule).not.toMatch(/startup/i);
	await select('Close preview');
	expect(cursors).toEqual(['current']);
	expect(await adapter.read('note.md')).toBe('edited offline before upgrade');
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('keeps a paused path on dismissal and reviews a missing shared version before resuming', async () => {
	const { load, select, adapter, settings, panel, messages } = upgrade(true);
	settings.syncOnStartup = false;
	const saved = JSON.parse(await adapter.read(statePath)) as { base: object };
	saved.base = {};
	await adapter.write(statePath, JSON.stringify(saved));
	const stop = await load();
	expect(await panel()).toContain('Sync this file with Drive');
	await select('Pause Drive sync for this path');
	expect(messages.join(' ')).toMatch(/renam/i);
	const actions = await panel();
	expect(actions).not.toContain('Sync this file with Drive');
	expect(actions).toContain('Save Drive copy');
	await select('Resume Drive sync for this path');
	expect(messages.join(' ')).toMatch(/no shared version/i);
	expect(settings).toMatchObject({ pausedPaths: ['note.md'] });
	await select('Close preview');
	stop();
	const unload = await load();
	await panel();
	await select('Resume Drive sync for this path');
	await select('Resume and sync');
	expect(settings).toMatchObject({ pausedPaths: [] });
	expect(await adapter.read('note.md')).toBe('abc');
	unload();
});

it('shows the two-way conflict transfers and uses the exact copy name approved in preview', async () => {
	const { load, select, adapter, messages, expand, requests, writes, uploads, drive, driveIO } = host({ 'note.md': 'mine' });
	drive.allowUpload = true;
	const stop = await load();
	await select('preview-sync');
	await select('Merge both sides');
	expand();
	expect(messages.join(' ')).toMatch(/Two-way sync · ↑ 2 +↓ 1/);
	const effect = messages.find(text => text.startsWith('note.md · Keep local and update Drive'));
	const copy = effect?.split(' → ')[1];
	expect(copy).toMatch(/^note \(conflict .+\)\.md$/);
	await vi.advanceTimersByTimeAsync(3000);
	const before = driveIO.length;
	await select('Confirm merge');
	expect(driveIO.length - before).toBe(8);
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(1);
	expect(requests).toContain('/drive/v3/files/note/copy');
	expect(requests).not.toContain('/drive/v3/files/generateIds');
	expect(uploads).toEqual(['mine']);
	expect([...writes]).toEqual([[copy, 'abc'], ['note.md', 'mine']]);
	expect(await adapter.read('note.md')).toBe('mine');
	expect(await adapter.read(copy!)).toBe('abc');
	expect(messages.at(-1)).toContain('2 files uploaded · 1 file downloaded. Saved 1 conflict copy');
	stop();
});

it('receives only a reviewed local recovery copy, skipping local drafts and all Drive writes', async () => {
	const { load, select, adapter, messages, expand, requests, writes } = host({ 'note.md': 'mine', 'draft.md': 'local' });
	const stop = await load();
	await select('preview-sync');
	expect(messages.join(' ')).toMatch(/TestVault.*account.*Renamed library.*1 visible Drive item/);
	await select('Receive only');
	expand();
	expect(messages.join(' ')).not.toMatch(/Two-way sync ·|Keep local and update Drive/);
	expect(messages.join(' ')).toMatch(/0 identical.*0 missing.*1 local-only.*1 conflicting/);
	expect(messages.join(' ')).toMatch(/Receive only · ↑ 0 +↓ 1/);
	const effect = messages.find(text => text.startsWith('note.md · Keep both originals'));
	const copy = effect?.split(' → ')[1];
	expect(copy).toMatch(/^GDrive recovery\/note \(Drive .+\)\.md$/);
	await vi.advanceTimersByTimeAsync(3000);
	await select('Confirm downloads');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(1);
	expect(writes.size).toBe(0);
	expect(await adapter.read('note.md')).toBe('mine');
	expect(await adapter.read(copy!)).toBe('abc');
	expect(messages.at(-1)).toContain('1 file downloaded · 1 skipped');
	expect(messages.at(-1)).toMatch(/GDrive recovery.*Sync now.*review.*two-way/);
	stop();
});

it('leaves both configuration originals intact with a visible unresolved conflict', async () => {
	const path = '.obsidian/bookmarks.json';
	const { load, select, adapter, messages, expand, requests, writes, settings, remote, folders } = host({ [path]: 'mine' });
	settings.syncConfigDir = true;
	folders.add('.obsidian');
	remote.name = 'bookmarks.json';
	remote.parents = ['config'];
	const stop = await load();
	await select('preview-sync');
	await select('Merge both sides');
	expand();
	expect(messages.join(' ')).toMatch(/Two-way sync · ↑ 0 +↓ 0/);
	expect(messages.join(' ')).toMatch(/Configuration conflict · No overwrite.*\.obsidian\/bookmarks.json/);
	await select('Confirm merge');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(0);
	expect(writes.size).toBe(0);
	expect(await adapter.read(path)).toBe('mine');
	expect(messages.at(-1)).toMatch(/No changes applied.*Bookmarks.*\.obsidian\/bookmarks.json.*Preview sync/);
	stop();
	messages.length = 0;
	const unload = await load();
	await vi.advanceTimersByTimeAsync(360000);
	expect(messages.filter(m => m.includes('Preview sync'))).toEqual([]);
	expect(messages.at(-1)).toContain('Bookmarks');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(0);
	expect(writes.size).toBe(0);
	expect(await adapter.read(path)).toBe('mine');
	unload();
});

it('counts identical files separately from affected paths and transfers nothing', async () => {
	const { load, select, messages, requests, writes } = host({ 'note.md': 'abc' });
	const stop = await load();
	await select('preview-sync');
	await select('Merge both sides');
	expect(messages.join(' ')).toMatch(/1 identical/);
	expect(messages.join(' ')).toMatch(/Two-way sync · ↑ 0 +↓ 0 .*0 affected/);
	await select('Confirm merge');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(0);
	expect(writes.size).toBe(0);
	stop();
});

it.each([
	['en', 'Sync complete · 1 file uploaded', 'Vault is already up to date.'],
	['zh', '同步完成 · 已上传 1 个文件', '已是最新，无需同步。'],
])('reports only completed changes after a ribbon upload in %s', async (language, uploaded, unchanged) => {
	const { load, adapter, select, drive, messages, getLanguage } = upgrade(true);
	getLanguage.mockReturnValue(language);
	drive.allowUpload = true;
	const stop = await load();
	expect(messages).not.toContain(unchanged);
	await adapter.write('note.md', 'private edit');
	await select(language === 'zh' ? '将本库与 Google Drive 同步' : 'Sync vault with Google Drive');
	expect(messages.at(-1)).toBe(uploaded);
	await select('sync-now');
	expect(messages.at(-1)).toBe(unchanged);
	stop();
});

it('keeps the English sync notice on older hosts without the language API', async () => {
	const { load, select, messages, requireApiVersion, getLanguage } = upgrade(true);
	requireApiVersion.mockReturnValue(false);
	const stop = await load();
	await select('sync-now');
	expect(getLanguage).not.toHaveBeenCalled();
	expect(messages.at(-1)).toBe('Vault is already up to date.');
	stop();
});

it('stops a one-click ribbon upload if the cached Google account changed after startup', async () => {
	const { load, adapter, select, drive, uploads, account, messages, importCredentials } = upgrade(true);
	drive.allowUpload = true;
	const stop = await load();
	const cursor = await adapter.read(cursorPath);
	const before = await adapter.read(statePath);
	await adapter.write('note.md', 'private edit');
	account.permissionId = 'another-account';
	await importCredentials({
		clientId: 'demo',
		clientSecret: 'sample',
		refreshToken: 'fixture-another',
		remoteFolderName: 'Demo',
	});
	await select('Sync vault with Google Drive');
	expect(uploads).toEqual([]);
	expect(messages.at(-1)).toMatch(/check your account and folder/i);
	expect(await adapter.read(statePath)).toBe(before);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('invalidates approval if the signed-in account changed during preview', async () => {
	const { load, select, adapter, messages, requests, account, drive } = host();
	const stop = await load();
	await select('preview-sync');
	await select('Merge both sides');
	// Access token expires during review and rotates to a different account on confirmation
	await vi.advanceTimersByTimeAsync(3_600_000);
	drive.rotateRefreshToken = 'fixture-rotated';
	account.permissionId = 'different';
	await select('Confirm merge');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(0);
	expect(await adapter.exists('note.md')).toBe(false);
	expect(await adapter.exists(statePath)).toBe(false);
	expect(messages.at(-1)).toMatch(/account changed/i);
	stop();
});

it('requires fresh review when the copy destination becomes occupied before confirmation', async () => {
	const { load, select, adapter, messages, expand, requests, writes } = host({ 'note.md': 'mine' });
	const stop = await load();
	await select('preview-sync');
	await select('Merge both sides');
	expand();
	const path = messages.find(text => text.startsWith('note.md · Keep local and update Drive'))!.split(' → ')[1]!;
	await adapter.write(path, 'unrelated');
	messages.length = 0;
	await select('Confirm merge');
	await select('Merge both sides');
	expand();
	expect(messages.join(' ')).toContain('Changes detected during review');
	expect(messages.find(text => text.startsWith('note.md · Keep local and update Drive'))!.split(' → ')[1]).not.toBe(path);
	await select('Cancel');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(0);
	expect(writes.size).toBe(0);
	expect(await adapter.read(path)).toBe('unrelated');
	expect(await adapter.exists(statePath)).toBe(false);
	stop();
});

async function editPreview(initialEdit = true) {
	const fixture = upgrade(true);
	fixture.drive.allowUpload = true;
	Object.assign(fixture.settings, { autoSyncDelaySec: 15, syncOnFocus: false, syncOnStartup: false, pollIntervalMin: 0 });
	const stop = await fixture.load();
	async function edit(text: string) {
		await fixture.adapter.write('note.md', text);
		fixture.listeners.get('modify')!({ path: 'note.md' });
	}
	if (initialEdit) await edit('first');
	await vi.advanceTimersByTimeAsync(3000);
	await fixture.select('preview-sync');
	return { ...fixture, edit, stop };
}

it('keeps polling on time when the focus trigger changes and applies the saved choice after reload', async () => {
	const { setting, load, listeners, cursors } = upgrade(true);
	const stop = await load();
	await vi.advanceTimersByTimeAsync(179000);
	await setting('Automatic sync', 'Automatic triggers');
	await setting('Sync on window focus', 'Toggle');
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(999);
	expect(cursors).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(1);
	expect(cursors).toHaveLength(2);
	stop();
	const unload = await load();
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(180000);
	expect(cursors).toHaveLength(4);
	unload();
});

it('keeps the original edit deadline when a preview closes at second four', async () => {
	const { select, uploads, messages, cursors, stop } = await editPreview();
	expect(messages.join(' ')).toMatch(/closing.*applies no changes/i);
	const schedule = messages.find(line => line.includes('Automatic sync can run'));
	expect(schedule).toMatch(/15 seconds after edits/i);
	expect(schedule).not.toMatch(/focus|every|startup/i);
	await vi.advanceTimersByTimeAsync(1000);
	await select('Close preview');
	expect(messages.at(-1)).toMatch(/preview closed/i);
	await vi.advanceTimersByTimeAsync(10999);
	expect(uploads).toEqual([]);
	await vi.advanceTimersByTimeAsync(1);
	expect(uploads).toEqual(['first']);
	await vi.advanceTimersByTimeAsync(90000);
	expect(cursors).toHaveLength(2);
	stop();
});

it('defers an edit made during review until dismissal when its deadline has passed', async () => {
	const { edit, dismiss, uploads, cursors, stop } = await editPreview(false);
	await edit('during');
	await vi.advanceTimersByTimeAsync(16000);
	expect(cursors).toHaveLength(1);
	expect(uploads).toEqual([]);
	await dismiss();
	await vi.advanceTimersByTimeAsync(1);
	expect(uploads).toEqual(['during']);
	await vi.advanceTimersByTimeAsync(90000);
	expect(cursors).toHaveLength(2);
	stop();
});

it('includes the latest edit in one overdue run and does not retry a rejected upload', async () => {
	const { edit, select, drive, uploads, cursors, stop } = await editPreview();
	drive.failUpload = true;
	await vi.advanceTimersByTimeAsync(13000);
	await edit('latest');
	expect(cursors).toHaveLength(1);
	expect(uploads).toEqual([]);
	await select('Close preview');
	await vi.advanceTimersByTimeAsync(1);
	expect(uploads).toEqual(['latest']);
	await vi.advanceTimersByTimeAsync(90000);
	expect(cursors).toHaveLength(2);
	expect(uploads).toEqual(['latest']);
	stop();
});

it('retains an edit approved after a changed preview without automatically retrying a rejected upload', async () => {
	const { adapter, listeners, select, drive, uploads, cursors, stop } = await editPreview(false);
	const mtime = (await adapter.stat('note.md'))!.mtime;
	await adapter.writeBinary('note.md', new TextEncoder().encode('xyz').buffer, { mtime });
	listeners.get('modify')!({ path: 'note.md' });
	await select('Sync now');
	drive.failUpload = true;
	await select('Sync now');
	expect(uploads).toEqual(['xyz']);
	const runs = cursors.length;
	await vi.advanceTimersByTimeAsync(90000);
	expect(cursors).toHaveLength(runs);
	expect(uploads).toEqual(['xyz']);
	drive.failUpload = false;
	await select('sync-now');
	expect(uploads).toEqual(['xyz', 'xyz']);
	stop();
});

it.each(['first', 'later'])('coalesces same-stat edits during an upload ending with %s', async text => {
	const { adapter, listeners, select, remote, tree, uploads, cursors, stop } = await editPreview();
	let finish!: () => void;
	tree.wait = new Promise<void>(resolve => { finish = resolve; });
	await select('Sync now');
	expect(uploads).toEqual(['first']);
	const runs = cursors.length;
	const mtime = (await adapter.stat('note.md'))!.mtime;
	for (const version of ['draft', text]) {
		await adapter.writeBinary('note.md', new TextEncoder().encode(version).buffer, { mtime });
		listeners.get('modify')!({ path: 'note.md' });
	}
	await vi.advanceTimersByTimeAsync(16000);
	expect(cursors).toHaveLength(runs);
	remote.md5Checksum = createHash('md5').update('first').digest('hex');
	remote.size = '5';
	finish();
	await vi.advanceTimersByTimeAsync(90000);
	expect(uploads).toEqual(text === 'first' ? ['first'] : ['first', 'later']);
	expect(cursors).toHaveLength(runs + (text === 'first' ? 0 : 1));
	stop();
});

it('consumes the scheduled edit after approval without an extra run at the deadline', async () => {
	const { select, uploads, cursors, stop } = await editPreview();
	await select('Sync now');
	expect(uploads).toEqual(['first']);
	const runs = cursors.length;
	await vi.advanceTimersByTimeAsync(90000);
	expect(cursors).toHaveLength(runs);
	expect(uploads).toEqual(['first']);
	stop();
});

it('discards deferred work on unload even if review runs past the deadline', async () => {
	const { uploads, cursors, stop } = await editPreview();
	await vi.advanceTimersByTimeAsync(16000);
	stop();
	await vi.advanceTimersByTimeAsync(90000);
	expect(cursors).toHaveLength(1);
	expect(uploads).toEqual([]);
});

it('preserves the edit deadline across focus review without reopening after the edit trigger is consumed', async () => {
	const { settings, load, listeners, adapter, select, cursors, messages } = upgrade(true);
	Object.assign(settings, { syncOnStartup: false, massDeleteThreshold: 1, pollIntervalMin: 0 });
	const stop = await load();
	await adapter.remove('note.md');
	listeners.get('delete')!({ path: 'note.md' });
	await vi.advanceTimersByTimeAsync(3000);
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(messages.join(' ')).toMatch(/trash on drive/i);
	expect(messages.join(' ')).toMatch(/automatic sync.*deletions/i);
	await select('Close preview');
	await vi.advanceTimersByTimeAsync(9000);
	expect(cursors).toHaveLength(2);
	await select('Close preview');
	await vi.advanceTimersByTimeAsync(90000);
	expect(cursors).toHaveLength(2);
	stop();
});

it('stops when the app marker and the folder name resolve to different destinations', async () => {
	const { load, select, messages, drive, adapter } = host();
	drive.byName = ['another'];
	const stop = await load();
	await select('sync-now');
	expect(messages.join(' ')).toMatch(/multiple Drive folders.*rename/i);
	expect(drive.created).toEqual([]);
	expect(await adapter.exists(statePath)).toBe(false);
	stop();
});

it('never looks up a replacement when the saved binding vanishes during review', async () => {
	const { load, select, settings, adapter, messages, requests, uploads } = upgrade(true);
	settings.syncOnStartup = false;
	const stop = await load();
	await adapter.write('note.md', 'new');
	await select('preview-sync');
	await adapter.remove(statePath);
	requests.length = 0;
	await select('Sync now');
	expect(requests).not.toContain('/drive/v3/files');
	expect(messages.at(-1)).toMatch(/check your account and folder/i);
	expect(uploads).toEqual([]);
	expect(await adapter.exists(statePath)).toBe(false);
	stop();
});

it('keeps approval for unchanged downloads when only a skipped local draft is edited', async () => {
	const { load, select, adapter, uploads, messages } = host({ 'draft.md': 'draft' });
	const stop = await load();
	await select('preview-sync');
	await select('Receive only');
	await adapter.write('draft.md', 'still private');
	await select('Confirm downloads');
	expect(await adapter.exists('note.md')).toBe(true);
	expect(await adapter.read('note.md')).toBe('abc');
	expect(await adapter.read('draft.md')).toBe('still private');
	expect(uploads).toEqual([]);
	expect(messages.at(-1)).toMatch(/1 file downloaded.*1 skipped.*Automatic sync paused/i);
	stop();
});

it('stops first receipt when the reviewed folder disappears instead of offering to create another', async () => {
	const { load, select, drive, messages, adapter, uploads } = host({ 'draft.md': 'keep' });
	const stop = await load();
	await select('preview-sync');
	await select('Receive only');
	drive.tagged = false;
	await select('Confirm downloads');
	expect(messages.at(-1)).toMatch(/check your account and folder/i);
	expect(drive.created).toEqual([]);
	expect(uploads).toEqual([]);
	expect(await adapter.exists('note.md')).toBe(false);
	expect(await adapter.exists(statePath)).toBe(false);
	stop();
});

it('rechecks a new destination and never creates over a newly visible empty library', async () => {
	const { load, select, messages, drive, adapter } = host();
	drive.tagged = false;
	const stop = await load();
	await select('sync-now');
	expect(messages.join(' ')).toContain('No matching folder is visible');
	await select('Cancel');
	expect(drive.created).toEqual([]);
	await select('sync-now');
	drive.empty = true;
	drive.byName = ['folder'];
	drive.folderName = 'Demo';
	await select('Create folder and sync');
	expect(messages.join(' ')).toMatch(/Changes detected.*Demo.*0 visible Drive items.*Existing folder/);
	await select('Receive only');
	drive.folderName = 'Renamed during review';
	await select('Confirm downloads');
	expect(messages.join(' ')).toMatch(/Changes detected.*Renamed during review/);
	await select('Cancel');
	expect(await adapter.exists(statePath)).toBe(false);
	expect(drive.created).toEqual([]);
	drive.byName = [];
	await select('sync-now');
	await select('Create folder and sync');
	expect(drive.created).toEqual(['Demo']);
	expect(await adapter.exists(statePath)).toBe(true);
	stop();
});

it.each(['Receive only', 'Merge both sides'])('reports creating only an empty local folder via %s', async mode => {
	const { load, drive, select, messages, expand, folders } = host({ 'note.md': 'abc' });
	drive.emptyFolder = true;
	const stop = await load();
	await select('preview-sync');
	await select(mode);
	expand();
	expect(messages).toContain('Create local folder · 1');
	expect(messages).toContain('Empty');
	expect(folders.has('Empty')).toBe(false);
	await select(mode === 'Receive only' ? 'Confirm downloads' : 'Confirm merge');
	expect(folders.has('Empty')).toBe(true);
	expect(messages.at(-1)).toContain('1 folder created');
	stop();
});

it('loads folder move descendants only on expansion and shows the next page on request', async () => {
	const { load, settings, snapshot, adapter, folders, select, expand, messages } = upgrade(true);
	settings.syncOnStartup = false;
	const saved = JSON.parse(snapshot) as { remoteNodes: Record<string, object>; base: Record<string, [string, number]> };
	folders.add('new');
	const root = { id: 'old', name: 'old', type: 'folder', parentId: 'folder', size: 0, md5: '', modifiedTime: note.modifiedTime, trashed: false };
	saved.remoteNodes.old = root;
	saved.base.old = ['old', 1000];
	for (let i = 0; i < 101; i++) {
		const id = 'file' + String(i).padStart(3, '0');
		const name = id + '.md';
		saved.remoteNodes[id] = { ...root, id, name, type: 'file', parentId: 'old', size: id.length,
			md5: createHash('md5').update(id).digest('hex') };
		saved.base['old/' + name] = [id, 1000];
		await adapter.write('new/' + name, id);
	}
	await adapter.write(statePath, JSON.stringify(saved));
	const stop = await load();
	await select('preview-sync');
	expect(messages).toContain('Move on Drive · old/ → new/ · 101 files, 1 folder');
	const visible = () => messages.filter(text => text.startsWith('old/file'));
	expect(visible()).toHaveLength(0);
	expand();
	expect(visible()).toHaveLength(100);
	await select('Show more');
	expect(visible()).toHaveLength(101);
	expect(visible().at(-1)).toBe('old/file100.md → new/file100.md');
	await select('Close preview');
	stop();
});

it('reviews even a single deletion on full rescan and leaves files and checkpoints intact on cancel', async () => {
	const { load, settings, select, messages, adapter, snapshot, cursor } = upgrade(true);
	settings.syncOnStartup = false;
	await adapter.remove('note.md');
	const stop = await load();
	await select('full-rescan-sync');
	expect(messages).toContain('Trash on Drive · 1 file, 0 folders');
	await select('Close preview');
	expect(adapter.write).not.toHaveBeenCalled();
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	expect(await adapter.exists('note.md')).toBe(false);
	stop();
});

it('labels full rescan consistently and requires review from settings too', async () => {
	const { load, settings, setting, commandNames, select, adapter, messages } = upgrade(true);
	settings.syncOnStartup = false;
	await adapter.write('note.md', 'changed');
	const stop = await load();
	expect(commandNames.get('full-rescan-sync')).toBe('Full rescan and sync');
	await setting('Troubleshooting', 'Maintenance');
	await setting('Index and rescan', 'Full rescan and sync');
	expect(messages).toContain('Update on Drive · 1');
	await select('Close preview');
	expect(await adapter.read('note.md')).toBe('changed');
	stop();
});

it('explains the consequences of resetting and keeps the original binding and cursor on cancellation', async () => {
	const { load, settings, setting, select, adapter, messages, snapshot, cursor, cursors } = upgrade(true);
	settings.syncOnStartup = false;
	const stop = await load();
	await setting('Troubleshooting', 'Maintenance');
	await setting('Reset local index', 'Reset local index');
	expect(messages.join(' ')).toMatch(/binding.*baseline.*cursor.*keep.*files.*merge.*restore.*manual/i);
	await select('Cancel');
	expect(adapter.write).not.toHaveBeenCalled();
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	await select('sync-now');
	expect(cursors).toEqual(['current']);
	stop();
});

it('keeps all files after a confirmed reset and blocks background requests until manual setup across reload', async () => {
	const { load, settings, setting, select, adapter, listeners, messages, requests } = upgrade(true);
	const stop = await load();
	await setting('Troubleshooting', 'Maintenance');
	await setting('Reset local index', 'Reset local index');
	await select('Reset local index');
	expect(messages.at(-1)).toMatch(/index reset/i);
	expect(await adapter.exists(cursorPath)).toBe(false);
	expect(await adapter.read('note.md')).toBe('abc');
	expect(await adapter.read('private.md')).toBe('local');
	requests.length = 0;
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(180000);
	stop();
	const unload = await load();
	listeners.get('modify')!({ path: 'note.md' });
	await vi.advanceTimersByTimeAsync(180000);
	expect(requests).toEqual([]);
	expect(settings.syncOnStartup).toBe(true);
	await select('sync-now');
	expect(messages).toContain('Set up this vault');
	await select('Merge both sides');
	await select('Confirm merge');
	await vi.advanceTimersByTimeAsync(180000);
	expect(requests).toContain('/drive/v3/changes');
	unload();
});

async function trackedNotes(count = 337, folder = false, threshold?: number, version?: string) {
	const fixture = host();
	const { load, settings, tree, select, adapter, folders } = fixture;
	settings.syncOnStartup = false;
	if (threshold !== undefined) Object.assign(settings, { massDeleteThreshold: threshold });
	if (folder) {
		folders.add('Box');
		tree.items.push({ id: 'box', name: 'Box', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder' });
	}
	const paths: string[] = [];
	for (let i = 0; i < count; i++) {
		const name = i + '.md';
		const path = (folder ? 'Box/' : '') + name;
		paths.push(path);
		await adapter.write(path, 'abc');
		tree.items.push({ ...note, name, id: 'id' + i, parents: [folder ? 'box' : 'folder'], ...(version ? { version } : {}) });
	}
	const stop = await load();
	await select('sync-now');
	await select('Merge both sides');
	await select('Confirm merge');
	fixture.vault.readBinary.mockClear();
	fixture.driveIO.length = fixture.messages.length = fixture.requests.length = 0;
	return { ...fixture, stop, paths };
}

async function removedFiles(count: number, folder = false, threshold?: number) {
	const fixture = await trackedNotes(count, folder, threshold);
	const { paths, adapter, folders, stop } = fixture;
	for (const path of paths) await adapter.remove(path);
	folders.delete('Box');
	return { ...fixture, stop };
}

it('retains the previous checkpoint when a trash request loses access and retries only the remaining file', async () => {
	const { select, stop, messages, tree, cursors } = await removedFiles(2);
	tree.deny = 'id1';
	await select('sync-now');
	expect(messages.at(-1)).toMatch(/1 failed/);
	expect(tree.trash).toEqual(['id0']);
	tree.deny = '';
	await select('sync-now');
	expect(cursors).toEqual(['initial', 'initial']);
	expect(tree.trash).toEqual(['id0', 'id1']);
	stop();
});

it('requires another review when a descendant revision changed inside a collapsed folder deletion', async () => {
	const { select, stop, messages, tree } = await removedFiles(1, true);
	await select('sync-now');
	expect(messages).toContain('Trash on Drive · 1 file, 1 folder');
	const child = tree.items[1]!;
	child.modifiedTime = '2026-02-01T00:00:00Z';
	tree.changes.push({ fileId: child.id, file: child });
	await select('Sync now');
	expect(tree.trash).toEqual([]);
	expect(messages.join(' ')).toMatch(/changes detected during review/i);
	await select('Sync now');
	expect(tree.trash).toEqual(['box']);
	stop();
});

it.each([
	[19, undefined, false], [20, undefined, true], [20, 0, false],
] as const)('checks %i ordinary deletions at threshold %s', async (count, threshold, review) => {
	const { select, stop, tree, messages } = await removedFiles(count, false, threshold);
	await select('sync-now');
	if (review) {
		expect(messages).toContain('Trash on Drive · 20 files, 0 folders');
		await select('Close preview');
	}
	expect(tree.trash).toHaveLength(review ? 0 : count);
	stop();
});

it('protects an unlisted new child on the final subtree check even when the count limit is off', async () => {
	const { select, stop, tree, messages } = await removedFiles(1, true, 0);
	await select('sync-now');
	expect(messages).toContain('Trash on Drive · 1 file, 1 folder');
	tree.items.push({ ...note, name: 'new.md', parents: ['box'] });
	await select('Sync now');
	expect(messages.at(-1)).toMatch(/1 failed/);
	expect(tree.trash).toEqual([]);
	stop();
});

it('reviews a revised child again when only the parent appears in Drive trash changes', async () => {
	const { select, stop, tree, adapter, messages } = await trackedNotes(1, true);
	const [parent, child] = tree.items;
	parent!.trashed = true;
	tree.changes.push({ fileId: 'box', file: parent! });
	Object.assign(child!, { trashed: true, version: '2' });
	await select('sync-now');
	expect(messages).toContain('Trash on this device · 1 file, 1 folder');
	child!.version = '3';
	await select('Sync now');
	expect(messages.join(' ')).toMatch(/changes detected during review/i);
	expect(await adapter.read('Box/0.md')).toBe('abc');
	await select('Close preview');
	stop();
});

it.each(['moved', 'inaccessible'])('keeps the %s child when the deletion feed still reports trash', async mode => {
	const { select, stop, tree, drive, adapter, messages, fileManager } = await trackedNotes(1, true);
	for (const item of tree.items) {
		item.trashed = true;
		tree.changes.push({ fileId: item.id, file: { ...item } });
	}
	await select('sync-now');
	expect(messages).toContain('Trash on this device · 1 file, 1 folder');
	if (mode === 'moved') Object.assign(tree.items[1]!, { trashed: false, parents: ['outside'] });
	else drive.failedPath = '/drive/v3/files/id0';
	await select('Sync now');
	expect(fileManager.trashFile).not.toHaveBeenCalled();
	expect(await adapter.read('Box/0.md')).toBe('abc');
	expect(messages.at(-1)).toMatch(/1 failed/);
	stop();
});

it('sends a reviewed Drive deletion through the vault trash preference', async () => {
	const { load, settings, tree, fileManager, select, adapter, messages, remote } = upgrade(true);
	settings.syncOnStartup = false;
	Object.assign(remote, { trashed: true });
	tree.changes.push({ fileId: note.id, file: remote });
	const stop = await load();
	await select('preview-sync');
	expect(messages).toContain('Trash on this device · 1 file, 0 folders');
	await select('Sync now');
	expect(fileManager.trashFile).toHaveBeenCalledWith(expect.objectContaining({ path: 'note.md' }));
	expect(await adapter.exists('note.md')).toBe(false);
	stop();
});

it('keeps the parent and an excluded child when a directory disappears locally', async () => {
	const { select, stop, tree, settings, load, messages } = await removedFiles(2, true, 0);
	stop();
	settings.ignorePatterns = 'Box/1.md';
	const unload = await load();
	await select('preview-sync');
	expect(messages).toContain('Trash on Drive · 1 file, 0 folders');
	await select('Sync now');
	expect(tree.trash).toEqual(['id0']);
	unload();
});

it('reviews retries and opens held recovery copies without sharing drafts until two-way approval', async () => {
	const { load, select, adapter, messages, expand, requests, writes, drive, opened } = host({ 'note.md': 'mine', 'draft.md': 'private' });
	const unload = await load();
	await select('sync-now');
	await select('Receive only');
	await select('Confirm downloads');
	const [copy] = (await adapter.list('GDrive recovery')).files;
	unload();
	const stop = await load();
	await select('sync-now');
	expect(messages.join(' ')).toContain('0 downloads remaining');
	await select('Retry downloads');
	await select('Confirm downloads');
	await select('sync-now');
	await select('View recovery copies');
	await select(copy!);
	expect(opened).toEqual([['tab', copy]]);
	await select('sync-now');
	await select('Review two-way sync');
	expand();
	expect(messages).toContain('draft.md');
	expect(messages.join(' ')).toMatch(/Two-way sync · ↑ 3 +↓ 0.*Move recovery copy/);
	await select('Close preview');
	await vi.advanceTimersByTimeAsync(180000);
	expect(writes.size).toBe(0);
	drive.allowUpload = true;
	await select('sync-now');
	await select('Review two-way sync');
	await select('Enable two-way sync');
	expect(writes.get('draft.md')).toBe('private');
	expect(writes.get('note.md')).toBe('mine');
	expect([...writes.values()].filter(value => value === 'abc')).toHaveLength(1);
	expect(await adapter.exists(copy!)).toBe(false);
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(1);
	stop();
});

it('keeps an indefinite automatic pause on one device after reload and preserves trigger preferences', async () => {
	const { load, select, listeners, settings, messages, cursors, adapter } = upgrade(true);
	const stop = await load();
	listeners.get('click')!();
	await select('Pause until resumed manually');
	expect(messages.join(' ')).toMatch(/paused until you resume/i);
	stop();
	const unload = await load();
	await adapter.write('note.md', 'local changes');
	listeners.get('modify')!({ path: 'note.md' });
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(7200000);
	expect(cursors).toEqual(['current']);
	expect(settings).toMatchObject({ syncOnStartup: true, syncOnFocus: true, autoSync: true, pollIntervalMin: 3 });
	await select('preview-sync');
	expect(messages.join(' ')).toMatch(/update on drive/i);
	await select('Close preview');
	unload();
	const second = upgrade(true);
	const unloadSecond = await second.load();
	expect(second.cursors).toEqual(['current']);
	unloadSecond();
});

it('offers a 15 minute automatic pause from review, holds one deletion on cancel and resumes only after approval', async () => {
	const { stop, select, messages, tree, listeners, cursors } = await removedFiles(1);
	await select('preview-sync');
	await select('Pause automatic sync');
	await select('Pause for 15 minutes');
	expect(messages.join(' ')).toMatch(/paused.*15 min/i);
	const before = cursors.length;
	await vi.advanceTimersByTimeAsync(899999);
	expect(cursors).toHaveLength(before);
	messages.length = 0;
	await vi.advanceTimersByTimeAsync(1);
	expect(messages.join(' ')).toMatch(/trash on drive/i);
	await select('Close preview');
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(180000);
	expect(tree.trash).toEqual([]);
	listeners.get('click')!();
	await select('Review and resume');
	await select('Sync and resume');
	expect(tree.trash).toEqual(['id0']);
	const resumed = cursors.length;
	await vi.advanceTimersByTimeAsync(180000);
	expect(cursors).toHaveLength(resumed + 1);
	stop();
});

it('restores triggers after an overdue one hour automatic pause without transferring a paused path', async () => {
	const { load, overview, settings, setting, select, messages, requests, cursors, adapter, listeners } = upgrade(true);
	Object.assign(settings, { pausedPaths: ['note.md'] });
	const stop = await load();
	await setting('Automatic sync', 'Pause automatic sync');
	await select('Pause for 1 hour');
	await adapter.write('note.md', 'paused draft');
	expect(await overview()).toMatch(/60 min until review/i);
	messages.length = 0;
	await vi.advanceTimersByTimeAsync(3540000);
	expect(cursors).toHaveLength(1);
	expect(messages.at(-1)).toMatch(/1 min until review/i);
	expect(messages).toContain('Paused · 1 min until review');
	const page = await overview();
	expect(page).toMatch(/1 min until review.*Review and resume/);
	expect(page).not.toContain('Automatic sync can run');
	stop();
	await vi.advanceTimersByTimeAsync(61000);
	messages.length = 0;
	const unload = await load();
	expect(messages).toContain('Automatic sync resumed.');
	expect(messages).not.toContain('Preview sync');
	expect(cursors).toHaveLength(2);
	expect(settings).toMatchObject({ pausedPaths: ['note.md'] });
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(cursors).toHaveLength(3);
	expect(requests.filter(url => /upload|media/.test(url))).toHaveLength(0);
	expect(await adapter.read('note.md')).toBe('paused draft');
	unload();
});

it('reviews manual writes during an automatic pause and rechecks concurrent edits without releasing the pause', async () => {
	const { load, select, listeners, adapter, messages, drive, uploads, cursors } = upgrade(true);
	drive.allowUpload = true;
	const stop = await load();
	listeners.get('click')!();
	await select('Pause until resumed manually');
	await adapter.write('note.md', 'my first draft');
	listeners.get('modify')!({ path: 'note.md' });
	await select('sync-now');
	expect(uploads).toEqual([]);
	expect(messages.join(' ')).toMatch(/syncing once keeps automatic sync paused/i);
	await adapter.write('note.md', 'another edit');
	listeners.get('modify')!({ path: 'note.md' });
	await select('Sync now');
	expect(uploads).toEqual([]);
	expect(messages.join(' ')).toMatch(/changes detected during review/i);
	await select('Sync now');
	expect(uploads).toEqual(['another edit']);
	const after = cursors.length;
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(180000);
	expect(cursors).toHaveLength(after);
	stop();
});

it('keeps the automatic pause when expiry meets receive-only mode, without requesting a merge', async () => {
	const { load, select, listeners, adapter, messages, requests, cursors } = host();
	const stop = await load();
	await select('sync-now');
	await select('Receive only');
	await select('Confirm downloads');
	const saved = await adapter.read(statePath);
	listeners.get('click')!();
	await select('Pause for 15 minutes');
	messages.length = 0;
	const before = requests.length;
	await vi.advanceTimersByTimeAsync(900000);
	expect(messages.join(' ')).toMatch(/receive.only/i);
	expect(requests).toHaveLength(before);
	expect(await adapter.read(statePath)).toBe(saved);
	expect(cursors).toEqual([]);
	await select('sync-now');
	await select('Retry downloads');
	await select('Confirm downloads');
	const heldRequests = requests.length;
	listeners.get('click')!();
	await select('Review and resume');
	expect(requests).toHaveLength(heldRequests);
	await select('sync-now');
	await select('Review two-way sync');
	await select('Enable two-way sync');
	const stillPaused = requests.length;
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(180000);
	expect(requests).toHaveLength(stillPaused);
	stop();
});

it('finishes only in-flight operations on automatic pause, saving progress for a reviewed resume', async () => {
	const { select, stop, listeners, messages, tree, load, cursors } = await removedFiles(55, false, 0);
	let finish!: () => void;
	tree.wait = new Promise<void>(resolve => { finish = resolve; });
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(0);
	const started = tree.trash.slice();
	expect(started.length).toBeGreaterThan(0);
	expect(started.length).toBeLessThan(55);
	listeners.get('click')!();
	await select('Pause until resumed manually');
	finish();
	await vi.advanceTimersByTimeAsync(0);
	expect(tree.trash).toEqual(started);
	expect(messages.join(' ')).toMatch(/finishing.*progress/i);
	stop();
	const unload = await load();
	listeners.get('click')!();
	await select('Review and resume');
	expect(cursors).toEqual(['initial', 'initial']);
	expect(messages.join(' ')).toContain((55 - started.length) + ' deletions');
	await select('Sync and resume');
	expect(tree.trash).toEqual(Array.from({ length: 55 }, (_, i) => 'id' + i));
	unload();
});

it('runs a read-only quick diagnostic for 337 unchanged notes without reading content or listing the tree', async () => {
	const { select, messages, stop, driveIO, vault, adapter, requests } = await trackedNotes();
	const saved = await adapter.read(statePath);
	await select('check-sync-health');
	expect(vault.readBinary.mock.calls.length).toBe(0);
	expect(adapter.readBinary).not.toHaveBeenCalled();
	expect(requests).toEqual(['/drive/v3/about', '/drive/v3/files/folder', '/drive/v3/changes']);
	expect(driveIO.every(io => io.method === 'GET' && !io.sent)).toBe(true);
	expect(driveIO.reduce((sum, io) => sum + io.received, 0)).toBe(151);
	expect(await adapter.read(statePath)).toBe(saved);
	expect(await adapter.exists(cursorPath)).toBe(false);
	const report = messages.join(' ');
	expect(report).toMatch(/account.*account.*Renamed library/i);
	expect(report).toMatch(/index.*337.*cursor accepted/i);
	expect(report).toMatch(/duplicate.*not checked.*pending.*not checked/i);
	stop();
});

it('deep verification reads included notes and finds an equal-size edit with the original timestamp', async () => {
	const { select, setting, messages, stop, driveIO, vault, adapter, requests } = await trackedNotes();
	const saved = await adapter.read(statePath);
	await select('deep-verify-sync');
	expect(vault.readBinary.mock.calls.length).toBe(337);
	expect(requests).toEqual(['/drive/v3/about', '/drive/v3/files/folder', '/drive/v3/changes/startPageToken',
		'/drive/v3/files', '/drive/v3/changes']);
	expect(driveIO.every(io => io.method === 'GET' && !io.sent)).toBe(true);
	expect(driveIO.reduce((sum, io) => sum + io.received, 0)).toBe(59619);
	expect(messages.join(' ')).toMatch(/no duplicate.*uploads · 0/i);
	const stat = await adapter.stat('1.md');
	await adapter.write('1.md', 'xyz');
	expect(await adapter.stat('1.md')).toEqual(stat);
	await adapter.remove('2.md');
	messages.length = 0;
	await setting('Troubleshooting', 'Maintenance');
	await setting('Diagnostics', 'Deep verification');
	expect(messages.join(' ')).toMatch(/uploads · 1.*conflicts · 0.*deletions.*device · 0.*Drive · 1.*preview sync/i);
	expect(await adapter.read('1.md')).toBe('xyz');
	expect(await adapter.exists('2.md')).toBe(false);
	expect(await adapter.read(statePath)).toBe(saved);
	expect(await adapter.exists(cursorPath)).toBe(false);
	expect(driveIO.every(io => io.method === 'GET')).toBe(true);
	stop();
});

it.each(['quick', 'deep'])('reports missing bindings without picking a Drive folder during a %s check', async mode => {
	const { load, select, setting, adapter, requests, messages, driveIO } = host();
	const stop = await load();
	if (mode === 'quick') {
		await setting('Troubleshooting', 'Maintenance');
		await setting('Diagnostics', 'Quick check');
	}
	else await select('deep-verify-sync');
	expect(messages.join(' ')).toMatch(/unbound.*Demo.*preview sync/i);
	expect(requests.filter(path => path.startsWith('/drive/'))).toEqual(['/drive/v3/about']);
	expect(driveIO.every(io => io.method === 'GET')).toBe(true);
	expect(await adapter.exists(statePath)).toBe(false);
	stop();
});

it.each(['check-sync-health', 'deep-verify-sync'])('keeps a rejected cursor and warns during %s', async command => {
	const { load, settings, select, messages, drive, cursor, adapter } = upgrade(true);
	settings.syncOnStartup = false;
	drive.failedPath = '/drive/v3/changes';
	const stop = await load();
	await select(command);
	expect(messages.join(' ')).toMatch(/check incomplete.*cursor.*Full rescan and sync.*apply/i);
	expect(messages.join(' ')).not.toMatch(/fixture|cursor accepted/);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it.each([
	['check-sync-health', '/drive/v3/files/folder'],
	['deep-verify-sync', '/drive/v3/files/folder'],
	['deep-verify-sync', '/drive/v3/files'],
])('reports blocked checks without exposing the failed response for %s on %s', async (command, path) => {
	const { load, settings, select, messages, drive, cursor, snapshot, adapter } = upgrade(true);
	settings.syncOnStartup = false;
	drive.failedPath = path;
	const stop = await load();
	await select(command);
	const report = messages.join(' ');
	expect(report).toMatch(/check incomplete.*access.*retry/i);
	expect(report).not.toMatch(/fixture|no duplicate|conflicts · 0|deletions · 0|Sync health/);
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('reports duplicate Drive paths before attempting to count conflicts or deletions', async () => {
	const { load, settings, select, messages, tree, cursor, snapshot, adapter } = upgrade(true);
	settings.syncOnStartup = false;
	tree.items.push(note, { ...note, id: 'other' });
	const stop = await load();
	await select('deep-verify-sync');
	const report = messages.join(' ');
	expect(report).toMatch(/check incomplete.*duplicate.*note.md.*conflicts.*deletions.*unknown/i);
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('keeps an unreadable local index intact without exposing the malformed data', async () => {
	const { load, settings, select, messages, adapter, requests } = upgrade(true);
	settings.syncOnStartup = false;
	await adapter.write(statePath, 'malformed fixture data');
	const stop = await load();
	await select('check-sync-health');
	expect(messages.join(' ')).toMatch(/check incomplete.*read.*index/i);
	expect(messages.join(' ')).not.toMatch(/fixture|index readable/i);
	expect(requests).not.toContain('/drive/v3/files/folder');
	expect(await adapter.read(statePath)).toBe('malformed fixture data');
	stop();
});

it('checks cursor acceptance without replaying a backlog of Drive changes', async () => {
	const { load, settings, select, messages, drive, cursors, adapter, cursor } = upgrade(true);
	settings.syncOnStartup = false;
	drive.moreChanges = true;
	const stop = await load();
	await select('check-sync-health');
	expect(cursors).toEqual(['current']);
	expect(messages.join(' ')).toMatch(/cursor accepted/i);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('does not show raw parsing errors after a malformed Drive listing', async () => {
	const { load, settings, select, messages, drive } = upgrade(true);
	settings.syncOnStartup = false;
	drive.badListing = true;
	const stop = await load();
	await select('deep-verify-sync');
	expect(messages.join(' ')).toMatch(/check incomplete.*access.*retry/i);
	expect(messages.join(' ')).not.toMatch(/fixture|no duplicate/i);
	stop();
});

it('requires approval for a recovery write during an automatic pause while leaving read-only checks available', async () => {
	const { load, select, panel, listeners, requests, messages, folders } = upgrade(true);
	const stop = await load();
	listeners.get('click')!();
	await select('Pause until resumed manually');
	await select('check-sync-health');
	expect(messages).toContain('Sync health');
	await panel();
	await select('Save Drive copy');
	expect(folders.has('GDrive recovery')).toBe(false);
	await select('Cancel');
	expect(requests.filter(url => url.endsWith('alt=media'))).toHaveLength(0);
	await panel();
	await select('Save Drive copy');
	await select('Save local copy');
	expect(folders.has('GDrive recovery')).toBe(true);
	expect(requests.filter(url => url.endsWith('alt=media'))).toHaveLength(1);
	stop();
});

it('keeps an automatic pause visible after the account binding becomes invalid', async () => {
	const { load, select, listeners, messages, requests, account } = upgrade(true);
	const stop = await load();
	listeners.get('click')!();
	await select('Pause for 15 minutes');
	stop();
	account.permissionId = 'other-account';
	await vi.advanceTimersByTimeAsync(900000);
	messages.length = 0;
	const unload = await load();
	expect(messages.join(' ')).toMatch(/check your account and folder/i);
	expect(messages.some(message => /paused.*error|error.*paused/i.test(message))).toBe(true);
	const before = requests.length;
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(360000);
	expect(requests).toHaveLength(before);
	unload();
});

it.each(['disconnected', 'unbound', 'receive only'])('limits Drive actions when %s', async state => {
	const { settings, panel, adapter, load, requests } = host({ 'note.md': 'draft' });
	settings.syncOnStartup = false;
	if (state === 'disconnected') settings.refreshToken = '';
	if (state === 'receive only') {
		const target = { accountId: 'account', clientId: 'demo', scope: 'drive.file', vaultName: 'TestVault', folderName: 'Demo' };
		await adapter.write(statePath, JSON.stringify({ version: 2, base: {}, remoteNodes: {}, rootFolderId: 'folder',
			changesPageToken: 'old', pendingMerge: true, target }));
	}
	const stop = await load();
	const actions = await panel();
	if (state === 'receive only') {
		expect(actions).toContain('Save Drive copy');
		expect(actions).toContain('Review vault setup');
		expect(actions).not.toContain('Sync this file with Drive');
	} else expect(actions).toEqual([state === 'disconnected' ? 'Connect Google Drive' : 'Review vault setup']);
	expect(requests).toEqual([]);
	stop();
});

it('previews and recovers a paused file despite unrelated duplicates without changing the original or cursor', async () => {
	const { settings, adapter, tree, remote, panel, select, requests, messages, load, snapshot, cursor } = upgrade(true);
	Object.assign(settings, { pausedPaths: ['note.md'], syncOnStartup: false });
	await adapter.write('note.md', 'unsynced');
	tree.items.push(remote, ...['one', 'two'].map(id => ({ ...note, id, name: 'other.md' })));
	const stop = await load();
	await panel();
	await select('View Drive version');
	expect(messages).toContain('abc');
	expect(messages.join(' ')).toMatch(/current accessible Drive version/i);
	expect(requests.filter(url => url.includes('media'))).toEqual(['/drive/v3/files/note?alt=media']);
	expect(await adapter.read('note.md')).toBe('unsynced');
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	await panel();
	await select('Save Drive copy');
	const { files } = await adapter.list('GDrive recovery');
	expect(files).toHaveLength(1);
	expect(await adapter.read(files[0]!)).toBe('abc');
	expect(await adapter.read('note.md')).toBe('unsynced');
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it.each(['duplicate', 'replaced', 'inaccessible', 'account changed', 'wrong checksum', 'new revision', 'new duplicate', 'version only'])(
	'stops recovery with no writes or exposed credentials when target is %s', async reason => {
		const { settings, adapter, drive, tree, panel, select, messages, load, remote, account, snapshot, cursor, requests } = upgrade(true);
		settings.syncOnStartup = false;
		const stop = await load();
		if (reason === 'account changed') {
			await panel();
			await select('View Drive version');
			account.permissionId = 'other';
		}
		if (reason === 'replaced') {
			remote.parents = ['outside'];
			tree.changes.push({ fileId: remote.id, file: remote });
		}
		if (reason === 'duplicate' || reason === 'replaced') {
			const replacement = { ...note, id: 'replacement' };
			tree.items.push(remote, replacement);
			tree.changes.push({ fileId: replacement.id, file: replacement });
		}
		if (reason === 'inaccessible') drive.inaccessible = true;
		if (reason === 'wrong checksum') remote.md5Checksum = 'd41d8cd98f00b204e9800998ecf8427e';
		if (reason === 'version only') drive.onDownload = () => { remote.version = '2'; };
		if (reason === 'new revision') drive.onDownload = () => { remote.modifiedTime = '2026-05-01T00:00:00Z'; };
		if (reason === 'new duplicate') drive.onDownload = () => {
			const extra = { ...note, id: 'extra' };
			tree.items.push(remote, extra);
			tree.changes.push({ fileId: extra.id, file: extra });
		};
		requests.length = 0;
		await panel();
		await select('Save Drive copy');
		expect(messages.join(' ')).not.toContain('fixture');
		expect(messages.at(-1)).toMatch(/review|preview/i);
		expect(await adapter.exists('GDrive recovery')).toBe(false);
		expect(await adapter.read('note.md')).toBe('abc');
		expect(await adapter.read(statePath)).toBe(snapshot);
		expect(await adapter.read(cursorPath)).toBe(cursor);
		if (!['wrong checksum', 'new revision', 'new duplicate', 'version only'].includes(reason))
			expect(requests.filter(r => r.includes('media'))).toEqual([]);
		stop();
	},
);

it('opens and compares distinct recovery copies for same-named notes while preserving both originals', async () => {
	const { settings, adapter, tree, panel, opened, select, load, snapshot, cursor } = upgrade(true);
	settings.syncOnStartup = false;
	for (const name of ['A', 'B']) {
		await adapter.write(name + '/note.md', 'draft in ' + name);
		const dir = { id: name, name, parents: ['folder'], mimeType: 'application/vnd.google-apps.folder' };
		tree.items.push(dir);
		tree.changes.push({ fileId: dir.id, file: dir });
	}
	const firstRemote = { ...note, id: 'first', parents: ['A'] };
	const secondRemote = { ...note, id: 'second', parents: ['B'], md5Checksum: '4ed9407630eb1000c0f6b63842defa7d' };
	tree.items.push(firstRemote, secondRemote);
	tree.changes.push({ fileId: firstRemote.id, file: firstRemote }, { fileId: secondRemote.id, file: secondRemote });
	const stop = await load();
	await panel('A/note.md');
	await select('Save Drive copy');
	await select('Open copy');
	const [first] = (await adapter.list('GDrive recovery')).files;
	expect(await adapter.read(first!)).toBe('abc');
	expect(opened).toEqual([['tab', first]]);
	await panel('B/note.md');
	await select('Save Drive copy');
	await select('Compare with original');
	const copies = (await adapter.list('GDrive recovery')).files;
	expect(copies).toHaveLength(2);
	const second = copies.find(path => path !== first)!;
	expect(await adapter.read(first!)).toBe('abc');
	expect(await adapter.read(second)).toBe('def');
	expect(opened.slice(1)).toEqual([['tab', 'B/note.md'], ['split', second]]);
	for (const name of ['A', 'B']) expect(await adapter.read(name + '/note.md')).toBe('draft in ' + name);
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('compares bookmarks privately, cancels a draft choice and applies a reviewed replacement', async () => {
	const path = '.obsidian/bookmarks.json';
	const { load, select, adapter, settings, folders, remote, messages, writes } = host({
		[path]: '{"items":["local"],"refreshToken":"private-token"}',
		'.obsidian/plugins/demo/data.json': 'plugin-secret',
	});
	settings.syncConfigDir = true;
	folders.add('.obsidian');
	remote.name = 'bookmarks.json';
	remote.parents = ['config'];
	const unload = await load();
	await select('preview-sync');
	await select('Merge both sides');
	await select('Compare versions');
	expect(messages.join(' ')).toMatch(/Bookmarks.*This device.*local.*Drive.*abc/s);
	expect(messages.join(' ')).not.toMatch(/private-token|plugin-secret/);
	await select('Use cloud version');
	expect(messages.join(' ')).toMatch(/↑ 0 +↓ 1.*Replace on this device/s);
	await select('Cancel');
	expect(await adapter.read(path)).toContain('local');
	expect(await adapter.exists(statePath)).toBe(false);
	await select('preview-sync');
	await select('Merge both sides');
	await select('Compare versions');
	await select('Use cloud version');
	await select('Confirm merge');
	expect(await adapter.read(path)).toBe('abc');
	expect(writes.size).toBe(0);
	expect(await adapter.read(statePath)).not.toMatch(/private-token|plugin-secret/);
	unload();
});

it('never applies a draft bookmark upload after switching to receive only', async () => {
	const path = '.obsidian/bookmarks.json';
	const { load, select, adapter, settings, folders, remote, messages, writes } = host({ [path]: 'mine' });
	settings.syncConfigDir = true;
	folders.add('.obsidian');
	remote.name = 'bookmarks.json';
	remote.parents = ['config'];
	const unload = await load();
	await select('preview-sync');
	await select('Merge both sides');
	await select('Compare versions');
	await select('Use this device');
	expect(messages.join(' ')).toMatch(/↑ 1 +↓ 0.*Replace on Drive/s);
	await select('Back');
	await select('Receive only');
	await select('Confirm downloads');
	expect(await adapter.read(path)).toBe('mine');
	expect(writes.size).toBe(0);
	expect(messages.at(-1)).toMatch(/Automatic sync paused/);
	unload();
});

it.each(['completion', 'failed settings save'])('keeps an unrelated deadline through diagnostics and file sync until %s', async outcome => {
	const { load, select, panel, settings, tree, drive, listeners, adapter, uploads, cursors, saveData, setting, messages } = upgrade(true);
	Object.assign(settings, { syncOnStartup: false, pollIntervalMin: 0 });
	drive.allowUpload = true;
	const stop = await load();
	await adapter.write('pending.md', 'other edit');
	listeners.get('create')!({ path: 'pending.md' });
	await vi.advanceTimersByTimeAsync(6000);
	await select('check-sync-health');
	await select('deep-verify-sync');
	await adapter.write('note.md', 'one');
	let finish!: () => void;
	tree.wait = new Promise<void>(resolve => { finish = resolve; });
	await panel();
	await select('Sync this file with Drive');
	const checked = cursors.length;
	expect(uploads).toEqual(['one']);
	await adapter.write('note.md', 'two');
	listeners.get('modify')!({ path: 'note.md' });
	if (outcome === 'failed settings save') {
		saveData.mockRejectedValueOnce(new Error('disk full'));
		await setting('Automatic sync', 'Automatic triggers');
		await setting('Auto sync after local edits', 'Toggle');
		expect(messages.join(' ')).toMatch(/could not save settings/i);
	}
	await vi.advanceTimersByTimeAsync(7000);
	expect(cursors).toHaveLength(checked);
	finish();
	await vi.advanceTimersByTimeAsync(1);
	expect(uploads).toContain('other edit');
	expect(cursors).toHaveLength(checked + 1);
	stop();
});

it.each(['file', 'vault'])('keeps one copy across reloads and repeated original failures starting with %s sync', async start => {
	const { load, settings, select, panel, tree, adapter, cursors, drive, writes, uploads, remote, requests } = upgrade(true);
	settings.syncOnStartup = false;
	drive.allowUpload = drive.failUpdate = true;
	await adapter.write('note.md', 'mine');
	remote.md5Checksum = createHash('md5').update('def').digest('hex');
	tree.items.push(remote);
	tree.media.set('note.md', 'def');
	tree.changes.push({ fileId: remote.id, file: remote });
	async function sync(mode: string) {
		const stop = await load();
		if (mode === 'file') {
			const beforeToken = await adapter.exists(cursorPath)
				? (JSON.parse(await adapter.read(cursorPath)) as { changesPageToken: string }).changesPageToken
				: (JSON.parse(await adapter.read(statePath)) as { changesPageToken: string }).changesPageToken;
			await panel();
			await select('Sync this file with Drive');
			expect(cursors.at(-1)).toBe(beforeToken);
			expect(JSON.parse(await adapter.read(statePath))).toMatchObject({ changesPageToken: beforeToken });
		} else await select('sync-now');
		stop();
	}
	await sync(start);
	const [copy] = writes.keys();
	expect(copy).toMatch(/^note \(conflict .+\)\.md$/);
	expect(await adapter.read(copy!)).toBe('def');
	const uploaded = tree.items.find(item => item.name === copy)!;
	tree.changes.push({ fileId: uploaded.id, file: uploaded });
	await sync(start === 'file' ? 'vault' : 'file');
	expect([...writes]).toEqual([[copy, 'def']]);
	drive.failUpdate = false;
	await sync(start);
	expect([...writes]).toEqual([[copy, 'def'], ['note.md', 'mine']]);
	expect(uploads).toEqual(['mine', 'mine', 'mine']);
	remote.md5Checksum = createHash('md5').update('mine').digest('hex');
	remote.size = '4';
	await sync('vault');
	expect(uploads).toHaveLength(3);
	expect(requests.filter(path => path.endsWith('?alt=media'))).toHaveLength(1);
});

it('syncs a selected note past unrelated Drive duplicates without consuming the next edit or a stale account', async () => {
	const { load, settings, select, panel, tree, messages, adapter, cursors, drive, writes, account, listeners, importCredentials } = upgrade(true);
	settings.syncOnStartup = false;
	drive.allowUpload = true;
	const dupA = { ...note, id: 'a', name: 'duplicate.md' };
	const dupB = { ...note, id: 'b', name: 'duplicate.md' };
	tree.items.push(note, dupA, dupB);
	tree.changes.push({ fileId: dupA.id, file: dupA }, { fileId: dupB.id, file: dupB });
	const stop = await load();
	await adapter.write('pending.md', 'other edit');
	listeners.get('modify')!({ path: 'pending.md' });
	await adapter.write('note.md', 'edited');
	await panel();
	await select('Sync this file with Drive');
	expect(messages).toContain('File synced · note.md');
	expect([...writes.entries()]).toEqual([['note.md', 'edited']]);
	expect(cursors).toEqual(['current']);
	expect(JSON.parse(await adapter.read(statePath))).toMatchObject({ changesPageToken: 'current', lastSyncAt: 2000 });
	tree.changes.length = 0;
	await vi.advanceTimersByTimeAsync(12000);
	expect(cursors).toEqual(['current', 'current']);
	expect(writes.get('pending.md')).toBe('other edit');
	await adapter.write('note.md', 'must stay local');
	account.permissionId = 'other';
	await importCredentials({
		clientId: 'demo',
		clientSecret: 'sample',
		refreshToken: 'fixture-other',
		remoteFolderName: 'Demo',
	});
	await panel();
	await select('Sync this file with Drive');
	expect(writes.get('note.md')).toBe('edited');
	expect(messages.join(' ')).toMatch(/preview vault sync/i);
	stop();
});

it.each([true, false])('keeps progress visible from approval through transfer and saving on desktop=%s', async desktop => {
	const { platform, progress, active, drive, load, select } = host();
	platform.isDesktopApp = desktop;
	const stop = await load();
	await select('preview-sync');
	expect(active.size).toBe(0);
	await select('Cancel');
	expect(active.size).toBe(0);
	await select('preview-sync');
	await select('Merge both sides');
	progress.length = 0;
	let transferring = '';
	drive.onDownload = () => { transferring = [...active.values()].join(); };
	await select('Confirm merge');
	expect(transferring).toMatch(/transfer/i);
	expect(progress.join(' ')).toMatch(/verify.*transfer.*sav/i);
	expect(active.size).toBe(0);
	stop();
});

it('shows a private partial receipt after restart and retries only the pending edit', async () => {
	const { load, select, settings, adapter, drive, cursors, messages, uploads } = upgrade(true);
	settings.syncOnStartup = false;
	drive.allowUpload = drive.failUpdate = true;
	await adapter.write('complete.md', 'private completed content');
	await adapter.write('note.md', 'private pending content');
	const stop = await load();
	await select('sync-now');
	expect(messages.at(-1)).toMatch(/partial.*1 file uploaded.*note\.md.*preview sync/i);
	expect(JSON.parse(await adapter.read(statePath))).toMatchObject({ changesPageToken: 'current', lastSyncAt: 2000 });
	await select('open-sync-log');
	expect(messages.join(' ')).not.toMatch(/fixture|raw response|private (pending|completed) content/);
	stop();
	messages.length = 0;
	const unload = await load();
	await select('open-sync-log');
	expect(messages.join(' ')).toMatch(/partial.*1 file uploaded.*note\.md.*preview sync/i);
	expect(messages.join(' ')).not.toMatch(/fixture|raw response|private (pending|completed) content/);
	await select('Close');
	await adapter.write('note.md', 'later edit');
	drive.failUpdate = false;
	await select('preview-sync');
	await select('Sync now');
	expect(cursors).toEqual(['current', 'current', 'current']);
	expect(uploads.filter(content => content === 'private completed content')).toHaveLength(1);
	expect(uploads.at(-1)).toBe('later edit');
	unload();
	messages.length = 0;
	const done = await load();
	await select('open-sync-log');
	expect(messages.join(' ')).not.toMatch(/partial/i);
	done();
});

it('keeps authorization responses out of failed checks, notices and the saved log', async () => {
	const { settings, drive, load, overview, select, messages, adapter, cursor, snapshot } = upgrade(true);
	settings.syncOnStartup = false;
	drive.failedPath = '/drive/v3/changes';
	const stop = await load();
	await select('check-sync-health');
	expect(messages.at(-1)).toMatch(/drive: check incomplete/i);
	await select('sync-now');
	await select('open-sync-log');
	expect(messages.join(' ')).not.toMatch(/fixture|raw response|synced|up to date/i);
	stop();
	messages.length = 0;
	const unload = await load();
	const page = await overview();
	expect(page).toMatch(/review needed.*last failure.*sync failed.*preview sync/i);
	expect(page).not.toMatch(/fixture|raw response/i);
	messages.length = 0;
	await select('open-sync-log');
	expect(messages.join(' ')).toMatch(/sync failed.*preview sync/i);
	expect(messages.join(' ')).not.toMatch(/fixture|raw response/i);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	expect(await adapter.read(statePath)).toBe(snapshot);
	unload();
});

it('dismisses the transfer notice on unload before an outstanding request returns', async () => {
	const { select, stop, tree, active, messages } = await removedFiles(1);
	let finish!: () => void;
	tree.wait = new Promise<void>(resolve => { finish = resolve; });
	await select('sync-now');
	expect([...active.values()].join()).toMatch(/transfer/i);
	stop();
	const count = messages.length;
	finish();
	await vi.advanceTimersByTimeAsync(0);
	expect(messages).toHaveLength(count);
	expect(active.size).toBe(0);
});

it('bounds and redacts failed paths after a restart and clears the saved summary on request', async () => {
	const { settings, drive, load, select, messages, adapter } = upgrade(true);
	settings.syncOnStartup = false;
	drive.allowUpload = drive.failUpload = true;
	for (let i = 0; i < 10; i++) await adapter.write('item-' + i + '-fixture.md', 'private');
	const stop = await load();
	await select('sync-now');
	stop();
	messages.length = 0;
	const unload = await load();
	await select('open-sync-log');
	const text = messages.join(' ');
	expect(text).toMatch(/10 failed.*item-.*preview sync/i);
	expect(text).not.toMatch(/fixture|private/);
	expect(text.match(/item-/g)).toHaveLength(3);
	await select('Clear log');
	unload();
	messages.length = 0;
	const last = await load();
	await select('open-sync-log');
	expect(messages).toContain('No sync activity recorded yet.');
	last();
});

it('reuses 337 tracked notes and verifies all bodies when confirmation spans a tracking gap', async () => {
	const { load, select, stop, vault, driveIO, adapter, messages } = await trackedNotes();
	const measure = async (command: string) => {
		vault.readBinary.mockClear();
		adapter.readBinary.mockClear();
		driveIO.length = 0;
		await select(command);
		const reads = vault.readBinary.mock.calls.length + adapter.readBinary.mock.calls.filter(([p]) => p.endsWith('.md')).length;
		return {
			reads, requests: driveIO.length, sent: driveIO.reduce((n, io) => n + io.sent, 0),
			received: driveIO.reduce((n, io) => n + io.received, 0),
		};
	};
	const idle = await measure('sync-now');
	const preview = await measure('preview-sync');
	const confirm = await measure('Sync now');
	expect({ idle, preview, confirm }).toEqual({
		idle: { reads: 0, requests: 1, sent: 0, received: 41 },
		preview: { reads: 0, requests: 2, sent: 0, received: 129 },
		confirm: { reads: 0, requests: 2, sent: 0, received: 129 },
	});
	expect(messages.at(-1)).toMatch(/up to date/i);
	stop();
	const unload = await load();
	await select('preview-sync');
	const afterReload = await measure('Sync now');
	expect(afterReload).toEqual({ reads: 337, requests: 2, sent: 0, received: 129 });
	unload();
});

it('rechecks same-stat edits with edit sync off and shows the same operations as a full rescan', async () => {
	const { select, stop, load, settings, listeners, vault, messages, expand, adapter, uploads } = await trackedNotes(3);
	stop();
	settings.autoSync = false;
	const unload = await load();
	await select('full-rescan-sync');
	await select('Sync now');
	await select('preview-sync');
	const path = '1.md';
	const mtime = (await adapter.stat(path))!.mtime;
	await adapter.writeBinary(path, new TextEncoder().encode('def').buffer, { mtime });
	listeners.get('modify')!({ path });
	vault.readBinary.mockClear();
	messages.length = 0;
	await select('Sync now');
	expand();
	expect(messages.join(' ')).toMatch(/Changes detected during review.*Update on Drive · 1.*1.md/);
	expect(vault.readBinary.mock.calls.map(([f]) => f.path)).toEqual([path]);
	expect(uploads).toEqual([]);
	const effects = messages.slice(messages.indexOf('Update on Drive · 1'));
	await select('Close preview');
	messages.length = 0;
	await select('full-rescan-sync');
	expand();
	expect(messages.slice(messages.indexOf('Update on Drive · 1'))).toEqual(effects);
	await select('Close preview');
	unload();
});

it('includes same-stat changes made while tracking was offline on the first review after reload', async () => {
	const { stop, load, select, messages, adapter, vault } = await trackedNotes(2);
	stop();
	const mtime = (await adapter.stat('1.md'))!.mtime;
	await adapter.writeBinary('1.md', new TextEncoder().encode('def').buffer, { mtime });
	const unload = await load();
	await select('sync-now');
	expect(vault.readBinary).not.toHaveBeenCalled();
	await select('preview-sync');
	await select('Sync now');
	expect(messages.join(' ')).toMatch(/Changes detected during review.*Update on Drive · 1/);
	await select('Close preview');
	unload();
});

it('rechecks the bound folder even when the preview had no transfers', async () => {
	const { stop, select, drive, messages } = await trackedNotes(1);
	await select('preview-sync');
	drive.folderName = 'Other name';
	await select('Sync now');
	expect(messages.join(' ')).toMatch(/Changes detected during review.*Drive folder: Other name/);
	await select('Close preview');
	stop();
});

it('rejects an upload approval when only the Drive revision changed', async () => {
	const { select, stop, adapter, tree, messages } = await trackedNotes(1);
	await adapter.write('0.md', 'edited');
	await select('preview-sync');
	const file = { ...tree.items[0]!, version: '2' };
	tree.items[0] = file;
	tree.changes.push({ file, fileId: file.id });
	await select('Sync now');
	expect(messages.join(' ')).toMatch(/Changes detected during review.*Update on Drive · 1/);
	await select('Close preview');
	stop();
});

it('rechecks affected local content before approving a deletion even without a modify event', async () => {
	const { select, stop, adapter, tree, messages, fileManager, vault } = await trackedNotes(3);
	tree.changes.push({ fileId: 'id1', file: { ...tree.items[1]!, trashed: true } });
	await select('preview-sync');
	expect(messages).toContain('Trash on this device · 1 file, 0 folders');
	const mtime = (await adapter.stat('1.md'))!.mtime;
	await adapter.writeBinary('1.md', new TextEncoder().encode('def').buffer, { mtime });
	await select('Sync now');
	expect(messages.join(' ')).toMatch(/Changes detected during review/);
	expect(fileManager.trashFile).not.toHaveBeenCalled();
	expect(vault.readBinary.mock.calls.map(([f]) => f.path)).toEqual(['1.md']);
	await select('Close preview');
	stop();
});

it('includes edits beyond the tracking limit when the queue fills during review', async () => {
	const { select, stop, paths, adapter, listeners, messages, expand } = await trackedNotes(514);
	await select('preview-sync');
	const mtime = (await adapter.stat('513.md'))!.mtime;
	await adapter.writeBinary('513.md', new TextEncoder().encode('def').buffer, { mtime });
	for (const path of paths) listeners.get('modify')!({ path });
	await select('Sync now');
	expand();
	expect(messages.join(' ')).toMatch(/Changes detected during review.*Update on Drive · 1.*513.md/);
	await select('Close preview');
	stop();
});

it.each([true, false])('shows the saved binding and active triggers without fetching Drive on desktop = %s', async desktop => {
	const { platform, settings, overview, adapter, snapshot, cursor, requests, load } = upgrade(true);
	platform.isDesktopApp = desktop;
	Object.assign(settings, { syncOnStartup: false, autoSync: false, autoSyncDelaySec: 27 });
	const stop = await load();
	const page = await overview();
	expect(page).toMatch(/Connected.*TestVault.*Demo.*Two-way/i);
	expect(page).toContain('Last success · ' + new Date(2000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
	expect(page).toContain('Open folder in Google Drive');
	expect(page).toMatch(/window focus.*every 3 minutes/);
	expect(page).toMatch(/Sync now.*Preview sync/);
	expect(page).not.toMatch(/after edits|on startup|fixture|sample|Import JSON|Export JSON/);
	expect(requests).toEqual([]);
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('sends a ribbon edit from one store and reviews replacements separately from new downloads on another', async () => {
	const a = upgrade(true);
	a.settings.syncOnStartup = false;
	a.drive.allowUpload = true;
	const stop = await a.load();
	await a.adapter.write('note.md', 'def');
	await a.select('Sync vault with Google Drive');
	expect(a.uploads).toEqual(['def']);
	const saved = await a.adapter.read(statePath);
	stop();

	const b = upgrade(true);
	b.settings.syncOnStartup = false;
	b.platform.isDesktopApp = false;
	const incoming = { ...note, name: 'new.md', id: 'incoming' };
	const update = { ...note, version: '2', md5Checksum: '4ed9407630eb1000c0f6b63842defa7d' };
	b.tree.items.push(update, incoming);
	b.tree.changes.push(...b.tree.items.map(file => ({ fileId: file.id, file })));
	b.tree.media = a.writes;
	const unload = await b.load();
	await b.select('preview-sync');
	b.expand();
	expect(b.messages.join(' ')).toMatch(/Replace on this device · 1.*note.md/);
	expect(b.messages.join(' ')).toMatch(/Download new to this device · 1.*new.md/);
	expect(await b.adapter.read('note.md')).toBe('abc');
	expect(await b.adapter.exists('new.md')).toBe(false);
	await b.select('Sync now');
	expect(await b.adapter.read('note.md')).toBe('def');
	expect(await b.adapter.read('new.md')).toBe('abc');
	expect(b.requests.filter(r => r.includes('alt=media'))).toHaveLength(2);
	expect(b.driveIO.every(io => io.method === 'GET')).toBe(true);
	expect(await a.adapter.read(statePath)).toBe(saved);
	expect(await a.adapter.exists('new.md')).toBe(false);
	unload();
});

it('closes a single deletion preview without a write and keeps the next focus sync eligible', async () => {
	const { stop, select, tree, listeners, messages } = await removedFiles(1);
	await select('preview-sync');
	expect(messages).toContain('Trash on Drive · 1 file, 0 folders');
	expect(messages.join(' ')).toMatch(/automatic sync can run.*focus/i);
	await select('Close preview');
	expect(tree.trash).toEqual([]);
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(tree.trash).toEqual(['id0']);
	stop();
});

it('retries just one interrupted download after reload, keeping edits, drafts and deletions despite Drive renames', async () => {
	const source = upgrade(true);
	source.settings.syncOnStartup = false;
	source.drive.allowUpload = true;
	const close = await source.load();
	await source.adapter.write('note.md', 'def');
	await source.select('Sync vault with Google Drive');
	close();

	const { load, select, requests, adapter, tree, driveIO, messages } = host({
		'draft.md': 'private', 'same.md': 'abc', 'both.md': 'mine',
	});
	const missing = { ...note, id: 'other', name: 'other.md' };
	const removed = { ...note, id: 'removed', name: 'removed.md' };
	const folder = { id: 'box', name: 'Box', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder' };
	tree.media = source.writes;
	tree.items.push({ ...note, md5Checksum: '4ed9407630eb1000c0f6b63842defa7d' }, missing, removed, folder,
		{ ...note, id: 'same', name: 'same.md' }, { ...note, id: 'both', name: 'both.md' });
	tree.interrupt = missing.id;
	const stop = await load();
	await select('sync-now');
	await select('Receive only');
	await select('Confirm downloads');
	expect(messages.at(-1)).toMatch(/1 failed/);
	expect(await adapter.read('note.md')).toBe('def');
	expect(requests).not.toContain('/drive/v3/files/same?alt=media');
	expect(await adapter.read('removed.md')).toBe('abc');
	expect(await adapter.exists('Box')).toBe(true);
	const copies = (await adapter.list('GDrive recovery')).files;
	expect(copies).toHaveLength(1);
	expect(await adapter.read(copies[0]!)).toBe('abc');
	expect(await adapter.exists('other.md')).toBe(false);
	stop();

	await adapter.remove('removed.md');
	await adapter.rmdir('Box');
	removed.name = 'renamed.md';
	folder.name = 'Moved';
	tree.items.push({ ...note, id: 'child', name: 'child.md', parents: ['box'] });
	tree.interrupt = '';
	requests.length = 0;
	const unload = await load();
	await vi.advanceTimersByTimeAsync(180000);
	expect(requests.filter(r => r.includes('/files') || r.includes('/changes'))).toEqual([]);
	await adapter.write('note.md', 'offline edit');
	await select('sync-now');
	expect(messages.join(' ')).toMatch(/1 downloads? remaining/);
	await select('Retry downloads');
	await select('Confirm downloads');
	expect(requests.filter(r => r.includes('alt=media'))).toEqual(['/drive/v3/files/other?alt=media']);
	expect(await adapter.read('other.md')).toBe('abc');
	expect(await adapter.read('note.md')).toBe('offline edit');
	expect(await adapter.read('draft.md')).toBe('private');
	expect(await adapter.read('both.md')).toBe('mine');
	expect((await adapter.list('GDrive recovery')).files).toEqual(copies);
	expect(await adapter.exists('renamed.md')).toBe(false);
	expect(await adapter.exists('Moved')).toBe(false);
	expect(await source.adapter.read('note.md')).toBe('def');
	expect(driveIO.every(io => io.method === 'GET')).toBe(true);
	unload();
});

it('keeps private log entries retryable when clearing fails, then removes them on success', async () => {
	const { settings, load, select, adapter, messages } = upgrade(true);
	settings.syncOnStartup = false;
	const path = statePath.replace('local-state.json', 'local-failure.json');
	await adapter.write(path, JSON.stringify({ timestamp: 123, level: 'error', message: 'private-note.md' }));
	const stop = await load();
	await select('open-sync-log');
	adapter.remove.mockRejectedValueOnce(new Error('denied'));
	await select('Clear log');
	expect(messages.join(' ')).toMatch(/could not clear.*storage/i);
	expect(await adapter.exists(path)).toBe(true);
	await select('Close');
	await select('sync-now');
	expect(await adapter.exists(path)).toBe(false);
	stop();
	messages.length = 0;
	const unload = await load();
	await select('open-sync-log');
	expect(messages.join(' ')).not.toContain('private-note.md');
	unload();
});

it.each(['export', 'report', 'log'])('closes the %s panel on unload', async panel => {
	const { load, settings, setting, select, buttons, panel: openPanel } = upgrade(true);
	settings.syncOnStartup = false;
	const stop = await load();
	if (panel === 'export') {
		await setting('Account and folder', 'Connection');
		await setting('Import or export credentials', 'Export JSON');
		expect(buttons.has('Copy to clipboard')).toBe(true);
	} else if (panel === 'report') {
		expect(await openPanel()).toContain('Open in Google Drive');
	} else {
		await select('open-sync-log');
		expect(buttons.has('Clear log')).toBe(true);
	}
	stop();
	expect(buttons.size).toBe(0);
});

it.each(['Drive version', 'edit', 'partial file', 'folder'])('reviews a changed recovery copy again before merging · %s', async change => {
	const { load, select, adapter, messages, expand, requests, writes, drive, remote, tree } = host({ 'note.md': 'mine' });
	const unload = await load();
	await select('sync-now');
	await select('Receive only');
	await select('Confirm downloads');
	const [copy] = (await adapter.list('GDrive recovery')).files;
	unload();

	const stop = await load();
	drive.allowUpload = true;
	await select('sync-now');
	await select('Review two-way sync');
	expand();
	expect(messages.join(' ')).toContain('Move recovery copy and upload it · ' + copy);
	if (change === 'Drive version') {
		remote.version = '2';
		tree.changes.push({ fileId: remote.id, file: remote });
	} else if (change === 'folder') {
		await adapter.remove(copy!);
		await adapter.mkdir(copy!);
	} else await adapter.write(copy!, change === 'edit' ? 'xyz' : 'ab');
	messages.length = 0;
	await select('Enable two-way sync');
	expect(messages.join(' ')).toContain('Changes detected during review');
	expect(writes.size).toBe(0);
	await select('Review two-way sync');
	expand();
	expect(messages.join(' ')).toMatch(/Two-way sync · ↑ 2 +↓ 1.*Save Drive version on both sides/);
	await select('Enable two-way sync');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(2);
	if (change === 'folder') expect((await adapter.stat(copy!))?.type).toBe('folder');
	else expect(await adapter.read(copy!)).toBe(change === 'edit' ? 'xyz' : change === 'partial file' ? 'ab' : 'abc');
	expect(writes.get('note.md')).toBe('mine');
	stop();
});

it.each(['before', 'after'])('recovers a failure %s moving a received copy without fetching the first device edit twice', async stage => {
	const a = upgrade(true);
	a.settings.syncOnStartup = false;
	a.drive.allowUpload = true;
	const close = await a.load();
	await a.adapter.write('note.md', 'def');
	await a.select('Sync vault with Google Drive');
	close();

	const { adapter, drive, driveIO, expand, load, messages, requests, select, settings, tree, uploads, vault, writes } = host({ 'note.md': 'mine' });
	drive.allowUpload = true;
	settings.syncOnStartup = false;
	tree.media = a.writes;
	tree.items.push({ ...note, md5Checksum: '4ed9407630eb1000c0f6b63842defa7d' });
	const unload = await load();
	await select('sync-now');
	await select('Receive only');
	await select('Confirm downloads');
	const copies = (await adapter.list('GDrive recovery')).files;
	expect(copies).toHaveLength(1);
	expect(await adapter.read(copies[0]!)).toBe('def');
	expect(await adapter.read('note.md')).toBe('mine');
	expect(driveIO.every(io => io.method === 'GET')).toBe(true);
	await select('sync-now');
	await select('Review two-way sync');
	const rename = vault.rename.getMockImplementation()!;
	vault.rename.mockImplementationOnce(async (file, path) => {
		if (stage === 'after') await rename(file, path);
		throw new Error('Move interrupted');
	});
	await select('Enable two-way sync');
	expect(messages.at(-1)).toContain('1 failed');
	expect(uploads).toEqual([]);
	unload();

	messages.length = 0;
	const stop = await load();
	await select('preview-sync');
	expand();
	expect(messages.join(' ')).toMatch(/Two-way sync · ↑ 2 +↓ 0/);
	const effect = messages.find(m => m.startsWith('note.md · Keep local and update Drive'));
	expect(effect).toContain(stage === 'before' ? 'Move recovery copy and upload it · ' + copies[0] : 'Reuse ');
	const destination = effect?.split(' → ')[1];
	expect(destination).toMatch(/^note \(conflict .+\)\.md$/);
	await select('Sync now');
	expect(writes.get(destination!)).toBe('def');
	expect(await adapter.read(destination!)).toBe('def');
	expect(await adapter.exists(copies[0]!)).toBe(false);
	expect(writes.get('note.md')).toBe('mine');
	await select('sync-now');
	expect(uploads).toEqual(['mine']);
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(1);
	expect(await a.adapter.read('note.md')).toBe('def');
	stop();
});

it('stops safely without overwriting the original Drive file if server-side conflict copy fails or returns an unverified checksum', async () => {
	for (const mode of ['copy-error', 'missing-md5', 'mismatched-md5'] as const) {
		const { load, select, adapter, messages, expand, writes, uploads, drive } = host({ 'note.md': 'mine' });
		drive.allowUpload = true;
		if (mode === 'copy-error') drive.failCopy = true;
		else {
			drive.onCopy = (_id, _req, copied) => ({
				...copied,
				md5Checksum: mode === 'missing-md5' ? undefined : createHash('md5').update('wrong').digest('hex'),
			});
		}
		const stop = await load();
		await select('preview-sync');
		await select('Merge both sides');
		expand();
		const copy = messages.find(text => text.startsWith('note.md · Keep local and update Drive'))!.split(' → ')[1]!;
		await select('Confirm merge');
		expect(uploads).toEqual([]);
		expect(writes.has('note.md')).toBe(false);
		expect(await adapter.read('note.md')).toBe('mine');
		expect(await adapter.read(copy)).toBe('abc');
		expect(messages.at(-1)).toMatch(/1 failed|partial/i);
		stop();
	}
});

it('shows the local sync summary in Chinese and keeps sensitive or destructive actions in subpages', async () => {
	const { getLanguage, settings, load, requests, overview, select, saveData, adapter } = upgrade(true);
	getLanguage.mockReturnValue('zh');
	settings.syncOnStartup = false;
	const stop = await load();
	const reads = vi.spyOn(adapter, 'read');
	const home = await overview();
	expect(reads.mock.calls.filter(([path]) => path === statePath)).toHaveLength(1);
	expect(home).toMatch(/已连接.*TestVault.*Demo.*双向同步/);
	expect(home).toMatch(/上次成功同步.*已索引 1 项/);
	expect(home).toMatch(/切回窗口.*每 3 分钟/);
	expect(home).toMatch(/立即同步.*预览同步/);
	expect(home).not.toMatch(/重置本地索引|导出 JSON|fixture|sample|启动时/);
	await select('触发条件');
	expect(await overview()).toMatch(/启动时同步.*编辑后同步.*定时同步/);
	await select('返回概览');
	await overview();
	await select('选择内容');
	expect(await overview()).toMatch(/同步 Markdown 笔记.*同步附件.*额外忽略规则/);
	await select('返回概览');
	await overview();
	await select('暂停列表');
	expect(await overview()).toContain('没有暂停的路径');
	await select('返回概览');
	await overview();
	await select('连接设置');
	expect(await overview()).toContain('导出 JSON');
	await select('返回概览');
	await overview();
	await select('维护工具');
	expect(await overview()).toMatch(/查看日志.*快速检查.*重置本地索引/);
	expect(requests).toEqual([]);
	expect(saveData).not.toHaveBeenCalled();
	stop();
});

it('does not show the old folder link, counts or active schedule when the target changes', async () => {
	const { settings, load, requests, overview } = upgrade(true);
	settings.syncOnStartup = false;
	settings.remoteFolderName = 'Other';
	const stop = await load();
	const home = await overview();
	expect(home).toMatch(/check your account and folder/i);
	expect(home).not.toMatch(/open folder in Google Drive|indexed|every 3 minutes|two-way sync enabled/i);
	expect(requests).toEqual([]);
	stop();
});

it('keeps automatic settings accessible without offering to pause an inactive schedule', async () => {
	const { settings, load, overview, requests } = upgrade(true);
	Object.assign(settings, { syncOnStartup: false, syncOnFocus: false, autoSync: false, pollIntervalMin: 0 });
	const stop = await load();
	const home = await overview();
	expect(home).toMatch(/Manual sync only.*Automatic triggers/);
	expect(home).not.toContain('Pause automatic sync');
	expect(requests).toEqual([]);
	stop();
});

it.each(['en', 'zh'])('browses revisions, restores a verified copy and filters local activity in %s', async language => {
	const { load, getLanguage, settings, panel, select, buttons, messages, requests, writes, adapter, dismiss } = upgrade(true);
	settings.syncOnStartup = false;
	getLanguage.mockReturnValue(language);
	const text = (en: string, zh: string) => language === 'zh' ? zh : en;
	const stop = await load();
	await panel();
	await select(text('Drive version history', '云端版本历史'));
	expect(messages.join(' ')).toContain('unavailable');
	expect(requests.some(p => p.endsWith('?alt=media'))).toBe(false);
	await select(text('Next page', '下一页'));
	const action = [...buttons.keys()].find(label => label.startsWith(text('Save copy · ', '保存副本 · ')))!;
	expect(action).toContain('old');
	await select(action);
	const path = [...messages].reverse().find(p => p.startsWith('GDrive recovery/'))!;
	expect(await adapter.read(path)).toBe('old');
	expect(await adapter.read('note.md')).toBe('abc');
	expect(writes.size).toBe(0);
	await dismiss();
	const count = requests.length;
	await panel();
	await select(text('File sync history', '文件同步记录'));
	expect(messages.at(-1)).toContain('note.md');
	expect(requests.length).toBe(count);
	stop();
});

it.each(['paused', 'replaced', 'account changed', 'corrupt', 'permission denied'])(
	'protects the original and cursor when restoring a revision · %s', async reason => {
		const { load, settings, panel, select, buttons, requests, writes, adapter, drive, account, remote, folders } = upgrade(true);
		settings.syncOnStartup = false;
		if (reason === 'paused') Object.assign(settings, { automaticPause: 'manual' });
		const stop = await load();
		const cursor = await adapter.read(cursorPath);
		await panel();
		await select('Drive version history');
		await select('Next page');
		if (reason === 'replaced') remote.id = 'replacement';
		if (reason === 'account changed') account.permissionId = 'another';
		if (reason === 'corrupt') drive.revisionData = 'bad';
		if (reason === 'permission denied') drive.failedPath = '/drive/v3/files/note/revisions/old';
		await select([...buttons.keys()].find(label => label.startsWith('Save copy · '))!);
		if (reason === 'paused') await select('Cancel');
		if (reason !== 'corrupt' && reason !== 'permission denied') expect(requests.some(p => p.endsWith('?alt=media'))).toBe(false);
		expect(await adapter.read(cursorPath)).toBe(cursor);
		expect(await adapter.read('note.md')).toBe('abc');
		expect(folders.has('GDrive recovery')).toBe(false);
		expect(writes.size).toBe(0);
		stop();
	},
);

it('shows a Chinese conflict preview with safe cancellation and a localized health report', async () => {
	const { settings, load, select, getLanguage, messages, writes, commandNames } = host({ 'note.md': 'draft' });
	settings.syncOnStartup = false;
	getLanguage.mockReturnValue('zh-CN');
	const stop = await load();
	expect(commandNames.get('sync-now')).toBe('立即同步');
	await select('preview-sync');
	await select('双向合并');
	expect(messages.join(' ')).toMatch(/设置此笔记库.*云端文件夹.*双向同步.*1 项冲突/);
	await select('取消');
	await select('check-sync-health');
	expect(messages.join(' ')).toContain('快速检查 · 只读');
	expect(writes.size).toBe(0);
	stop();
});

it('tracks observable state-adapter I/O and local body reads without altering sync behavior', async () => {
	const { load, select, adapter, drive, stateIO, bodyReads } = upgrade(true);
	drive.allowUpload = true;
	const stop = await load();
	expect(stateIO.reads).toBeGreaterThan(0);
	expect(stateIO.readBytes).toBeGreaterThan(0);
	expect(stateIO.writes).toBeGreaterThan(0);
	expect(stateIO.writeBytes).toBeGreaterThan(0);
	stateIO.reset();
	bodyReads.length = 0;
	// Non-plugin vault writes must not be counted in stateIO
	await adapter.write('note.md', 'edited');
	expect(stateIO.writes).toBe(0);
	expect(stateIO.writeBytes).toBe(0);
	await select('sync-now');
	expect(stateIO.writes).toBeGreaterThan(0);
	expect(stateIO.writeBytes).toBeGreaterThan(0);
	expect(bodyReads.length).toBeGreaterThan(0);
	expect(bodyReads.every(r => r.path === 'note.md')).toBe(true);
	stop();

	// Also verify append tracking via receive-only receipt log
	const receive = host();
	const unload = await receive.load();
	receive.stateIO.reset();
	await receive.select('sync-now');
	await receive.select('Receive only');
	await receive.select('Confirm downloads');
	expect(receive.stateIO.entries.some(e => e.op === 'append')).toBe(true);
	expect(receive.stateIO.writeBytes).toBeGreaterThan(0);
	unload();
});

it('records baseline performance budgets for idle poll, 1-file edit, folder rename, single-file sync and two-way conflict', async () => {
	type BudgetSample = {
		driveRequests: number;
		driveSent: number;
		driveReceived: number;
		stateReads: number;
		stateReadBytes: number;
		stateWrites: number;
		stateWriteBytes: number;
		bodyReads: number;
		vaultScans: number;
		requests: string[];
	};
	const sample = (fx: ReturnType<typeof host>): BudgetSample => ({
		driveRequests: fx.driveIO.length,
		driveSent: fx.driveIO.reduce((s, io) => s + io.sent, 0),
		driveReceived: fx.driveIO.reduce((s, io) => s + io.received, 0),
		stateReads: fx.stateIO.reads,
		stateReadBytes: fx.stateIO.readBytes,
		stateWrites: fx.stateIO.writes,
		stateWriteBytes: fx.stateIO.writeBytes,
		bodyReads: fx.bodyReads.length,
		vaultScans: fx.vault.getAllLoadedFiles.mock.calls.length,
		requests: [...fx.requests],
	});
	const reset = (fx: ReturnType<typeof host>) => {
		fx.driveIO.length = 0;
		fx.requests.length = 0;
		fx.stateIO.reset();
		fx.bodyReads.length = 0;
		fx.vault.getAllLoadedFiles.mockClear();
	};

	// 1. Idle poll on 337-note vault (first poll advances cursor initial->next; second steady-state poll is unchanged)
	const idleFx = await trackedNotes(337);
	const v3SnapshotBytes = new TextEncoder().encode(await idleFx.adapter.read(statePath)).byteLength;
	reset(idleFx);
	await vi.advanceTimersByTimeAsync(180000);
	const idleCursorAdvance = sample(idleFx);
	reset(idleFx);
	await vi.advanceTimersByTimeAsync(180000);
	const idle = sample(idleFx);
	idleFx.stop();

	// 2. Single edited note sync on 337-note vault
	const editFx = await trackedNotes(337, false, undefined, '1');
	editFx.drive.allowUpload = true;
	await editFx.adapter.write('0.md', 'edited');
	editFx.listeners.get('modify')!({ path: '0.md' });
	reset(editFx);
	await vi.advanceTimersByTimeAsync(12000);
	const singleEdit = sample(editFx);
	expect(editFx.writes.get('0.md')).toBe('edited');
	editFx.stop();

	// 3. Folder rename (183 distinct notes in Box/ -> RenamedBox/)
	const renameFx = host();
	renameFx.settings.syncOnStartup = false;
	renameFx.folders.add('Box');
	renameFx.tree.items.push({ id: 'box', name: 'Box', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder', modifiedTime: note.modifiedTime });
	for (let i = 0; i < 183; i++) {
		const name = i + '.md';
		const content = 'note-' + i;
		await renameFx.adapter.write('Box/' + name, content);
		renameFx.tree.items.push({
			...note, name, id: 'r' + i, parents: ['box'], size: String(content.length),
			md5Checksum: createHash('md5').update(content).digest('hex'),
		});
	}
	const renameStop = await renameFx.load();
	await renameFx.select('sync-now');
	await renameFx.select('Merge both sides');
	await renameFx.select('Confirm merge');
	await renameFx.fileManager.renameFile(renameFx.vault.getFolderByPath('Box')!, 'RenamedBox');
	renameFx.listeners.get('rename')!({ path: 'RenamedBox', children: [] }, 'Box');
	reset(renameFx);
	await vi.advanceTimersByTimeAsync(12000);
	const folderRename = sample(renameFx);
	expect(renameFx.tree.items.find(i => i.id === 'box')?.name).toBe('RenamedBox');
	renameStop();

	// 4. Single-file sync at depth 3 (a/b/c/note.md)
	const deepFx = host();
	deepFx.settings.syncOnStartup = false;
	deepFx.drive.allowUpload = true;
	deepFx.folders.add('a');
	deepFx.folders.add('a/b');
	deepFx.folders.add('a/b/c');
	await deepFx.adapter.write('a/b/c/note.md', 'abc');
	deepFx.tree.items.push(
		{ id: 'dirA', name: 'a', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder' },
		{ id: 'dirB', name: 'b', parents: ['dirA'], mimeType: 'application/vnd.google-apps.folder' },
		{ id: 'dirC', name: 'c', parents: ['dirB'], mimeType: 'application/vnd.google-apps.folder' },
		{ ...note, id: 'deep', name: 'note.md', parents: ['dirC'], version: '1' },
	);
	const deepStop = await deepFx.load();
	await deepFx.select('sync-now');
	await deepFx.select('Merge both sides');
	await deepFx.select('Confirm merge');
	await deepFx.adapter.write('a/b/c/note.md', 'edited');
	reset(deepFx);
	await deepFx.panel('a/b/c/note.md');
	await deepFx.select('Sync this file with Drive');
	const singleFile = sample(deepFx);
	expect(deepFx.writes.get('note.md')).toBe('edited');
	deepStop();

	// 5. Two-way conflict on 1 synced file (warm steady-state session)
	const conflictFx = upgrade(true);
	conflictFx.drive.allowUpload = true;
	const conflictStop = await conflictFx.load();
	await conflictFx.adapter.write('note.md', 'mine');
	conflictFx.remote.md5Checksum = createHash('md5').update('def').digest('hex');
	conflictFx.tree.items.push(conflictFx.remote);
	conflictFx.tree.media.set('note.md', 'def');
	conflictFx.tree.changes.push({ fileId: conflictFx.remote.id, file: conflictFx.remote });
	reset(conflictFx);
	await conflictFx.select('sync-now');
	const twoWayConflict = sample(conflictFx);
	expect(conflictFx.writes.get('note.md')).toBe('mine');
	expect(conflictFx.uploads).toEqual(['mine']);
	conflictStop();

	// Compacted v3 snapshot on 337-note fixture is < 50% of legacy v2 (~70,696 B)
	expect(v3SnapshotBytes).toBeLessThan(35000);

	// 1. Idle poll (337 notes): O(1) short-circuit — 0 vault scans, 0 body reads, 0 state reads, 0 writes when cursor unchanged
	expect(idleCursorAdvance).toMatchObject({
		driveRequests: 1,
		driveSent: 0,
		driveReceived: 41,
		stateReads: 0,
		stateReadBytes: 0,
		stateWrites: 1,
		bodyReads: 0,
		vaultScans: 0,
		requests: ['/drive/v3/changes'],
	});
	expect(idleCursorAdvance.stateWriteBytes).toBeLessThan(320);
	expect(idle).toMatchObject({
		driveRequests: 1,
		driveSent: 0,
		driveReceived: 41,
		stateReads: 0,
		stateReadBytes: 0,
		stateWrites: 0,
		stateWriteBytes: 0,
		bodyReads: 0,
		vaultScans: 0,
		requests: ['/drive/v3/changes'],
	});

	// 2. Single edited note (337 notes): 2 Drive calls (optimistic PATCH, 0 /about, 0 requireRoot, 0 pre-PATCH GET) + 0 state reads + tiny WAL append (< 300 B)
	expect(singleEdit).toMatchObject({
		driveRequests: 2,
		driveReceived: 227,
		stateReads: 0,
		stateReadBytes: 0,
		stateWrites: 1,
		bodyReads: 2,
		vaultScans: 1,
		requests: [
			'/drive/v3/changes',
			'/upload/drive/v3/files/id0',
		],
	});
	expect(singleEdit.driveSent).toBeGreaterThan(240);
	expect(singleEdit.stateWriteBytes).toBeLessThan(300);

	// 3. Folder rename (183 notes): 3 Drive calls (0 subtree listings, 1 PATCH rename) + 0 body reads + 0 state reads
	expect(folderRename).toMatchObject({
		driveRequests: 3,
		driveSent: 21,
		stateReads: 0,
		stateReadBytes: 0,
		stateWrites: 1,
		bodyReads: 0,
		vaultScans: 1,
		requests: [
			'/drive/v3/changes',
			'/drive/v3/files/folder',
			'/drive/v3/files/box',
		],
	});
	expect(folderRename.driveReceived).toBeLessThan(500);
	expect(folderRename.stateWriteBytes).toBeLessThan(20000);

	// 4. Single-file sync at depth 3: 2 Drive calls (1 changes refresh + 1 uploadUpdate) + 0 state reads + tiny WAL append (< 300 B)
	expect(singleFile).toMatchObject({
		driveRequests: 2,
		stateReads: 0,
		stateReadBytes: 0,
		stateWrites: 1,
		bodyReads: 2,
		vaultScans: 0,
		requests: [
			'/drive/v3/changes',
			'/upload/drive/v3/files/deep',
		],
	});
	expect(singleFile.driveSent).toBeGreaterThan(240);
	expect(singleFile.stateWriteBytes).toBeLessThan(300);

	// 5. Two-way conflict on 1 synced file: 4 Drive calls (down from 15 originally / 11 after #36), 0 upload bytes for server-side copy, 0 state reads, checkpoint + WAL write
	expect(twoWayConflict).toMatchObject({
		driveRequests: 4,
		stateReads: 0,
		stateWrites: 2,
		bodyReads: 4,
		vaultScans: 1,
		requests: [
			'/drive/v3/changes',
			'/drive/v3/files/note?alt=media',
			'/drive/v3/files/note/copy',
			'/upload/drive/v3/files/note',
		],
	});
	expect(twoWayConflict.driveSent).toBeLessThan(350);
	expect(twoWayConflict.driveReceived).toBeLessThan(900);
	expect(twoWayConflict.stateReadBytes).toBe(0);
	expect(twoWayConflict.stateWriteBytes).toBeLessThan(1300);
});

it('recovers from a truncated WAL tail and interrupted compaction on restart in the packaged plugin', async () => {
	const walPath = statePath.replace('local-state.json', 'local-state.wal');
	const fx = await trackedNotes(5);
	fx.drive.allowUpload = true;

	// Commit 1 -> creates WAL record 1
	await fx.adapter.write('0.md', 'edit-1');
	fx.listeners.get('modify')!({ path: '0.md' });
	await vi.advanceTimersByTimeAsync(12000);
	expect(fx.writes.get('0.md')).toBe('edit-1');
	expect(await fx.adapter.exists(walPath)).toBe(true);
	const walAfterFirst = await fx.adapter.read(walPath);

	// Append a truncated trailing line simulating crash mid-write AND simulate interrupted rename (.previous only)
	await fx.adapter.write(walPath, walAfterFirst + 'deadbeef\t{"r":"broken","q":2');
	await fx.adapter.rename(statePath, statePath + '.previous');
	fx.stop();

	// Reload packaged plugin: must recover commit 1 cleanly without re-uploading 0.md,
	// and immediately compact the damaged WAL & restore local-state.json on saveCursor
	fx.uploads.length = 0;
	const stop2 = await fx.load();
	await fx.select('sync-now');
	expect(fx.uploads).toEqual([]);
	expect(await fx.adapter.exists(statePath)).toBe(true);
	expect(await fx.adapter.exists(walPath)).toBe(false);
	expect((JSON.parse(await fx.adapter.read(statePath)) as { version: number }).version).toBe(3);

	// Next edit appends a clean WAL delta on top of the compacted v3 snapshot
	await fx.adapter.write('1.md', 'edit-2');
	await fx.select('sync-now');
	expect(fx.writes.get('1.md')).toBe('edit-2');
	expect(await fx.adapter.exists(statePath)).toBe(true);
	expect(await fx.adapter.exists(walPath)).toBe(true);
	stop2();
});

it('reuses cached accountId and plugin-scoped count=1000 ID pool across syncs, and clears both on credential change', async () => {
	const { load, select, adapter, drive, requests, importCredentials, account, writes } = upgrade(true);
	drive.allowUpload = true;
	const stop = await load();

	// Initial startup sync verified /about once; subsequent routine writes make 0 /about calls
	// and creating 3 new notes across 3 separate sync runs fetches generateIds(count=1000) once.
	requests.length = 0;
	drive.generateIdsCounts.length = 0;

	await adapter.write('first.md', 'one');
	await select('sync-now');
	expect(writes.get('first.md')).toBe('one');
	expect(requests.filter(p => p === '/drive/v3/about')).toEqual([]);
	expect(drive.generateIdsCounts).toEqual([1000]);

	requests.length = 0;
	await adapter.write('second.md', 'two');
	await select('sync-now');
	expect(writes.get('second.md')).toBe('two');
	expect(requests.filter(p => p === '/drive/v3/about')).toEqual([]);
	expect(requests.filter(p => p === '/drive/v3/files/generateIds')).toEqual([]);
	expect(drive.generateIdsCounts).toEqual([1000]);

	requests.length = 0;
	await adapter.write('third.md', 'three');
	await select('sync-now');
	expect(writes.get('third.md')).toBe('three');
	expect(requests.filter(p => p === '/drive/v3/about')).toEqual([]);
	expect(requests.filter(p => p === '/drive/v3/files/generateIds')).toEqual([]);
	expect(drive.generateIdsCounts).toEqual([1000]);

	// Preview + confirm with unchanged credentials makes 0 /about requests
	requests.length = 0;
	await select('preview-sync');
	await select('Sync now');
	expect(requests.filter(p => p === '/drive/v3/about')).toEqual([]);

	// Importing new credentials (same account, new refresh token) invalidates both cached accountId and ID pool
	await importCredentials({
		clientId: 'demo',
		clientSecret: 'sample',
		refreshToken: 'fixture-rotated',
		remoteFolderName: 'Demo',
	});
	requests.length = 0;
	await adapter.write('fourth.md', 'four');
	await select('sync-now');
	expect(writes.get('fourth.md')).toBe('four');
	expect(requests.filter(p => p === '/drive/v3/about')).toEqual(['/drive/v3/about']);
	expect(requests.filter(p => p === '/drive/v3/files/generateIds')).toEqual(['/drive/v3/files/generateIds']);
	expect(drive.generateIdsCounts).toEqual([1000, 1000]);

	// Importing credentials for a different Google account stops writes safely before uploading
	account.permissionId = 'other-account';
	await importCredentials({
		clientId: 'demo',
		clientSecret: 'sample',
		refreshToken: 'fixture-other',
		remoteFolderName: 'Demo',
	});
	requests.length = 0;
	await adapter.write('fifth.md', 'five');
	await select('sync-now');
	expect(writes.has('fifth.md')).toBe(false);
	expect(requests.filter(p => p === '/drive/v3/about')).toEqual(['/drive/v3/about']);
	expect(requests.filter(p => p === '/drive/v3/files/generateIds')).toEqual([]);
	stop();
});

it('lists a 337-item depth-3 vault in 1 files.list call under drive.file and falls back to BFS when >50% is outside root (#43)', async () => {
	// 1. Single-page drive.file cold list: 30 folders across depth 1..3 + 307 notes = 337 items + 20 foreign items
	const fx = host();
	fx.settings.syncOnStartup = false;
	fx.settings.oauthScope = 'drive.file';
	const listingQueries: string[] = [];
	fx.drive.onRequest = async ({ method, pathname, searchParams }) => {
		if (method === 'GET' && pathname === '/drive/v3/files') {
			listingQueries.push(searchParams.get('q') ?? '');
		}
		return undefined;
	};
	for (let i = 0; i < 10; i++) {
		fx.tree.items.push(
			{ id: `d1-${i}`, name: `d1-${i}`, parents: ['folder'], mimeType: 'application/vnd.google-apps.folder', modifiedTime: note.modifiedTime },
			{ id: `d2-${i}`, name: `d2-${i}`, parents: [`d1-${i}`], mimeType: 'application/vnd.google-apps.folder', modifiedTime: note.modifiedTime },
			{ id: `d3-${i}`, name: `d3-${i}`, parents: [`d2-${i}`], mimeType: 'application/vnd.google-apps.folder', modifiedTime: note.modifiedTime },
		);
	}
	for (let i = 0; i < 307; i++) {
		const bucket = i % 10;
		const parent = i % 3 === 0 ? `d3-${bucket}` : i % 3 === 1 ? `d2-${bucket}` : `d1-${bucket}`;
		fx.tree.items.push({ ...note, id: `f-${i}`, name: `n-${i}.md`, parents: [parent] });
	}
	fx.tree.items.push({ id: 'other-root', name: 'OtherVault', parents: ['my-drive'], mimeType: 'application/vnd.google-apps.folder' });
	for (let i = 0; i < 19; i++) {
		fx.tree.items.push({ ...note, id: `other-${i}`, name: `foreign-${i}.md`, parents: ['other-root'] });
	}

	const stop = await fx.load();
	await fx.select('preview-sync');
	const subtreeQueries = listingQueries.filter(q => !q.includes('appProperties') && !q.includes("'root' in parents"));
	expect(subtreeQueries).toEqual(['trashed=false']);
	expect(fx.messages.join(' ')).toContain('337');
	await fx.select('Cancel');
	stop();

	// 2. Multi-page multi-vault: >50% of page 1 lies outside root -> aborts flat pagination and falls back to BFS
	const multi = host();
	multi.settings.syncOnStartup = false;
	multi.settings.oauthScope = 'drive.file';
	multi.drive.flatPageSize = 20;
	const multiQueries: string[] = [];
	multi.drive.onRequest = async ({ method, pathname, searchParams }) => {
		if (method === 'GET' && pathname === '/drive/v3/files') {
			multiQueries.push(searchParams.get('q') ?? '');
		}
		return undefined;
	};
	// First 16 items on page 1 belong to other-root (80% outside > 50%), followed by 4 vault items + 5 more on page 2
	multi.tree.items.push({ id: 'other-root', name: 'OtherVault', parents: ['my-drive'], mimeType: 'application/vnd.google-apps.folder' });
	for (let i = 0; i < 15; i++) {
		multi.tree.items.push({ ...note, id: `x-${i}`, name: `x-${i}.md`, parents: ['other-root'] });
	}
	multi.tree.items.push(
		{ id: 'v-dir1', name: 'Dir1', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder', modifiedTime: note.modifiedTime },
		{ id: 'v-dir2', name: 'Dir2', parents: ['v-dir1'], mimeType: 'application/vnd.google-apps.folder', modifiedTime: note.modifiedTime },
		{ ...note, id: 'v-1', name: 'v1.md', parents: ['folder'] },
		{ ...note, id: 'v-2', name: 'v2.md', parents: ['v-dir1'] },
		{ ...note, id: 'v-3', name: 'v3.md', parents: ['v-dir2'] },
	);

	const stopMulti = await multi.load();
	await multi.select('preview-sync');
	const multiSubtree = multiQueries.filter(q => !q.includes('appProperties') && !q.includes("'root' in parents"));
	// Page 1 was trashed=false (aborted before page 2), followed by BFS rounds for folder -> v-dir1 -> v-dir2
	expect(multiSubtree[0]).toBe('trashed=false');
	expect(multiSubtree.filter(q => q === 'trashed=false')).toHaveLength(1);
	expect(multiSubtree.some(q => q.includes("'folder' in parents"))).toBe(true);
	expect(multiSubtree.some(q => q.includes("'v-dir1' in parents"))).toBe(true);
	expect(multi.messages.join(' ')).toContain('5');
	await multi.select('Cancel');
	stopMulti();
});

it('scales AIMD concurrency >4 for 319 small files, halves on 429 burst, bounds mobile, and keeps >=5 MB serial (#43)', async () => {
	// 1. Desktop: 319 small files + 1 large 5.5 MB file
	const files: Record<string, string> = {};
	for (let i = 0; i < 319; i++) files[`s-${i}.md`] = `small-note-${i}`;
	const fx = host(files);
	fx.settings.syncOnStartup = false;
	fx.drive.allowUpload = true;
	fx.drive.empty = true;
	const bigPayload = new Uint8Array(5.5 * 1024 * 1024).fill(65).buffer;
	await fx.adapter.writeBinary('big.bin', bigPayload);

	let activeUploads = 0;
	let peakDesktop = 0;
	let peakBeforeBurst = 0;
	let postBurstMinActive = Infinity;
	let postBurstObserved = false;
	let peakDuringLarge = 0;
	let burstRemaining = 1;
	let burstFired = false;
	let burstDoneCount = 0;
	let activeSmallAtLarge = 0;

	fx.drive.onRequest = async ({ method, pathname }) => {
		if (method === 'POST' && pathname === '/upload/drive/v3/files') {
			activeUploads++;
			peakDesktop = Math.max(peakDesktop, activeUploads);
			if (!burstFired) peakBeforeBurst = Math.max(peakBeforeBurst, activeUploads);
			// Simulate async network latency so concurrent slots overlap
			await Promise.resolve();
			if (!burstFired && activeUploads >= 9) {
				burstFired = true;
			}
			if (burstFired && burstRemaining > 0) {
				burstRemaining--;
				activeUploads--;
				return { status: 429, headers: { 'Retry-After': '1' }, text: 'Too Many Requests' };
			}
			if (burstFired && burstRemaining === 0) {
				burstDoneCount++;
				if (burstDoneCount >= 5 && burstDoneCount <= 10) {
					postBurstMinActive = Math.min(postBurstMinActive, activeUploads);
					postBurstObserved = true;
				}
			}
			queueMicrotask(() => { activeUploads--; });
		}
		if (method === 'PUT' && pathname.startsWith('/upload/session/')) {
			activeSmallAtLarge += activeUploads;
			peakDuringLarge = Math.max(peakDuringLarge, activeUploads + 1);
		}
		return undefined;
	};

	const stop = await fx.load();
	await fx.select('sync-now');
	await fx.select('Merge both sides');
	const confirm = fx.select('Confirm merge');
	await vi.advanceTimersByTimeAsync(2000);
	await confirm;

	expect(peakDesktop).toBeGreaterThan(4);
	expect(peakDesktop).toBeLessThanOrEqual(16);
	expect(burstFired).toBe(true);
	expect(postBurstObserved).toBe(true);
	expect(postBurstMinActive).toBeLessThanOrEqual(Math.max(2, Math.floor(peakBeforeBurst / 2)));
	expect(activeSmallAtLarge).toBe(0);
	expect(peakDuringLarge).toBe(1);
	// All 319 small files + 1 big.bin uploaded with zero lost items and never via batch
	expect(fx.writes.size).toBe(320);
	expect(fx.writes.get('big.bin')).toBe(`<binary:${bigPayload.byteLength}>`);
	expect(fx.requests.filter(r => r === '/batch/drive/v3')).toEqual([]);
	stop();

	// 2. Mobile: bounded to <= 8
	const mobFiles: Record<string, string> = {};
	for (let i = 0; i < 40; i++) mobFiles[`m-${i}.md`] = `mobile-note-${i}`;
	const mob = host(mobFiles);
	mob.platform.isDesktopApp = false;
	mob.settings.syncOnStartup = false;
	mob.drive.allowUpload = true;
	mob.drive.empty = true;
	let mobActive = 0;
	let mobPeak = 0;
	mob.drive.onRequest = async ({ method, pathname }) => {
		if (method === 'POST' && pathname === '/upload/drive/v3/files') {
			mobActive++;
			mobPeak = Math.max(mobPeak, mobActive);
			await Promise.resolve();
			queueMicrotask(() => { mobActive--; });
		}
		return undefined;
	};
	const stopMob = await mob.load();
	await mob.select('sync-now');
	await mob.select('Merge both sides');
	await mob.select('Confirm merge');
	expect(mobPeak).toBeGreaterThanOrEqual(4);
	expect(mobPeak).toBeLessThanOrEqual(8);
	expect(mob.writes.size).toBe(40);
	stopMob();
});

it('batches 30 folder creates and 20 moves into single /batch/drive/v3 calls and retries only 429 in mixed partial batches (#43)', async () => {
	// 1. Create 30 top-level folders in 1 POST /batch/drive/v3 request
	const folderFx = host();
	folderFx.settings.syncOnStartup = false;
	folderFx.drive.empty = true;
	for (let i = 0; i < 30; i++) {
		folderFx.folders.add(`dir-${String(i).padStart(2, '0')}`);
	}
	const stopFolder = await folderFx.load();
	await folderFx.select('sync-now');
	await folderFx.select('Merge both sides');
	folderFx.requests.length = 0;
	folderFx.drive.batchRequests.length = 0;
	await folderFx.select('Confirm merge');

	expect(folderFx.requests.filter(r => r === '/batch/drive/v3')).toHaveLength(1);
	expect(folderFx.drive.batchRequests).toHaveLength(1);
	expect(folderFx.drive.batchRequests[0]?.count).toBe(30);
	expect(folderFx.drive.created).toHaveLength(30);
	stopFolder();

	// 2. Move 20 files in 1 PATCH batch request (and 1 GET unchanged batch)
	const moveFx = host();
	moveFx.settings.syncOnStartup = false;
	for (let i = 0; i < 20; i++) {
		const content = `move-unique-${i}`;
		const name = `old-${i}.md`;
		await moveFx.adapter.write(name, content);
		moveFx.tree.items.push({
			...note,
			id: `mv-${i}`,
			name,
			parents: ['folder'],
			size: String(content.length),
			md5Checksum: createHash('md5').update(content).digest('hex'),
		});
	}
	const stopMove = await moveFx.load();
	await moveFx.select('sync-now');
	await moveFx.select('Merge both sides');
	await moveFx.select('Confirm merge');
	for (let i = 0; i < 20; i++) {
		await moveFx.adapter.rename(`old-${i}.md`, `new-${i}.md`);
	}
	moveFx.requests.length = 0;
	moveFx.drive.batchRequests.length = 0;
	await moveFx.select('sync-now');

	const patchBatches = moveFx.drive.batchRequests.filter(b => b.methods.every(m => m === 'PATCH'));
	expect(patchBatches).toHaveLength(1);
	expect(patchBatches[0]?.count).toBe(20);
	expect(moveFx.tree.items.filter(item => item.name.startsWith('new-'))).toHaveLength(20);
	stopMove();

	// 3. Partial batch failure (200 + 429 + 404): retries ONLY 429 without duplicating 200 and reports 404
	const partialFx = await removedFiles(3, false, 0);
	let sawTrashBatch = false;
	partialFx.drive.onBatchPart = ({ method, contentId }) => {
		if (method !== 'PATCH') return undefined;
		if (!sawTrashBatch) {
			if (contentId === 'item-1') {
				return { status: 429, headers: { 'Retry-After': '1' }, body: { error: { code: 429, message: 'Rate limit' } } };
			}
			if (contentId === 'item-2') {
				return { status: 404, body: { error: { code: 404, message: 'Not found' } } };
			}
		}
		return undefined;
	};
	const origOnBatch = partialFx.drive.onBatchPart;
	partialFx.drive.onBatchPart = (part) => {
		const res = origOnBatch(part);
		if (part.method === 'PATCH' && part.contentId === 'item-2') sawTrashBatch = true;
		return res;
	};

	partialFx.drive.batchRequests.length = 0;
	const syncPromise = partialFx.select('sync-now');
	await vi.advanceTimersByTimeAsync(2000);
	await syncPromise;

	const trashBatches = partialFx.drive.batchRequests.filter(b => b.methods.every(m => m === 'PATCH'));
	expect(trashBatches).toHaveLength(2);
	expect(trashBatches[0]?.contentIds).toEqual(['item-0', 'item-1', 'item-2']);
	expect(trashBatches[1]?.contentIds).toEqual(['item-1']);
	// item-0 trashed once, item-1 trashed on retry, item-2 permanently failed (404)
	expect(partialFx.tree.trash).toEqual(['id0', 'id1']);
	expect(partialFx.messages.at(-1)).toMatch(/1 failed/);
	partialFx.stop();
});

it('short-circuits idle polls in O(1) on 337 notes and resumes full planning on local edits, remote changes, or retry after error', async () => {
	const fx = await trackedNotes(337);
	fx.drive.allowUpload = true;
	fx.settings.autoSync = false;
	// First poll advances cursor initial -> next in O(1)
	await vi.advanceTimersByTimeAsync(180000);

	// Steady-state idle poll: 0 vault scans, 0 body reads, 0 state reads, 0 state writes, 1 Drive changes request
	fx.requests.length = 0;
	fx.bodyReads.length = 0;
	fx.stateIO.reset();
	fx.vault.getAllLoadedFiles.mockClear();
	await vi.advanceTimersByTimeAsync(180000);
	expect({
		vaultScans: fx.vault.getAllLoadedFiles.mock.calls.length,
		bodyReads: fx.bodyReads.length,
		stateReads: fx.stateIO.reads,
		stateWrites: fx.stateIO.writes,
		requests: [...fx.requests],
	}).toEqual({
		vaultScans: 0,
		bodyReads: 0,
		stateReads: 0,
		stateWrites: 0,
		requests: ['/drive/v3/changes'],
	});

	// Local edit breaks out of O(1) short-circuit on next poll
	await fx.adapter.write('0.md', 'poll-edit');
	fx.listeners.get('modify')!({ path: '0.md' });
	fx.vault.getAllLoadedFiles.mockClear();
	await vi.advanceTimersByTimeAsync(180000);
	expect(fx.vault.getAllLoadedFiles.mock.calls.length).toBe(1);
	expect(fx.writes.get('0.md')).toBe('poll-edit');

	// Remote change that fails to download must NOT allow next poll to short-circuit until retried cleanly
	const remoteFile = {
		...note,
		id: 'remote-retry',
		name: 'remote-retry.md',
		parents: ['folder'],
		md5Checksum: createHash('md5').update('remote-body').digest('hex'),
		size: '11',
	};
	fx.tree.items.push(remoteFile);
	fx.tree.media.set('remote-retry.md', 'remote-body');
	fx.tree.changes.push({ fileId: remoteFile.id, file: remoteFile });
	fx.tree.interrupt = remoteFile.id;
	await vi.advanceTimersByTimeAsync(180000);
	expect(await fx.adapter.exists('remote-retry.md')).toBe(false);

	// Clear interrupt; next poll MUST scan and retry downloading remote-retry.md even though remoteNodes already contains it
	fx.tree.interrupt = '';
	fx.vault.getAllLoadedFiles.mockClear();
	await vi.advanceTimersByTimeAsync(180000);
	expect(fx.vault.getAllLoadedFiles.mock.calls.length).toBe(1);
	expect(await fx.adapter.read('remote-retry.md')).toBe('remote-body');

	// Once clean again, subsequent idle poll returns to O(1) short-circuit
	fx.tree.changes.length = 0;
	fx.requests.length = 0;
	fx.bodyReads.length = 0;
	fx.stateIO.reset();
	fx.vault.getAllLoadedFiles.mockClear();
	await vi.advanceTimersByTimeAsync(180000);
	expect({
		vaultScans: fx.vault.getAllLoadedFiles.mock.calls.length,
		bodyReads: fx.bodyReads.length,
		stateReads: fx.stateIO.reads,
		stateWrites: fx.stateIO.writes,
		requests: [...fx.requests],
	}).toEqual({
		vaultScans: 0,
		bodyReads: 0,
		stateReads: 0,
		stateWrites: 0,
		requests: ['/drive/v3/changes'],
	});
	fx.stop();
});

it('suppresses plugin self-write events without reconcile body reads while preserving immediate user edits including same-stat edits', async () => {
	const fx = await trackedNotes(3);
	fx.drive.allowUpload = true;
	fx.settings.pollIntervalMin = 0;

	// Wire realistic Obsidian vault event emissions on plugin-initiated local writes
	const origCreateBinary = fx.vault.createBinary.getMockImplementation()!;
	fx.vault.createBinary.mockImplementation(async (p, data, opts) => {
		const created = await origCreateBinary(p, data, opts);
		fx.listeners.get('create')!(created);
		return created;
	});
	const origModifyBinary = fx.vault.modifyBinary.getMockImplementation()!;
	fx.vault.modifyBinary.mockImplementation(async (file, data, opts) => {
		await origModifyBinary(file, data, opts);
		fx.listeners.get('modify')!(fx.vault.getFileByPath(file.path)!);
	});
	const origCreateFolder = fx.vault.createFolder.getMockImplementation()!;
	fx.vault.createFolder.mockImplementation(async p => {
		const folder = await origCreateFolder(p);
		fx.listeners.get('create')!(folder);
		return folder;
	});
	const origTrash = fx.fileManager.trashFile.getMockImplementation()!;
	fx.fileManager.trashFile.mockImplementation(async file => {
		await origTrash(file);
		fx.listeners.get('delete')!(file);
	});
	const origRename = fx.fileManager.renameFile.getMockImplementation()!;
	fx.fileManager.renameFile.mockImplementation(async (file, to) => {
		const old = file.path;
		await origRename(file, to);
		const moved = fx.vault.getAbstractFileByPath(to);
		if (moved) fx.listeners.get('rename')!(moved, old);
	});

	// 1. Remote creates Sub/added.md, modifies 0.md, moves 1.md -> Moved/1.md, and trashes 2.md
	const subDir = { id: 'subDir', name: 'Sub', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder', modifiedTime: '2026-02-01T00:00:00Z' };
	const movedDir = { id: 'movedDir', name: 'Moved', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder', modifiedTime: '2026-02-01T00:00:00Z' };
	const added = {
		...note, id: 'added', name: 'added.md', parents: ['subDir'],
		modifiedTime: '2026-02-01T00:00:00Z',
		md5Checksum: createHash('md5').update('from-drive').digest('hex'),
		size: '10', version: '1',
	};
	const updated0 = {
		...fx.tree.items[0]!,
		modifiedTime: '2026-02-01T00:00:00Z',
		md5Checksum: createHash('md5').update('remote-new').digest('hex'),
		size: '10', version: '2',
	};
	const moved1 = { ...fx.tree.items[1]!, parents: ['movedDir'], version: '2' };
	const trashed2 = { ...fx.tree.items[2]!, trashed: true, version: '2' };
	fx.tree.items[0] = updated0;
	fx.tree.items[1] = moved1;
	fx.tree.items[2] = trashed2;
	fx.tree.items.push(subDir, movedDir, added);
	fx.tree.media.set('added.md', 'from-drive');
	fx.tree.media.set('0.md', 'remote-new');
	fx.tree.changes.push(
		{ fileId: subDir.id, file: subDir },
		{ fileId: movedDir.id, file: movedDir },
		{ fileId: added.id, file: added },
		{ fileId: updated0.id, file: updated0 },
		{ fileId: moved1.id, file: moved1 },
		{ fileId: trashed2.id, file: trashed2 },
	);

	fx.bodyReads.length = 0;
	await fx.select('sync-now');
	fx.tree.changes.length = 0;

	expect(await fx.adapter.read('Sub/added.md')).toBe('from-drive');
	expect(await fx.adapter.read('0.md')).toBe('remote-new');
	expect(await fx.adapter.exists('Moved/1.md')).toBe(true);
	expect(await fx.adapter.exists('2.md')).toBe(false);

	// Self-write suppression: 0 reconcile reads on newly created Sub/added.md, and only the 1 pre-write verify read on 0.md (not 2!)
	expect(fx.bodyReads.filter(r => r.path === 'Sub/added.md')).toHaveLength(0);
	expect(fx.bodyReads.filter(r => r.path === '0.md')).toHaveLength(1);
	expect(fx.bodyReads.filter(r => r.path === 'Moved/1.md')).toHaveLength(0);

	// No spurious auto-sync triggered by self-write events
	const cursorsAfterDownload = fx.cursors.length;
	await vi.advanceTimersByTimeAsync(20000);
	expect(fx.cursors).toHaveLength(cursorsAfterDownload);

	// 2. User immediately performs a SAME-STAT edit on Sub/added.md (same mtime, same 10-byte length!)
	const addedStat = (await fx.adapter.stat('Sub/added.md'))!;
	await fx.adapter.writeBinary('Sub/added.md', new TextEncoder().encode('user-edit!').buffer, { mtime: addedStat.mtime });
	fx.listeners.get('modify')!({ path: 'Sub/added.md' });
	await vi.advanceTimersByTimeAsync(12000);
	expect(fx.writes.get('added.md')).toBe('user-edit!');

	// 3. User immediately edits 0.md with a different size/mtime right after a plugin write -> detected and uploaded
	await fx.adapter.write('0.md', 'user-longer-edit');
	fx.listeners.get('modify')!({ path: '0.md' });
	await vi.advanceTimersByTimeAsync(12000);
	expect(fx.writes.get('0.md')).toBe('user-longer-edit');
	fx.stop();
});

it('renames a 183-note 10-subfolder directory with 0 body reads, 0 subtree listings and 1 Drive rename while keeping folder-trash subtree checks', async () => {
	const fx = host();
	fx.settings.syncOnStartup = false;
	fx.drive.allowUpload = true;
	fx.folders.add('Box');
	fx.tree.items.push({ id: 'box', name: 'Box', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder', modifiedTime: note.modifiedTime });
	const subfolders: string[] = [];
	for (let s = 0; s < 9; s++) {
		const sub = 'sub' + s;
		subfolders.push(sub);
		fx.folders.add('Box/' + sub);
		fx.tree.items.push({ id: 'dir-' + s, name: sub, parents: ['box'], mimeType: 'application/vnd.google-apps.folder', modifiedTime: note.modifiedTime });
	}
	const notePaths: string[] = [];
	for (let i = 0; i < 183; i++) {
		const sub = subfolders[i % 9]!;
		const name = i + '.md';
		const path = `Box/${sub}/${name}`;
		notePaths.push(path);
		const content = 'note-' + i;
		await fx.adapter.write(path, content);
		fx.tree.items.push({
			...note, name, id: 'r' + i, parents: ['dir-' + (i % 9)], size: String(content.length),
			md5Checksum: createHash('md5').update(content).digest('hex'),
		});
	}
	const stop = await fx.load();
	await fx.select('sync-now');
	await fx.select('Merge both sides');
	await fx.select('Confirm merge');

	// Rename Box -> RenamedBox locally and emit realistic Obsidian folder + child rename events
	await fx.fileManager.renameFile(fx.vault.getFolderByPath('Box')!, 'RenamedBox');
	fx.listeners.get('rename')!({ path: 'RenamedBox', children: [] }, 'Box');
	for (const sub of subfolders) {
		fx.listeners.get('rename')!({ path: 'RenamedBox/' + sub, children: [] }, 'Box/' + sub);
	}
	for (const oldPath of notePaths) {
		fx.listeners.get('rename')!({ path: 'RenamedBox' + oldPath.slice(3) }, oldPath);
	}

	fx.bodyReads.length = 0;
	fx.requests.length = 0;
	fx.driveIO.length = 0;
	fx.stateIO.reset();
	await vi.advanceTimersByTimeAsync(12000);

	expect(fx.bodyReads).toEqual([]);
	expect(fx.requests.filter(r => r === '/drive/v3/files')).toEqual([]);
	expect(fx.requests.filter(r => r === '/drive/v3/files/box')).toEqual(['/drive/v3/files/box']);
	expect(fx.tree.items.find(i => i.id === 'box')?.name).toBe('RenamedBox');
	expect(fx.tree.trash).toEqual([]);

	// Subsequent idle poll confirms all 183 notes are tracked cleanly at their new paths in O(1)
	await vi.advanceTimersByTimeAsync(180000); // cursor initial -> next
	fx.bodyReads.length = 0;
	fx.requests.length = 0;
	fx.stateIO.reset();
	fx.vault.getAllLoadedFiles.mockClear();
	await vi.advanceTimersByTimeAsync(180000);
	expect({
		vaultScans: fx.vault.getAllLoadedFiles.mock.calls.length,
		bodyReads: fx.bodyReads.length,
		stateReads: fx.stateIO.reads,
		stateWrites: fx.stateIO.writes,
		requests: [...fx.requests],
	}).toEqual({
		vaultScans: 0,
		bodyReads: 0,
		stateReads: 0,
		stateWrites: 0,
		requests: ['/drive/v3/changes'],
	});

	// Destructive folder deletion STILL verifies the full Drive subtree and blocks if another device added an unlisted child
	for (const oldPath of notePaths) await fx.adapter.remove('RenamedBox' + oldPath.slice(3));
	for (const sub of subfolders) fx.folders.delete('RenamedBox/' + sub);
	fx.folders.delete('RenamedBox');
	await fx.select('sync-now');
	expect(fx.messages.join(' ')).toMatch(/Trash on Drive · 183 files, 10 folders/);
	fx.tree.items.push({ ...note, id: 'late-child', name: 'late.md', parents: ['dir-0'] });
	fx.requests.length = 0;
	await fx.select('Sync now');
	expect(fx.requests.filter(r => r === '/drive/v3/files').length).toBeGreaterThan(0);
	expect(fx.tree.trash).toEqual([]);
	expect(fx.messages.at(-1)).toMatch(/1 failed/);
	stop();
});

it('confirms unchanged preview and single-edit preview on 337 notes without re-reading unchanged files or re-parsing state from disk', async () => {
	const fx = await trackedNotes(337);
	fx.drive.allowUpload = true;
	fx.settings.autoSync = false;
	fx.settings.pollIntervalMin = 0;

	// Advance cursor once so steady-state cursor is 'next'
	await fx.select('sync-now');

	// 1. Unchanged preview -> confirm: 0 body reads, 0 state reads, 0 state writes
	fx.bodyReads.length = 0;
	fx.stateIO.reset();
	await fx.select('preview-sync');
	expect(fx.bodyReads).toEqual([]);
	expect(fx.stateIO.reads).toBe(0);

	await vi.advanceTimersByTimeAsync(3000);
	fx.bodyReads.length = 0;
	fx.stateIO.reset();
	await fx.select('Sync now');
	expect(fx.bodyReads).toEqual([]);
	expect(fx.stateIO.reads).toBe(0);
	expect(fx.stateIO.writes).toBe(0);

	// 2. Single edited note preview -> confirm (336 unchanged notes untouched, 0 state disk reads)
	await fx.adapter.write('0.md', 'preview-edited');
	fx.listeners.get('modify')!({ path: '0.md' });
	fx.bodyReads.length = 0;
	fx.stateIO.reset();
	await fx.select('preview-sync');
	expect(fx.bodyReads.map(r => r.path)).toEqual(['0.md']);
	expect(fx.stateIO.reads).toBe(0);

	await vi.advanceTimersByTimeAsync(3000);
	fx.bodyReads.length = 0;
	fx.stateIO.reset();
	await fx.select('Sync now');
	expect(fx.bodyReads.every(r => r.path === '0.md')).toBe(true);
	expect(fx.stateIO.reads).toBe(0);
	expect(fx.writes.get('0.md')).toBe('preview-edited');
	fx.stop();
});

it('handles optimistic PATCH fast path, benign async version drift, concurrent revision rescue, and unrecoverable failures (#42)', async () => {
	// 1. Optimistic PATCH fast path (1-file edit = 2 Drive requests, 3-file batch edit = 4 Drive requests)
	const fast = host();
	fast.settings.syncOnStartup = false;
	fast.drive.allowUpload = true;
	for (let i = 0; i < 3; i++) {
		await fast.adapter.write(`${i}.md`, 'abc');
		fast.tree.items.push({ ...note, id: `f${i}`, name: `${i}.md`, version: '1', headRevisionId: `rev-f${i}-1` });
	}
	fast.drive.onPatch = (id, base, _content, uploaded) => ({
		...uploaded,
		version: String(Number(base.version ?? '1') + 1),
		headRevisionId: `rev-${id}-2`,
	});
	const stopFast = await fast.load();
	await fast.select('sync-now');
	await fast.select('Merge both sides');
	await fast.select('Confirm merge');

	// Single existing-note edit: <= 2 Drive requests (/changes + PATCH)
	fast.requests.length = 0;
	fast.driveIO.length = 0;
	await fast.adapter.write('0.md', 'one-edit');
	fast.listeners.get('modify')!({ path: '0.md' });
	await vi.advanceTimersByTimeAsync(12000);
	expect(fast.writes.get('0.md')).toBe('one-edit');
	expect(fast.driveIO.length).toBe(2);
	expect(fast.requests).toEqual(['/drive/v3/changes', '/upload/drive/v3/files/f0']);

	// 3-file batch edit: 4 Drive requests (/changes + 3x PATCH), 0 pre-PATCH GETs, 0 requireRoot
	fast.requests.length = 0;
	fast.driveIO.length = 0;
	for (let i = 0; i < 3; i++) {
		await fast.adapter.write(`${i}.md`, `batch-${i}`);
		fast.listeners.get('modify')!({ path: `${i}.md` });
	}
	await vi.advanceTimersByTimeAsync(12000);
	expect(fast.driveIO.length).toBe(4);
	expect(fast.requests[0]).toBe('/drive/v3/changes');
	expect(fast.requests.slice(1).sort()).toEqual([
		'/upload/drive/v3/files/f0',
		'/upload/drive/v3/files/f1',
		'/upload/drive/v3/files/f2',
	]);
	stopFast();

	// 2. Quirk A + Quirk B: async Drive version jump (+2) with NO concurrent edit and backdated local mtime -> 0 false conflicts
	const drift = host();
	drift.settings.syncOnStartup = false;
	drift.drive.allowUpload = true;
	await drift.adapter.write('note.md', 'abc');
	drift.tree.items.push({ ...note, id: 'n1', name: 'note.md', version: '1', headRevisionId: 'rev-1' });
	const driftLocalHash = createHash('md5').update('local-v2').digest('hex');
	drift.drive.onPatch = (_id, _base, _content, uploaded) => ({
		...uploaded,
		version: '3',
		headRevisionId: 'rev-2',
		modifiedTime: '2025-12-31T23:55:00Z',
	});
	drift.drive.revisions.set('n1', {
		pages: [
			{
				revisions: [
					{ id: 'rev-2', modifiedTime: '2025-12-31T23:55:00Z', md5Checksum: driftLocalHash, size: '8' },
					{ id: 'rev-1', modifiedTime: note.modifiedTime, md5Checksum: note.md5Checksum, size: '3' },
				],
			},
		],
		media: new Map(),
	});
	const stopDrift = await drift.load();
	await drift.select('sync-now');
	await drift.select('Merge both sides');
	await drift.select('Confirm merge');
	drift.requests.length = 0;
	await drift.adapter.write('note.md', 'local-v2');
	await drift.select('sync-now');
	expect(drift.requests).toEqual([
		'/drive/v3/changes',
		'/upload/drive/v3/files/n1',
		'/drive/v3/files/n1/revisions',
	]);
	expect(drift.vault.getAllLoadedFiles().filter(f => 'stat' in f && !f.path.startsWith('.obsidian/')).map(f => f.path)).toEqual(['note.md']);
	expect(drift.messages.at(-1)).toBe('Sync complete · 1 file uploaded');
	stopDrift();

	// 3. Real concurrent edit on version jump (+2) with Quirk B backdated order -> rescues exact concurrent revision locally & on Drive
	const race = host();
	race.settings.syncOnStartup = false;
	race.drive.allowUpload = true;
	await race.adapter.write('note.md', 'abc');
	race.tree.items.push({ ...note, id: 'n1', name: 'note.md', version: '1', headRevisionId: 'rev-1' });
	const raceLocalHash = createHash('md5').update('local-race').digest('hex');
	const concurrentBody = 'concurrent-device-b';
	const concurrentHash = createHash('md5').update(concurrentBody).digest('hex');
	race.drive.onPatch = (_id, _base, _content, uploaded) => ({
		...uploaded,
		version: '3',
		headRevisionId: 'rev-3',
		modifiedTime: '2025-12-31T23:55:00Z',
	});
	race.drive.revisions.set('n1', {
		pages: [
			{
				revisions: [
					{ id: 'rev-3', modifiedTime: '2025-12-31T23:55:00Z', md5Checksum: raceLocalHash, size: '10' },
					{ id: 'rev-1', modifiedTime: note.modifiedTime, md5Checksum: note.md5Checksum, size: '3' },
					{ id: 'rev-2', modifiedTime: '2026-01-01T00:05:00Z', md5Checksum: concurrentHash, size: String(concurrentBody.length) },
				],
			},
		],
		media: new Map([['rev-2', concurrentBody]]),
	});
	const stopRace = await race.load();
	await race.select('sync-now');
	await race.select('Merge both sides');
	await race.select('Confirm merge');
	await race.adapter.write('note.md', 'local-race');
	await race.select('sync-now');
	const vaultFiles = race.vault.getAllLoadedFiles().filter(f => 'stat' in f && !f.path.startsWith('.obsidian/')).map(f => f.path);
	const conflictCopy = vaultFiles.find(f => f !== 'note.md');
	expect(conflictCopy).toMatch(/^note \(conflict .+\)\.md$/);
	expect(await race.adapter.read('note.md')).toBe('local-race');
	expect(await race.adapter.read(conflictCopy!)).toBe(concurrentBody);
	expect(race.writes.get(conflictCopy!)).toBe(concurrentBody);
	expect(race.messages.at(-1)).toContain('Saved 1 conflict copy');
	stopRace();

	// 4. Unrecoverable version-jump failure during automatic sync (EN + ZH) -> halts cursor, shows warning Notice, logs & saves failure summary
	for (const lang of ['en', 'zh'] as const) {
		const fail = host();
		fail.getLanguage.mockReturnValue(lang);
		fail.settings.syncOnStartup = false;
		fail.drive.allowUpload = true;
		await fail.adapter.write('note.md', 'abc');
		fail.tree.items.push({ ...note, id: 'n1', name: 'note.md', version: '1', headRevisionId: 'rev-1' });
		const failLocalHash = createHash('md5').update('local-fail').digest('hex');
		fail.drive.onPatch = (_id, _base, _content, uploaded) => ({
			...uploaded,
			version: '3',
			headRevisionId: 'rev-3',
		});
		fail.drive.revisions.set('n1', {
			pages: [
				{
					revisions: [
						{ id: 'rev-1', modifiedTime: note.modifiedTime, md5Checksum: note.md5Checksum, size: '3' },
						{ id: 'rev-2', modifiedTime: '2026-01-01T00:05:00Z', md5Checksum: concurrentHash, size: String(concurrentBody.length) },
						{ id: 'rev-3', modifiedTime: '2026-01-01T00:06:00Z', md5Checksum: failLocalHash, size: '10' },
					],
				},
			],
			media: new Map(),
			failDownload: new Set(['rev-2']),
		});
		const stopFail = await fail.load();
		await fail.select('sync-now');
		await fail.select(lang === 'zh' ? '双向合并' : 'Merge both sides');
		await fail.select(lang === 'zh' ? '确认合并' : 'Confirm merge');

		fail.cursors.length = 0;
		fail.messages.length = 0;
		await fail.adapter.write('note.md', 'local-fail');
		fail.listeners.get('modify')!({ path: 'note.md' });
		await vi.advanceTimersByTimeAsync(12000);

		// Cursor MUST NOT advance past 'initial'
		expect(fail.cursors).toEqual(['initial']);
		// Visible warning Notice emitted even on automatic sync
		expect(fail.messages.join(' ')).toMatch(
			lang === 'zh' ? /无法抢救 note\.md 的云端并发编辑.*版本历史/ : /Concurrent Drive edit could not be rescued for note\.md.*version history/,
		);
		// Sync log modal records the revisionRescue error with path
		fail.messages.length = 0;
		await fail.select('open-sync-log');
		expect(fail.messages.join(' ')).toMatch(
			lang === 'zh' ? /失败 · 抢救云端并发版本 · note\.md/ : /Failed · Rescue concurrent Drive revision · note\.md/,
		);
		await fail.select(lang === 'zh' ? '关闭' : 'Close');
		// Next poll re-reads from the unadvanced 'initial' cursor
		await vi.advanceTimersByTimeAsync(180000);
		expect(fail.cursors).toEqual(['initial', 'initial']);
		stopFail();
	}
});

it('runs adaptive polling with O(1) idle backoff, hidden suspension, online/focus wake cooldown, and fixed-interval toggle (#44)', async () => {
	const fx = await trackedNotes(20);
	fx.stop();
	delete (fx.settings as { adaptivePolling?: boolean }).adaptivePolling;
	Object.assign(fx.settings, { pollIntervalMin: 5, syncOnStartup: false, syncOnFocus: false, autoSync: false });
	const stop = await fx.load();

	// Legacy data.json without adaptivePolling defaults to adaptive mode in EN and ZH overview
	expect(await fx.overview()).toContain('adaptively every 25s–5 min');
	fx.getLanguage.mockReturnValue('zh');
	expect(await fx.overview()).toContain('自适应轮询（25 秒–5 分钟）');
	fx.getLanguage.mockReturnValue('en');

	// First adaptive poll at 25s warms auth/account cache and advances cursor initial -> next
	fx.requests.length = 0;
	await vi.advanceTimersByTimeAsync(24999);
	expect(fx.requests).toEqual([]);
	await vi.advanceTimersByTimeAsync(1);
	expect(fx.requests).toContain('/drive/v3/changes');

	// Backoff cadence: 50s -> 100s -> 200s -> capped at 300s (all O(1) zero-scan, zero-write idle polls)
	for (const waitMs of [50_000, 100_000, 200_000, 300_000]) {
		fx.requests.length = 0;
		fx.bodyReads.length = 0;
		fx.stateIO.reset();
		fx.vault.getAllLoadedFiles.mockClear();
		await vi.advanceTimersByTimeAsync(waitMs - 1);
		expect(fx.requests).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect({
			vaultScans: fx.vault.getAllLoadedFiles.mock.calls.length,
			bodyReads: fx.bodyReads.length,
			stateReads: fx.stateIO.reads,
			stateWrites: fx.stateIO.writes,
			requests: [...fx.requests],
		}).toEqual({
			vaultScans: 0,
			bodyReads: 0,
			stateReads: 0,
			stateWrites: 0,
			requests: ['/drive/v3/changes'],
		});
	}

	// Non-empty remote sync resets backoff immediately back to 25s
	const remoteNote = {
		...note,
		id: 'remote-adaptive',
		name: 'remote-adaptive.md',
		parents: ['folder'],
		md5Checksum: createHash('md5').update('from-other-device').digest('hex'),
		size: '17',
	};
	fx.tree.items.push(remoteNote);
	fx.tree.media.set('remote-adaptive.md', 'from-other-device');
	fx.tree.changes.push({ fileId: remoteNote.id, file: remoteNote });
	await vi.advanceTimersByTimeAsync(300_000);
	expect(await fx.adapter.read('remote-adaptive.md')).toBe('from-other-device');
	fx.tree.changes.length = 0;
	fx.requests.length = 0;
	await vi.advanceTimersByTimeAsync(24999);
	expect(fx.requests).toEqual([]);
	await vi.advanceTimersByTimeAsync(1);
	expect(fx.requests).toEqual(['/drive/v3/changes']);

	// Hide document: polling suspends cleanly with zero active timers
	fx.document.visibilityState = 'hidden';
	fx.listeners.get('visibilitychange')!();
	expect(vi.getTimerCount()).toBe(0);
	fx.requests.length = 0;
	await vi.advanceTimersByTimeAsync(600_000);
	expect(fx.requests).toEqual([]);

	// Return visible: triggers immediate wake sync; rapid focus + online within cooldown do not storm
	fx.document.visibilityState = 'visible';
	fx.listeners.get('visibilitychange')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(fx.requests).toEqual(['/drive/v3/changes']);
	fx.requests.length = 0;
	fx.listeners.get('focus')!();
	fx.listeners.get('online')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(fx.requests).toEqual([]);

	// After cooldown elapses, online triggers immediate O(1) lightweight sync and resets backoff to 25s
	await vi.advanceTimersByTimeAsync(35_000);
	fx.requests.length = 0;
	fx.bodyReads.length = 0;
	fx.stateIO.reset();
	fx.vault.getAllLoadedFiles.mockClear();
	fx.listeners.get('online')!();
	await vi.advanceTimersByTimeAsync(0);
	expect({
		vaultScans: fx.vault.getAllLoadedFiles.mock.calls.length,
		bodyReads: fx.bodyReads.length,
		stateReads: fx.stateIO.reads,
		stateWrites: fx.stateIO.writes,
		requests: [...fx.requests],
	}).toEqual({
		vaultScans: 0,
		bodyReads: 0,
		stateReads: 0,
		stateWrites: 0,
		requests: ['/drive/v3/changes'],
	});

	// Switching Adaptive polling off restores fixed 5-minute interval and fixed overview label
	await fx.setting('Automatic sync', 'Automatic triggers');
	await fx.setting('Adaptive polling', 'Toggle');
	await fx.setting('Automatic triggers', 'Back to overview');
	expect(await fx.overview()).toContain('every 5 minutes');
	fx.requests.length = 0;
	await vi.advanceTimersByTimeAsync(299_999);
	expect(fx.requests).toEqual([]);
	await vi.advanceTimersByTimeAsync(1);
	expect(fx.requests).toEqual(['/drive/v3/changes']);
	stop();
});

it('supports 3-second edit delay and flushes pending edits promptly on note switch or window blur without overlapping syncs (#44)', async () => {
	const fx = upgrade(true);
	fx.drive.allowUpload = true;
	Object.assign(fx.settings, {
		autoSync: true,
		autoSyncDelaySec: 3,
		pollIntervalMin: 0,
		syncOnFocus: false,
		syncOnStartup: false,
	});
	const stop = await fx.load();

	// 3-second debounce fires at exactly 3000ms
	await fx.adapter.write('note.md', 'three-sec');
	fx.listeners.get('modify')!({ path: 'note.md' });
	await vi.advanceTimersByTimeAsync(2999);
	expect(fx.uploads).toEqual([]);
	await vi.advanceTimersByTimeAsync(1);
	expect(fx.uploads).toEqual(['three-sec']);

	// No pending edits: note switch and blur do nothing
	fx.requests.length = 0;
	fx.listeners.get('active-leaf-change')!();
	fx.listeners.get('blur')!();
	await vi.advanceTimersByTimeAsync(1000);
	expect(fx.requests).toEqual([]);

	// With longer 15s delay, note switch + blur flush promptly and cancel the 15s timer (no duplicate sync)
	fx.settings.autoSyncDelaySec = 15;
	await fx.adapter.write('note.md', 'flushed-on-blur');
	fx.listeners.get('modify')!({ path: 'note.md' });
	await vi.advanceTimersByTimeAsync(400);
	expect(fx.uploads).toEqual(['three-sec']);
	fx.listeners.get('active-leaf-change')!();
	fx.listeners.get('blur')!();
	await vi.advanceTimersByTimeAsync(400);
	expect(fx.uploads).toEqual(['three-sec', 'flushed-on-blur']);
	const afterFlushRequests = fx.requests.length;
	await vi.advanceTimersByTimeAsync(20_000);
	expect(fx.uploads).toEqual(['three-sec', 'flushed-on-blur']);
	expect(fx.requests).toHaveLength(afterFlushRequests);

	// Automatic pause blocks edit flush, focus, and online wake
	await fx.setting('Automatic sync', 'Pause automatic sync');
	await fx.select('Pause for 15 minutes');
	fx.requests.length = 0;
	await fx.adapter.write('note.md', 'paused-edit');
	fx.listeners.get('modify')!({ path: 'note.md' });
	fx.listeners.get('active-leaf-change')!();
	fx.listeners.get('blur')!();
	fx.listeners.get('focus')!();
	fx.listeners.get('online')!();
	await vi.advanceTimersByTimeAsync(60_000);
	expect(fx.requests).toEqual([]);
	stop();
});

it('syncs a depth-3 note via incremental changes in 2 requests, isolated from unrelated duplicates, unreadable files, and pending remote changes', async () => {
	const fx = host();
	fx.settings.syncOnStartup = false;
	fx.drive.allowUpload = true;
	fx.folders.add('a');
	fx.folders.add('a/b');
	fx.folders.add('a/b/c');
	await fx.adapter.write('a/b/c/note.md', 'abc');
	await fx.adapter.write('other.md', 'old');
	await fx.adapter.write('bad.bin', 'bin');
	fx.tree.items.push(
		{ id: 'dirA', name: 'a', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder' },
		{ id: 'dirB', name: 'b', parents: ['dirA'], mimeType: 'application/vnd.google-apps.folder' },
		{ id: 'dirC', name: 'c', parents: ['dirB'], mimeType: 'application/vnd.google-apps.folder' },
		{ ...note, id: 'deep', name: 'note.md', parents: ['dirC'], version: '1' },
		{ ...note, id: 'other', name: 'other.md', parents: ['folder'], md5Checksum: createHash('md5').update('old').digest('hex'), size: '3', version: '1' },
		{ ...note, id: 'bad', name: 'bad.bin', parents: ['folder'], mimeType: 'application/octet-stream', md5Checksum: createHash('md5').update('bin').digest('hex'), size: '3', version: '1' },
	);
	const stop = await fx.load();
	await fx.select('sync-now');
	await fx.select('Merge both sides');
	await fx.select('Confirm merge');

	// Introduce unrelated Drive duplicate names, an unrelated remote edit, and an unreadable local attachment
	const otherUpdated = {
		...note, id: 'other', name: 'other.md', parents: ['folder'],
		md5Checksum: createHash('md5').update('remote-other').digest('hex'), size: '12', version: '2',
	};
	fx.tree.media.set('other.md', 'remote-other');
	fx.tree.changes.push(
		{ fileId: 'dup1', file: { ...note, id: 'dup1', name: 'dup.md', parents: ['folder'] } },
		{ fileId: 'dup2', file: { ...note, id: 'dup2', name: 'dup.md', parents: ['folder'] } },
		{ fileId: 'other', file: otherUpdated },
	);
	const readBinary = fx.vault.readBinary.getMockImplementation()!;
	fx.vault.readBinary.mockImplementation(async file => {
		if (file.path === 'bad.bin') throw new Error('unreadable');
		return readBinary(file);
	});
	await fx.adapter.write('a/b/c/note.md', 'edited');

	fx.requests.length = 0;
	fx.cursors.length = 0;
	fx.bodyReads.length = 0;
	await fx.panel('a/b/c/note.md');
	await fx.select('Sync this file with Drive');

	// Completes in 2 Drive requests (1 listChanges + 1 PATCH), without scanning or reading bad.bin
	expect(fx.writes.get('note.md')).toBe('edited');
	expect(fx.requests).toEqual(['/drive/v3/changes', '/upload/drive/v3/files/deep']);
	expect(fx.cursors).toEqual(['initial']);
	expect(fx.bodyReads.every(r => r.path === 'a/b/c/note.md')).toBe(true);
	// Unrelated remote edit was NOT applied yet and cursor was NOT advanced
	expect(await fx.adapter.read('other.md')).toBe('old');

	// Once duplicates and unreadable attachment are resolved, vault sync replays from the same cursor and downloads other.md
	fx.tree.changes.splice(0, 2);
	fx.vault.readBinary.mockImplementation(readBinary);
	fx.cursors.length = 0;
	await fx.select('sync-now');
	expect(fx.cursors).toEqual(['initial']);
	expect(await fx.adapter.read('other.md')).toBe('remote-other');
	stop();
});

it('resolves two-way conflicts via server-side files.copy in <= 4 Drive requests with 0 copy upload bytes across vault, single-file, and Markdown auto-merge (#41)', async () => {
	// 1. Large 32 KiB remote file conflict via vault sync: 4 Drive requests, 0 file bytes uploaded for copy
	const bigRemote = 'R'.repeat(32 * 1024);
	const bigFx = upgrade(true);
	bigFx.drive.allowUpload = true;
	const stopBig = await bigFx.load();
	await bigFx.adapter.write('note.md', 'local-small');
	bigFx.remote.md5Checksum = createHash('md5').update(bigRemote).digest('hex');
	bigFx.remote.size = String(bigRemote.length);
	bigFx.tree.items.push(bigFx.remote);
	bigFx.tree.media.set('note.md', bigRemote);
	bigFx.tree.changes.push({ fileId: bigFx.remote.id, file: bigFx.remote });
	bigFx.requests.length = 0;
	bigFx.driveIO.length = 0;
	await bigFx.select('sync-now');

	expect(bigFx.driveIO.length).toBe(4);
	expect(bigFx.requests).toEqual([
		'/drive/v3/changes',
		'/drive/v3/files/note?alt=media',
		'/drive/v3/files/note/copy',
		'/upload/drive/v3/files/note',
	]);
	// Copy request sends only JSON metadata (< 200 B), never the 32 KiB body
	const copyIdx = bigFx.requests.indexOf('/drive/v3/files/note/copy');
	expect(bigFx.driveIO[copyIdx]!.sent).toBeLessThan(200);
	expect(bigFx.uploads).toEqual(['local-small']);
	const [bigCopyPath] = [...bigFx.writes.keys()].filter(k => k !== 'note.md');
	expect(bigCopyPath).toMatch(/^note \(conflict .+\)\.md$/);
	expect(await bigFx.adapter.read(bigCopyPath!)).toBe(bigRemote);
	expect(bigFx.writes.get(bigCopyPath!)).toBe(bigRemote);
	expect(await bigFx.adapter.read('note.md')).toBe('local-small');
	expect(bigFx.writes.get('note.md')).toBe('local-small');
	stopBig();

	// 2. Single-file conflict sync also resolves in 4 Drive requests with 0 copy upload bytes
	const fileFx = upgrade(true);
	fileFx.drive.allowUpload = true;
	const stopFile = await fileFx.load();
	await fileFx.adapter.write('note.md', 'local-file');
	fileFx.remote.md5Checksum = createHash('md5').update('remote-file').digest('hex');
	fileFx.remote.size = '11';
	fileFx.tree.items.push(fileFx.remote);
	fileFx.tree.media.set('note.md', 'remote-file');
	fileFx.tree.changes.push({ fileId: fileFx.remote.id, file: fileFx.remote });
	fileFx.requests.length = 0;
	fileFx.driveIO.length = 0;
	await fileFx.panel('note.md');
	await fileFx.select('Sync this file with Drive');

	expect(fileFx.driveIO.length).toBe(4);
	expect(fileFx.requests).toEqual([
		'/drive/v3/changes',
		'/drive/v3/files/note?alt=media',
		'/drive/v3/files/note/copy',
		'/upload/drive/v3/files/note',
	]);
	expect(fileFx.uploads).toEqual(['local-file']);
	const [fileCopyPath] = [...fileFx.writes.keys()].filter(k => k !== 'note.md');
	expect(await fileFx.adapter.read(fileCopyPath!)).toBe('remote-file');
	expect(fileFx.writes.get(fileCopyPath!)).toBe('remote-file');
	expect(fileFx.writes.get('note.md')).toBe('local-file');
	stopFile();

	// 3. Opt-in Markdown auto-merge uses server-side files.copy in 4 Drive requests and writes merged Markdown to original
	const baseText = 'top\nunchanged\nbottom';
	const localText = 'local\nunchanged\nbottom';
	const remoteText = 'top\nunchanged\nremote';
	const mergedText = 'local\nunchanged\nremote';
	const mdFx = host();
	Object.assign(mdFx.settings, { syncOnStartup: false, autoMergeMarkdown: true });
	mdFx.drive.allowUpload = true;
	mdFx.remote.md5Checksum = createHash('md5').update(baseText).digest('hex');
	mdFx.remote.size = String(baseText.length);
	mdFx.tree.items.push(mdFx.remote);
	mdFx.tree.media.set('note.md', baseText);
	const stopMd = await mdFx.load();
	// Initial download populates the in-memory Markdown base cache with baseText
	await mdFx.select('sync-now');
	await mdFx.select('Merge both sides');
	await mdFx.select('Confirm merge');
	expect(await mdFx.adapter.read('note.md')).toBe(baseText);

	await mdFx.adapter.write('note.md', localText);
	mdFx.remote.md5Checksum = createHash('md5').update(remoteText).digest('hex');
	mdFx.remote.size = String(remoteText.length);
	mdFx.tree.media.set('note.md', remoteText);
	mdFx.tree.changes.push({ fileId: mdFx.remote.id, file: mdFx.remote });
	mdFx.requests.length = 0;
	mdFx.driveIO.length = 0;
	mdFx.uploads.length = 0;
	mdFx.writes.clear();
	await mdFx.select('sync-now');

	expect(mdFx.driveIO.length).toBe(4);
	expect(mdFx.requests).toEqual([
		'/drive/v3/changes',
		'/drive/v3/files/note?alt=media',
		'/drive/v3/files/note/copy',
		'/upload/drive/v3/files/note',
	]);
	const [mdCopyPath] = [...mdFx.writes.keys()].filter(k => k !== 'note.md');
	expect(await mdFx.adapter.read(mdCopyPath!)).toBe(remoteText);
	expect(mdFx.writes.get(mdCopyPath!)).toBe(remoteText);
	expect(await mdFx.adapter.read('note.md')).toBe(mergedText);
	expect(mdFx.writes.get('note.md')).toBe(mergedText);
	expect(mdFx.uploads).toEqual([mergedText]);
	stopMd();
});

it('creates, uploads, and downloads zero bootstrap snapshots when enableBootstrapSnapshot is disabled by default (#45)', async () => {
	const fx = host({ 'a.md': 'alpha', 'b.md': 'beta' });
	fx.settings.syncOnStartup = false;
	fx.settings.autoSync = false;
	fx.settings.pollIntervalMin = 0;
	fx.drive.allowUpload = true;
	fx.tree.items.push(
		{ ...note, id: 'fa', name: 'a.md', parents: ['folder'], size: '5', md5Checksum: createHash('md5').update('alpha').digest('hex'), version: '1' },
		{ ...note, id: 'fb', name: 'b.md', parents: ['folder'], size: '4', md5Checksum: createHash('md5').update('beta').digest('hex'), version: '1' },
	);
	const stop = await fx.load();
	await fx.select('sync-now');
	await fx.select('Merge both sides');
	await fx.select('Confirm merge');

	expect(fx.tree.items.some(f => f.name === '.gdrive-sync-bootstrap.v1.gz')).toBe(false);
	expect(fx.writes.has('.gdrive-sync-bootstrap.v1.gz')).toBe(false);

	// Even if another device placed a snapshot file on Drive, a device with default disabled never downloads it or syncs it locally
	const snapBytes = new TextEncoder().encode('not-used');
	const snapNode = {
		id: 'snap-ignored', name: '.gdrive-sync-bootstrap.v1.gz', parents: ['folder'],
		mimeType: 'application/gzip', modifiedTime: note.modifiedTime,
		size: String(snapBytes.byteLength), md5Checksum: createHash('md5').update(snapBytes).digest('hex'), version: '1',
	};
	const devB = host();
	devB.settings.syncOnStartup = false;
	devB.settings.autoSync = false;
	devB.settings.pollIntervalMin = 0;
	devB.tree.items.push(...fx.tree.items, snapNode);
	devB.tree.media.set('a.md', 'alpha');
	devB.tree.media.set('b.md', 'beta');
	devB.tree.binaryMedia.set(snapNode.id, snapBytes);
	const stopB = await devB.load();
	await devB.select('sync-now');
	await devB.select('Receive only');
	await devB.select('Confirm downloads');

	expect(devB.requests).not.toContain(`/drive/v3/files/${snapNode.id}?alt=media`);
	expect(await devB.adapter.exists('.gdrive-sync-bootstrap.v1.gz')).toBe(false);
	expect(await devB.adapter.read('a.md')).toBe('alpha');
	expect(await devB.adapter.read('b.md')).toBe('beta');
	stopB();
	stop();
});

it('accelerates 319-file new-device cold start with 1 snapshot download + 1 incremental file download while preserving local drafts (#45)', async () => {
	// Device A: 318 plain files across subfolders, opt-in bootstrap snapshot enabled
	const devA = host();
	devA.settings.syncOnStartup = false;
	devA.settings.autoSync = false;
	devA.settings.pollIntervalMin = 0;
	devA.settings.enableBootstrapSnapshot = true;
	devA.drive.allowUpload = true;

	const folderNodes: { id: string; name: string }[] = [];
	for (let d = 0; d < 6; d++) {
		const name = `dir${d}`;
		folderNodes.push({ id: `d-${d}`, name });
		devA.folders.add(name);
		devA.tree.items.push({
			id: `d-${d}`, name, parents: ['folder'],
			mimeType: 'application/vnd.google-apps.folder', modifiedTime: note.modifiedTime,
		});
	}

	const expectedFiles = new Map<string, string>();
	for (let i = 0; i < 318; i++) {
		const folder = folderNodes[i % folderNodes.length]!;
		const fileName = `note-${i}.md`;
		const relPath = `${folder.name}/${fileName}`;
		const content = `# Note ${i}\nShared markdown body for bootstrap snapshot verification #${i}.\n`;
		expectedFiles.set(relPath, content);
		await devA.adapter.write(relPath, content);
		devA.tree.items.push({
			...note,
			id: `f-${i}`,
			name: fileName,
			parents: [folder.id],
			size: String(new TextEncoder().encode(content).byteLength),
			md5Checksum: createHash('md5').update(content).digest('hex'),
			version: '1',
		});
	}

	const stopA = await devA.load();
	await devA.select('sync-now');
	await devA.select('Merge both sides');
	await devA.select('Confirm merge');

	// Device A published the hidden compressed snapshot archive in Drive root while keeping all 318 plain files
	const snapItem = devA.tree.items.find(item => item.name === '.gdrive-sync-bootstrap.v1.gz');
	expect(snapItem).toBeDefined();
	expect(snapItem!.parents).toEqual(['folder']);
	const snapPayload = devA.tree.binaryMedia.get(snapItem!.id);
	expect(snapPayload).toBeDefined();
	expect(snapPayload!.byteLength).toBeGreaterThan(0);
	expect(await devA.adapter.exists('.gdrive-sync-bootstrap.v1.gz')).toBe(false);

	// Cooldown prevents re-uploading snapshot on a 1-file edit within 24h
	devA.requests.length = 0;
	await devA.adapter.write('dir0/note-0.md', expectedFiles.get('dir0/note-0.md')!);
	await devA.select('sync-now');
	expect(devA.requests.filter(r => r.startsWith('/upload/drive/v3/files'))).toEqual([]);

	// Manual Maintenance trigger updates the snapshot on demand (verify EN & ZH buttons work)
	devA.requests.length = 0;
	await devA.setting('Troubleshooting', 'Maintenance');
	await devA.setting('Bootstrap snapshot', 'Update bootstrap snapshot');
	expect(devA.requests).toContain(`/upload/drive/v3/files/${snapItem!.id}`);
	devA.getLanguage.mockReturnValue('zh');
	devA.requests.length = 0;
	await devA.setting('冷启动快照', '更新冷启动快照');
	expect(devA.requests).toContain(`/upload/drive/v3/files/${snapItem!.id}`);
	devA.getLanguage.mockReturnValue('en');

	// Snapshot publish failure is non-fatal and never fails the user's sync
	devA.requests.length = 0;
	await devA.adapter.write('dir0/note-1.md', 'edited-while-snap-fails');
	devA.drive.onRequest = async (req) => {
		if (req.method === 'PATCH' && req.pathname === `/upload/drive/v3/files/${snapItem!.id}`) {
			return { status: 500, text: 'temporary snapshot failure' };
		}
		return undefined;
	};
	await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 1000);
	await devA.select('sync-now');
	expect(devA.writes.get('note-1.md')).toBe('edited-while-snap-fails');
	expect(devA.messages.at(-1)).not.toMatch(/failed/i);
	devA.drive.onRequest = undefined;
	// Restore note-1.md content in local vault & Drive and refresh snapshot cleanly for Device B
	await devA.adapter.write('dir0/note-1.md', expectedFiles.get('dir0/note-1.md')!);
	await devA.select('sync-now');
	await devA.setting('Bootstrap snapshot', 'Update bootstrap snapshot');

	// Add a 319th newer Drive file AFTER the snapshot was generated
	const newerContent = 'created on Drive after bootstrap snapshot';
	const newerFile = {
		...note,
		id: 'f-newer',
		name: 'newer-after-snap.md',
		parents: ['folder'],
		size: String(new TextEncoder().encode(newerContent).byteLength),
		md5Checksum: createHash('md5').update(newerContent).digest('hex'),
		version: '1',
	};
	expectedFiles.set('newer-after-snap.md', newerContent);

	// Device B: fresh device with pre-existing local draft + a conflicting local draft at dir0/note-0.md
	const devB = host({
		'local-draft.md': 'unsynced local draft',
		'dir0/note-0.md': 'local conflicting draft',
	});
	devB.folders.add('dir0');
	devB.settings.syncOnStartup = false;
	devB.settings.autoSync = false;
	devB.settings.pollIntervalMin = 0;
	devB.settings.enableBootstrapSnapshot = true;
	devB.tree.items.push(
		...devA.tree.items.map(item => ({ ...item })),
		newerFile,
	);
	devB.tree.binaryMedia.set(snapItem!.id, devA.tree.binaryMedia.get(snapItem!.id)!);
	devB.tree.media.set('newer-after-snap.md', newerContent);
	devB.tree.media.set('note-0.md', expectedFiles.get('dir0/note-0.md')!);

	const stopB = await devB.load();
	await devB.select('sync-now');
	await devB.select('Receive only');
	devB.requests.length = 0;
	await devB.select('Confirm downloads');

	// Media downloads during cold start: ONLY 1 snapshot download + 1 newer file + 1 conflict recovery copy (NOT 319!)
	const mediaDownloads = devB.requests.filter(r => r.endsWith('?alt=media'));
	expect(mediaDownloads).toHaveLength(3);
	expect(mediaDownloads).toContain(`/drive/v3/files/${snapItem!.id}?alt=media`);
	expect(mediaDownloads).toContain('/drive/v3/files/f-newer?alt=media');
	expect(mediaDownloads).toContain('/drive/v3/files/f-0?alt=media');

	// Verify all 317 non-conflicting snapshot files + 1 newer file were materialized with exact contents
	for (const [path, expected] of expectedFiles) {
		if (path === 'dir0/note-0.md') continue;
		expect(await devB.adapter.read(path), path).toBe(expected);
	}
	// Pre-existing local drafts were preserved untouched, recovery copy saved, and hidden snapshot never entered local vault
	expect(await devB.adapter.read('local-draft.md')).toBe('unsynced local draft');
	expect(await devB.adapter.read('dir0/note-0.md')).toBe('local conflicting draft');
	expect(await devB.adapter.exists('.gdrive-sync-bootstrap.v1.gz')).toBe(false);
	const recoveryEntries = await devB.adapter.list('GDrive recovery');
	expect(recoveryEntries.files).toHaveLength(1);
	expect(await devB.adapter.read(recoveryEntries.files[0]!)).toBe(expectedFiles.get('dir0/note-0.md'));

	// Device C: fresh device with ONLY a non-conflicting local draft -> literally 1 snapshot download + 1 newer file download (2 GETs total!)
	const devC = host({ 'local-draft.md': 'keep my draft' });
	devC.settings.syncOnStartup = false;
	devC.settings.autoSync = false;
	devC.settings.pollIntervalMin = 0;
	devC.settings.enableBootstrapSnapshot = true;
	devC.tree.items.push(
		...devA.tree.items.map(item => ({ ...item })),
		newerFile,
	);
	devC.tree.binaryMedia.set(snapItem!.id, devA.tree.binaryMedia.get(snapItem!.id)!);
	devC.tree.media.set('newer-after-snap.md', newerContent);
	const stopC = await devC.load();
	await devC.select('sync-now');
	await devC.select('Receive only');
	devC.requests.length = 0;
	await devC.select('Confirm downloads');

	expect(devC.requests.filter(r => r.endsWith('?alt=media'))).toEqual([
		`/drive/v3/files/${snapItem!.id}?alt=media`,
		'/drive/v3/files/f-newer?alt=media',
	]);
	expect(await devC.adapter.read('local-draft.md')).toBe('keep my draft');
	expect(await devC.adapter.read('dir0/note-0.md')).toBe(expectedFiles.get('dir0/note-0.md'));
	expect(await devC.adapter.read('newer-after-snap.md')).toBe(newerContent);

	stopC();
	stopB();
	stopA();
});

it('falls back transparently to normal per-file download when Drive bootstrap snapshot is corrupted (#45)', async () => {
	const corruptedBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
	const badSnap = {
		id: 'bad-snap',
		name: '.gdrive-sync-bootstrap.v1.gz',
		parents: ['folder'],
		mimeType: 'application/gzip',
		modifiedTime: note.modifiedTime,
		size: String(corruptedBytes.byteLength),
		md5Checksum: createHash('md5').update(corruptedBytes).digest('hex'),
		version: '1',
	};
	const devB = host({ 'local-draft.md': 'keep me safe' });
	devB.settings.syncOnStartup = false;
	devB.settings.autoSync = false;
	devB.settings.pollIntervalMin = 0;
	devB.settings.enableBootstrapSnapshot = true;
	devB.tree.items.push(
		badSnap,
		{ ...note, id: 'f1', name: 'one.md', parents: ['folder'], size: '5', md5Checksum: createHash('md5').update('first').digest('hex'), version: '1' },
		{ ...note, id: 'f2', name: 'two.md', parents: ['folder'], size: '6', md5Checksum: createHash('md5').update('second').digest('hex'), version: '1' },
	);
	devB.tree.binaryMedia.set('bad-snap', corruptedBytes);
	devB.tree.media.set('one.md', 'first');
	devB.tree.media.set('two.md', 'second');

	const stopB = await devB.load();
	await devB.select('sync-now');
	await devB.select('Receive only');
	devB.requests.length = 0;
	await devB.select('Confirm downloads');

	// Attempted snapshot once, fell back cleanly to individual file downloads with zero data loss
	const mediaDownloads = devB.requests.filter(r => r.endsWith('?alt=media'));
	expect(mediaDownloads).toContain('/drive/v3/files/bad-snap?alt=media');
	expect(mediaDownloads).toContain('/drive/v3/files/f1?alt=media');
	expect(mediaDownloads).toContain('/drive/v3/files/f2?alt=media');
	expect(await devB.adapter.read('one.md')).toBe('first');
	expect(await devB.adapter.read('two.md')).toBe('second');
	expect(await devB.adapter.read('local-draft.md')).toBe('keep me safe');
	expect(await devB.adapter.exists('.gdrive-sync-bootstrap.v1.gz')).toBe(false);
	stopB();
});

it('upgrades a legacy v2 local-state.json + cursor cleanly to compact v3 + WAL and localizes partial WAL recovery warnings (#46)', async () => {
	const walPath = statePath.replace('local-state.json', 'local-state.wal');
	const v2Base: Record<string, [string, number]> = {
		DirA: ['d0', 0],
		DirB: ['d1', 0],
	};
	const v2Nodes: Record<string, {
		id: string; parentId: string; type: 'file' | 'folder'; name: string;
		size: number; trashed: boolean; md5: string; modifiedTime: string;
	}> = {
		d0: { id: 'd0', parentId: 'folder', type: 'folder', name: 'DirA', size: 0, trashed: false, md5: '', modifiedTime: note.modifiedTime },
		d1: { id: 'd1', parentId: 'folder', type: 'folder', name: 'DirB', size: 0, trashed: false, md5: '', modifiedTime: note.modifiedTime },
	};
	const files: Record<string, string> = {};
	const items: ReturnType<typeof host>['tree']['items'] = [
		{ id: 'd0', name: 'DirA', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder', modifiedTime: note.modifiedTime },
		{ id: 'd1', name: 'DirB', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder', modifiedTime: note.modifiedTime },
	];
	for (let i = 0; i < 20; i++) {
		const dirId = i < 10 ? 'd0' : 'd1';
		const dirName = i < 10 ? 'DirA' : 'DirB';
		const name = `n-${i}.md`;
		const path = `${dirName}/${name}`;
		const body = `legacy-v2-note-${i}`;
		const md5 = createHash('md5').update(body).digest('hex');
		files[path] = body;
		v2Base[path] = [`f-${i}`, 1000];
		v2Nodes[`f-${i}`] = {
			id: `f-${i}`, parentId: dirId, type: 'file', name,
			size: body.length, trashed: false, md5, modifiedTime: note.modifiedTime,
		};
		items.push({ ...note, id: `f-${i}`, name, parents: [dirId], size: String(body.length), md5Checksum: md5, version: '1' });
	}
	const legacySnapshot = JSON.stringify({
		version: 2,
		revision: 'legacy-rev',
		rootFolderId: 'folder',
		changesPageToken: 'initial',
		lastSyncAt: 1000,
		target: { clientId: 'demo', accountId: 'account', vaultName: 'TestVault', folderName: 'Demo', scope: 'drive.file' },
		base: v2Base,
		remoteNodes: v2Nodes,
	});
	const legacyCursor = JSON.stringify({ revision: 'legacy-rev', changesPageToken: 'next', lastSyncAt: 2000 });
	const v2Bytes = new TextEncoder().encode(legacySnapshot).byteLength;

	const fx = host({ ...files, [statePath]: legacySnapshot, [cursorPath]: legacyCursor });
	fx.folders.add('DirA');
	fx.folders.add('DirB');
	fx.tree.items.push(...items);
	fx.settings.syncOnStartup = false;
	fx.settings.autoSync = false;
	fx.settings.pollIntervalMin = 0;
	fx.drive.allowUpload = true;

	const stop1 = await fx.load();

	// 1. First sync records selection on cursor without rewriting v2 snapshot; steady-state idle sync does 0 writes
	fx.uploads.length = 0;
	await fx.select('sync-now');
	expect(fx.uploads).toEqual([]);
	expect(await fx.adapter.read(statePath)).toBe(legacySnapshot);
	fx.stateIO.reset();
	await fx.select('sync-now');
	expect(fx.uploads).toEqual([]);
	expect(fx.stateIO.entries).toEqual([]);
	expect(await fx.adapter.read(statePath)).toBe(legacySnapshot);

	// 2. First real edit compacts and upgrades legacy v2 -> compact v3 (< 55% size) and removes legacy cursor file
	// Legacy v2 node lacks `version`, so it falls back to explicit GET requireUnchanged before PATCH
	fx.requests.length = 0;
	await fx.adapter.write('DirA/n-0.md', 'edited-after-v2-upgrade');
	await fx.select('sync-now');
	expect(fx.writes.get('n-0.md')).toBe('edited-after-v2-upgrade');
	expect(fx.requests).toContain('/drive/v3/files/f-0');
	const v3Raw = await fx.adapter.read(statePath);
	const v3Parsed = JSON.parse(v3Raw) as { version: number };
	expect(v3Parsed.version).toBe(3);
	expect(new TextEncoder().encode(v3Raw).byteLength).toBeLessThan(Math.floor(v2Bytes * 0.55));
	expect(await fx.adapter.exists(cursorPath)).toBe(false);

	// 3. Second real edit appends a tiny < 300 B WAL delta with 0 state reads
	await fx.adapter.write('DirB/n-10.md', 'wal-delta-after-v3');
	fx.stateIO.reset();
	await fx.select('sync-now');
	expect(fx.writes.get('n-10.md')).toBe('wal-delta-after-v3');
	expect(fx.stateIO.reads).toBe(0);
	expect(fx.stateIO.writes).toBe(1);
	expect(fx.stateIO.writeBytes).toBeLessThan(300);
	expect(await fx.adapter.exists(walPath)).toBe(true);

	// 4. Truncated WAL tail on restart recovers cleanly and renders localized Simplified Chinese warning in Sync log
	const walRaw = await fx.adapter.read(walPath);
	await fx.adapter.write(walPath, walRaw + 'badc0de0\t{"r":"truncated');
	stop1();

	fx.getLanguage.mockReturnValue('zh');
	fx.uploads.length = 0;
	const stop2 = await fx.load();
	await fx.select('sync-now');
	expect(fx.uploads).toEqual([]);
	fx.messages.length = 0;
	await fx.select('open-sync-log');
	expect(fx.messages.join(' ')).toContain('已从部分预写日志恢复同步索引。');
	await fx.select('关闭');
	stop2();
});

it('publishes routine bootstrap snapshots asynchronously without blocking sync completion notice or subsequent syncs (#45)', async () => {
	const fx = host({ 'a.md': 'initial' });
	fx.settings.syncOnStartup = false;
	fx.settings.autoSync = false;
	fx.settings.pollIntervalMin = 0;
	fx.settings.enableBootstrapSnapshot = true;
	fx.drive.allowUpload = true;
	fx.tree.items.push({
		...note,
		id: 'fa',
		name: 'a.md',
		parents: ['folder'],
		size: '7',
		md5Checksum: createHash('md5').update('initial').digest('hex'),
		version: '1',
	});

	let releaseSnapshotUpload: (() => void) | undefined;
	let snapshotUploadStarted = false;
	fx.drive.onRequest = async (req) => {
		if (req.method === 'POST' && req.pathname === '/upload/drive/v3/files') {
			snapshotUploadStarted = true;
			await new Promise<void>((resolve) => {
				releaseSnapshotUpload = resolve;
			});
		}
		return undefined;
	};

	const stop = await fx.load();
	await fx.select('sync-now');
	await fx.select('Merge both sides');
	await fx.select('Confirm merge');

	// Sync completion notice appeared immediately even though the background snapshot upload is still pending!
	expect(snapshotUploadStarted).toBe(true);
	expect(fx.messages.at(-1)).toBe('Vault is already up to date.');

	// Triggering a subsequent sync while background snapshot is pending must NOT report "already running"
	fx.messages.length = 0;
	const nextSync = fx.select('sync-now');
	releaseSnapshotUpload!();
	await nextSync;
	expect(fx.messages.join(' ')).not.toContain('already running');
	stop();
});

it('renders Chinese schedule punctuation, paused preview copy, and unified full-rescan button label', async () => {
	const fx = upgrade(true);
	fx.getLanguage.mockReturnValue('zh');
	fx.settings.autoSync = true;
	fx.settings.syncOnFocus = true;
	fx.settings.pollIntervalMin = 5;
	fx.settings.syncOnStartup = false;
	const stop = await fx.load();

	// Active schedule preview uses Chinese '、' and '。'
	fx.messages.length = 0;
	await fx.select('preview-sync');
	const previewText = fx.messages.join(' ');
	expect(previewText).toContain('自动同步触发条件为');
	expect(previewText).toContain('、');
	expect(previewText).not.toMatch(/自动同步触发条件为[^。]*,/);
	await fx.select('关闭预览');

	// Paused preview renders Chinese pause suffix
	fx.listeners.get('click')!();
	await fx.select('暂停至手动恢复');
	fx.messages.length = 0;
	await fx.select('preview-sync');
	expect(fx.messages.join(' ')).toContain('。单次同步后自动同步仍保持暂停。');
	await fx.select('关闭预览');

	// Maintenance page uses unified "完整扫描并同步" label
	await fx.setting('诊断与维护', '维护工具');
	const maint = await fx.overview();
	expect(maint).toContain('完整扫描并同步');
	expect(maint).not.toContain('全量扫描并同步');
	stop();
});
