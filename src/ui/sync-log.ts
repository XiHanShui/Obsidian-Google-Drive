import { App, Notice, Setting } from 'obsidian';
import type { SyncLogEntry } from '../types';
import { tr, usesChinese } from './language';
import { ScopedModal } from './scoped-modal';

const labels: Partial<Record<NonNullable<SyncLogEntry['action']>, [string, string]>> = {
	uploadCreate: ['Upload', '上传'], uploadUpdate: ['Update on Drive', '更新云端'],
	download: ['Download', '下载'], merged: ['Merge', '合并笔记'], conflict: ['Conflict', '冲突'],
	localMove: ['Move locally', '本地移动'], remoteMove: ['Move on Drive', '云端移动'],
	renameFolder: ['Rename folder', '文件夹改名'], localCreateFolder: ['Create folder locally', '本地新建文件夹'],
	remoteCreateFolder: ['Create folder on Drive', '云端新建文件夹'], localTrash: ['Trash locally', '本地回收'],
	remoteTrash: ['Trash on Drive', '云端回收'], localRemoveEmptyDir: ['Remove empty folder', '移除空目录'],
	restore: ['Save recovery copy', '保存恢复副本'],
	revisionRescue: ['Rescue concurrent Drive revision', '抢救云端并发版本'],
};

const warnings = new Map([
	['Could not read the last failure summary.', '无法读取上次失败摘要。'],
	['Could not update the local failure summary. Check local storage.', '无法更新失败摘要，请检查本地存储。'],
	['Replaying changes from the last full checkpoint.', '正在从上次完整保存的进度重新处理更改。'],
	['Recovered sync index from partial write-ahead log.', '已从部分预写日志恢复同步索引。'],
	['Could not remove the previous local index.', '无法移除旧版索引。'],
	['Could not remove the obsolete write-ahead log.', '无法移除旧版预写日志。'],
	['Could not remove the obsolete download record.', '无法移除旧下载记录。'],
	['Index reset. Could not remove the obsolete cursor file.', '已重置索引，但无法移除旧进度文件。'],
	['Bootstrap snapshot updated.', '冷启动快照已更新。'],
	['Could not update bootstrap snapshot.', '无法更新冷启动快照，已跳过。'],
	['Bootstrap snapshot skipped: gzip compression is not supported in this runtime.', '当前运行环境不支持 gzip 压缩，已跳过冷启动快照。'],
	['Bootstrap snapshot unavailable or invalid; falling back to per-file download.', '冷启动快照不可用或校验失败，已自动回退为逐文件下载。'],
]);

function describe(entry: SyncLogEntry) {
	const label = entry.action && labels[entry.action];
	const status = entry.level === 'error' ? tr('Failed · ', '失败 · ') : entry.level === 'warn' ? tr('Review · ', '检查 · ') : '';
	if (label) return status + tr(...label) + ' · ' + (entry.from ? entry.from + ' → ' : '') + entry.path;
	const scan = /^Local scan: (\d+) cached, (\d+) hashed\.$/.exec(entry.message);
	if (scan && usesChinese()) return '扫描本地文件 · 复用 ' + scan[1] + ' 项，校验 ' + scan[2] + ' 项';
	return status + (usesChinese() ? warnings.get(entry.message) ?? entry.message : entry.message);
}

export class SyncLogModal extends ScopedModal {
	constructor(
		app: App,
		private readonly getLogs: () => readonly SyncLogEntry[],
		private readonly clearLogs: () => Promise<boolean>,
		private readonly file?: string,
	) {
		super(app);
	}

	onOpen(): void {
		this.render();
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		this.setTitle(tr('Sync log', '同步日志'));

		if (this.file) contentEl.createEl('p', { text: this.file });
		const logs = [...this.getLogs()];
		logs.sort((a, b) => b.timestamp - a.timestamp);
		const files = logs.filter(item => item.action);
		if (!logs.length) contentEl.createEl('p', { text: tr('No sync activity recorded yet.', '暂无同步记录。') });
		else {
			contentEl.createEl('p', { text: tr('Recent actions on this device. File history clears on reload.',
				'本设备最近的操作。重新加载插件后会清空文件记录。') });
			const summary = contentEl.createDiv({ cls: 'gdrive-log-summary' });
			for (const [level, label] of [
				['info', tr('Completed', '已完成')], ['warn', tr('Review', '待检查')], ['error', tr('Failed', '失败')],
			] as const) {
				summary.createSpan({ cls: 'gdrive-log-' + level, text: label + ' · ' + files.filter(f => f.level === level).length });
			}
			const filter = this.file ? undefined : new Setting(contentEl).setName(tr('Filter activity', '筛选记录'));
			const box = contentEl.createDiv({ cls: 'gdrive-modal-list' });
			const show = (query = '') => {
				box.empty();
				const match = query.trim().toLowerCase();
				for (const entry of logs) {
					const text = describe(entry);
					if (!text.toLowerCase().includes(match)) continue;
					const row = box.createDiv({ cls: 'gdrive-log-row' });
					row.createSpan({ text: new Date(entry.timestamp).toLocaleTimeString() });
					row.createSpan({ cls: 'gdrive-log-' + entry.level, text });
				}
			};
			show();
			filter?.addText(input => input.setPlaceholder(tr('File or action', '文件或操作')).onChange(show));
		}

		const actions = new Setting(contentEl);
		if (!this.file) actions.addButton(btn =>
			btn.setButtonText(tr('Clear log', '清空日志')).onClick(async () => {
				const cleared = await this.clearLogs();
				if (this.lifetime.signal.aborted) return;
				if (cleared) this.render();
				else new Notice(tr('Could not clear the log. Check local storage and try again.', '无法清空日志。请检查本地存储后重试。'));
			}),
		);
		actions.addButton(btn => btn.setButtonText(tr('Close', '关闭')).setCta().onClick(() => this.close()));
	}
}
