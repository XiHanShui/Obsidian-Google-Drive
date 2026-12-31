import type { Setting } from 'obsidian';
import type GDriveVaultSyncPlugin from '../main';
import { matchesTarget, syncTarget } from '../sync/remote';
import { preference } from '../sync/config-conflicts';
import { folderLink } from './review-modal';

export async function readOverview(plugin: GDriveVaultSyncPlugin, zh: boolean, triggers: string[]) {
	const { settings, auth } = plugin;
	const vault = plugin.app.vault.getName();
	const connected = auth.hasCredentials();
	const state = await plugin.store.load();
	const bound = connected && state.target && matchesTarget(state, syncTarget(settings, vault, state.target.accountId))
		? state.target : undefined;
	const failure = plugin.store.getLastFailure();
	const conflicts = state.configConflicts ?? [];
	let schedule = state.rootFolderId
		? (zh ? '等待核对连接' : 'Check the connection first.')
		: (zh ? '完成首次同步后生效' : 'Available after the first sync.');
	if (bound) {
		if (state.pendingMerge) schedule = zh ? '仅接收期间已暂停' : 'Paused during receive only.';
		else schedule = triggers.join(' · ') || (zh ? '已关闭，仅手动同步' : 'Off · Manual sync only');
	}

	function render(row: Setting) {
		const badge = (text: string, tone = '') => row.nameEl.createSpan({
			cls: tone ? ['gdrive-badge', tone] : 'gdrive-badge', text,
		});
		const line = (text: string, cls?: string) => row.descEl.createDiv({ cls, text });
		if (!connected) {
			badge(zh ? '未连接' : 'Disconnected');
			line(zh ? '连接 Google Drive 后，可先预览再同步。' : 'Connect Google Drive to preview your first sync.');
			return;
		}
		if (!bound) {
			if (state.rootFolderId) {
				badge(zh ? '待核对' : 'Check connection', 'is-warning');
				line(zh ? '请先在「连接设置」中核对账号和文件夹。' : 'Check your account and folder in Connection before syncing.');
			} else {
				badge(zh ? '待设置' : 'Setup required');
				line(zh ? '选择「预览同步」，核对云端文件夹和首次同步范围。' : 'Select Preview sync to check the folder and set up this vault.');
			}
		} else {
			if (failure || conflicts.length) badge(zh ? '需要检查' : 'Review needed', 'is-warning');
			else badge(zh ? '已连接' : 'Connected', 'is-connected');
			const folder = bound.folderName;
			const destination = vault === folder ? vault :
				zh ? `本地 ${vault} · 云端 ${folder}` : `Vault ${vault} · Drive ${folder}`;
			const target = line(destination, 'gdrive-destination');
			target.createSpan({ text: state.pendingMerge ? (zh ? '仅接收' : 'Receive only') : (zh ? '双向同步' : 'Two-way sync') });
			const last = state.lastSyncAt
				? new Date(state.lastSyncAt).toLocaleString(zh ? 'zh-CN' : undefined, { dateStyle: 'medium', timeStyle: 'short' })
				: (zh ? '暂无' : 'Never');
			const count = Object.keys(state.base).length;
			const time = line(zh ? `上次成功同步 · ${last}` : `Last success · ${last}`, 'gdrive-metadata');
			time.createSpan({ text: zh ? `已索引 ${count} 项` : `${count} indexed` });
			folderLink(row.descEl, state.rootFolderId, zh ? '在 Google Drive 中打开文件夹' : 'Open folder in Google Drive');
			if (state.pendingMerge) line(zh ? '自动同步已暂停。选择「立即同步」重试下载或检查双向同步。'
				: 'Automatic sync paused. Select Sync now to retry downloads or review two-way sync.', 'gdrive-warning');
			for (const path of conflicts) line((zh ? '请在预览中检查 ' : 'Preview sync to review ') + preference(path), 'gdrive-warning');
		}
		if (failure) line((zh ? '上次失败 · ' : 'Last failure · ') + failure, 'gdrive-failure');
		if (!bound || !state.pendingMerge) line(zh ? '所选文件和路径会上传至 Google Drive，两端的删除操作也会同步。'
			: 'Two-way sync sends selected files and paths to Google Drive. Deletions apply on both sides.', 'gdrive-disclosure');
	}
	return { schedule, render };
}
