import { Notice } from 'obsidian';
import { tr, usesChinese } from './language';
import type GDriveVaultSyncPlugin from '../main';
import { preference } from '../sync/config-conflicts';
import { ROOT_ERROR } from '../sync/remote';
import type { PluginSettings, SyncResult } from '../types';

export function receipt(result: SyncResult, chinese = usesChinese()) {
	const { uploads, downloads, folderCreates, folderRemovals, deletes, movedItems } = result;
	const parts: string[] = [];
	function add(count: number, noun: string, action: string, label: string) {
		if (count > 0) parts.push(chinese ? label : `${count} ${noun}${count === 1 ? '' : 's'} ${action}`);
	}
	if (result.merged?.length) add(result.merged.length, 'note', 'merged', '已合并 ' + result.merged.length + ' 篇笔记');
	add(uploads, 'file', 'uploaded', `已上传 ${uploads} 个文件`);
	add(downloads, 'file', 'downloaded', `已下载 ${downloads} 个文件`);
	add(movedItems, 'item', 'moved', `已移动 ${movedItems} 项`);
	add(folderCreates, 'folder', 'created', `已新建 ${folderCreates} 个文件夹`);
	const files = deletes - folderRemovals;
	add(files, 'file', 'trashed', `已将 ${files} 个文件移至回收站`);
	add(folderRemovals, 'folder', 'removed', `已移除 ${folderRemovals} 个文件夹`);
	return parts.join(chinese ? '，' : ' · ') || (chinese ? '未应用更改' : 'No changes applied');
}

function paths(items: string[], settings: PluginSettings) {
	return items.slice(0, 3).map(path => {
		for (const secret of [settings.clientSecret, settings.refreshToken])
			if (secret) path = path.replaceAll(secret, '•••');
		return path.replace(/[\r\n\t]/g, ' ').slice(-120);
	}).join(', ') + (items.length > 3 ? '…' : '');
}

export function savedCopies(result: SyncResult, settings: PluginSettings) {
	if (!result.conflicts.length) return '';
	if (usesChinese()) return '已保存 ' + result.conflicts.length + ' 份冲突副本 · ' + paths(result.conflicts, settings) + '。';
	return `Saved ${result.conflicts.length} conflict ${result.conflicts.length === 1 ? 'copy' : 'copies'} · ${paths(result.conflicts, settings)}. `;
}

export function failureSummary(result: SyncResult, settings: PluginSettings) {
	const failed = tr(`${result.errors.length} failed · ${paths(result.errors, settings)}. `, `${result.errors.length} 项失败 · ${paths(result.errors, settings)}。`);
	const rescue = result.revisionRescueFailures?.length
		? tr(
			`Concurrent Drive edit could not be rescued for ${paths(result.revisionRescueFailures, settings)}. Check Drive version history before retrying. `,
			`无法抢救 ${paths(result.revisionRescueFailures, settings)} 的云端并发编辑，重试前请检查云端版本历史。`,
		)
		: '';
	const review = result.pendingMerge
		? tr('Automatic sync paused. Select Sync now → Retry downloads.', '自动同步已暂停。请点击“立即同步”→“重试下载”。')
		: tr('Check access and local storage, then select Preview sync before retrying.', '请检查权限和本地存储，重试前先预览同步。');
	const config = result.configConflicts?.length ? tr('Configuration review needed for ', '需要检查的配置共 ') + result.configConflicts.length + tr(' items. ', ' 项。') : '';
	const changes = result.uploads + result.downloads + result.moves + result.deletes + result.folderCreates;
	return `${changes ? tr('Partial sync', '部分同步完成') : tr('Sync failed', '同步失败')} · ${receipt(result)} · ${failed}${rescue}${savedCopies(result, settings)}${config}${review}`;
}

export function failureAdvice(error: unknown, expired: boolean, fileTool: boolean) {
	if (expired) return tr('Google Drive sign-in expired. Reconnect before retrying.', 'Google Drive 登录已过期。请重新连接后再试。');
	if (fileTool) return tr('Unable to verify the file. Check access and preview vault sync to review the account and path.', '无法核实文件。请检查权限并预览同步，核对账号和路径。');
	if (error instanceof Error) {
		if (error.message === ROOT_ERROR) return tr(ROOT_ERROR, '云端文件夹不可用或目标已更改。请先核对账号和文件夹，再考虑重置索引。');
		if (error.message.startsWith('Multiple Drive folders match.'))
			return tr('Multiple Drive folders match. Rename duplicates before retrying.', '找到多个同名云端文件夹。请先重命名，再重试。');
		if (error.message === 'Google account changed. Preview again.') return tr(error.message, 'Google 账号已更改。请重新预览。');
	}
	return tr('Check your connection, folder access and local storage. Select Preview sync before retrying.', '请检查网络、文件夹权限和本地存储，重试前先预览同步。');
}

export function showSyncResult(plugin: GDriveVaultSyncPlugin, result: SyncResult, manual: boolean) {
	const timeLabel = new Date().toLocaleTimeString([], {
		hour: '2-digit',
		minute: '2-digit',
	});

	if (result.status === 'paused') {
		plugin.setStatus(tr('Drive: Paused', '云端硬盘 · 已暂停'), 'idle');
		new Notice(receipt(result) + ' · ' + savedCopies(result, plugin.settings) + tr('Progress saved. Review remaining changes before resuming.', '已保存进度。恢复前请核对剩余更改。'));
		return;
	}

	if (result.status === 'cancelled') {
		plugin.setStatus(tr('Drive: Preview closed', '云端硬盘 · 已关闭预览'), 'idle');
		if (manual) new Notice(tr('Preview closed. No changes applied.', '预览已关闭，未应用更改。'));
		return;
	}

	if (result.conflicts.length > 0 && result.status !== 'partial') {
		const resolved = result.merged?.length === result.conflicts.length;
		if (resolved) plugin.setStatus(tr('Drive: Notes merged', '云端硬盘 · 已合并笔记'), 'idle');
		else plugin.setStatus(tr(`GDrive: ${result.conflicts.length} conflict(s)`, `云端硬盘 · ${result.conflicts.length} 项冲突`), 'conflict');
		new Notice(
			tr(`Sync completed · ${receipt(result)}. ${savedCopies(result, plugin.settings)}`, `同步完成 · ${receipt(result)}。${savedCopies(result, plugin.settings)}`),
			8000,
		);
		return;
	}

	if (result.configConflicts?.length) {
		const paths = result.configConflicts.map(preference);
		plugin.setStatus(tr('Drive: Review ', '云端硬盘 · 请检查 ') + paths[0], 'conflict');
		if (manual) new Notice(receipt(result) + ' · ' + savedCopies(result, plugin.settings) + tr('Review ', '请在同步预览中检查 ') + paths.join(', ') + tr(' in Preview sync.', '。'), 10000);
		return;
	}

	const totalOps = result.uploads + result.downloads + result.moves + result.deletes + result.folderCreates;
	plugin.setStatus(tr(`GDrive: Synced ${timeLabel}`, `云端硬盘 · ${timeLabel} 已同步`), 'idle');

	if (!manual) return;

	const chinese = usesChinese();
	if (totalOps === 0) {
		new Notice(chinese ? '已是最新，无需同步。' : 'Vault is already up to date.');
	} else {
		new Notice((chinese ? '同步完成 · ' : 'Sync complete · ') + receipt(result, chinese));
	}
}
