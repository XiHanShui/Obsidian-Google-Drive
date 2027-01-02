import { prepareSync, type SyncContext } from './prepare';
import { matchesTarget, syncTarget, requireRoot, ROOT_ERROR, SyncCheckError } from './remote';

export async function checkHealth(options: SyncContext, mode: 'quick' | 'deep', tr = (en: string, _zh: string) => en) {
	const { app, settings, accountId, store, drive, signal } = options;
	const state = await store.load().catch(() => {
		throw new SyncCheckError(tr('Could not read the local index. Check local storage and retry.', '无法读取本地索引。请检查本地存储后重试。'));
	});
	signal?.throwIfAborted();
	const vaultName = app.vault.getName();
	const target = syncTarget(settings, vaultName, accountId);
	const messages = [
		mode === 'quick' ? tr('Quick check · Read only', '快速检查 · 只读') : tr('Deep verification · Read only', '深度检查 · 只读'),
		tr('Connected to Google Drive · Google account ID · ', '已连接 Google Drive · Google 账号 ID · ') + accountId,
		tr('Local vault · ', '本地库 · ') + vaultName,
		tr('Local index readable · ', '本地索引可读 · ') + Object.keys(state.base).length + tr(' saved items. Counts may be stale.', ' 条记录，数量可能尚未更新。'),
		tr('Last completed sync · ', '上次完成同步 · ') + (state.lastSyncAt ? new Date(state.lastSyncAt).toLocaleString() : tr('Never', '从未同步')),
	];
	if (!state.rootFolderId) {
		messages.push(tr('Vault unbound · ', '尚未绑定 · ') + target.folderName + tr(' has not been verified.', ' 尚未验证。'),
			tr('Cursor, duplicate paths and pending changes · Not checked', '同步进度、重复路径及待同步更改 · 未检查'),
			tr('Use Preview sync to verify the destination and review setup.', '请预览同步，核对目标并检查设置。'));
		return { messages, root: '', incomplete: true };
	}
	if (mode === 'quick') {
		if (!matchesTarget(state, target))
			throw new SyncCheckError(ROOT_ERROR);
		const name = await requireRoot(drive, state.rootFolderId);
		messages.push(tr('Drive folder accessible · ', '可访问云端文件夹 · ') + (name || target.folderName),
			tr('Duplicate paths · Not checked', '重复路径 · 未检查'), tr('Pending changes · Not checked', '待同步更改 · 未检查'),
			tr('Run deep verification to check the full tree and read included files.', '运行深度检查可核对完整目录树并读取同步范围内的文件。'));
	} else {
		const { plan, checkpoint } = await prepareSync({ ...options, allowInitial: false, forceFullScan: true }, state);
		const { summary } = plan;
		messages.push(tr('Drive folder accessible · ', '可访问云端文件夹 · ') + (checkpoint.folderName || target.folderName),
			tr('Visible Drive items · ', '可见云端条目 · ') + Object.keys(state.remoteNodes).length,
			tr('No duplicate paths in the selected files.', '同步范围内未发现重复路径。'),
			tr('Two-way plan · Uploads · ', '双向计划 · 上传 ') + summary.uploads + tr(' · Downloads · ', ' · 下载 ') + summary.downloads,
			tr('Moves · ', '移动 ') + summary.moves + tr(' · New folders · ', ' · 新建文件夹 ') + summary.folderCreates,
			tr('Conflicts · ', '冲突 · ') + summary.conflicts,
			tr('Proposed deletions · This device · ', '待删除 · 本设备 ') + summary.localDeletes + tr(' · Drive · ', ' · 云端 ') + summary.remoteDeletes,
			tr('Use Preview sync to review affected paths before applying changes.', '应用更改前请预览同步，核对受影响的路径。'));
	}
	if (state.pendingMerge) messages.push(tr('Automatic sync paused. Review and enable two-way sync manually.', '自动同步已暂停。请手动检查并启用双向同步。'));
	let incomplete = false;
	if (state.changesPageToken) {
		try {
			await drive.checkCursor(state.changesPageToken);
			messages.push(tr('Saved change cursor accepted by Drive.', '云端已接受保存的同步进度。'));
		} catch {
			signal?.throwIfAborted();
			incomplete = true;
			messages.push(tr('Could not validate the saved change cursor. Check connectivity and retry.', '无法验证已保存的同步进度。请检查网络连接后重试。'),
				tr('If this persists, Full rescan and sync can apply changes and deletions after your approval.', '如果问题仍然存在，可通过“完整扫描并同步”在确认后应用更改和删除。'));
		}
	} else messages.push(tr('No saved change cursor yet.', '暂无已保存的同步进度。'));
	return { messages, root: state.rootFolderId, incomplete };
}
