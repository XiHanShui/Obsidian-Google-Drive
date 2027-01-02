import { tr } from './language';
import { Notice } from 'obsidian';
import type GDriveVaultSyncPlugin from '../main';
import { AuthError } from '../drive/auth';
import { GoogleDriveClient } from '../drive/client';
import { approvedTool, type Tool } from '../sync/approval';
import { isBootstrapCompressionSupported, publishBootstrapSnapshot } from '../sync/bootstrap-snapshot';
import { preference } from '../sync/config-conflicts';
import { runSync } from '../sync/executor';
import { matchesTarget, requireRoot, ROOT_ERROR, syncTarget } from '../sync/remote';
import type { EditTracking, SyncScheduler } from '../sync/scheduler';
import type { SyncProgress, SyncResult } from '../types';
import { showTool } from './file-tools';
import { confirmRecovery } from './pause-modal';
import { failureAdvice, failureSummary, receipt, savedCopies, showSyncResult } from './receipt';
import { reviewSync } from './review-modal';

export type SyncRequest =
	| { manual: false; kind?: undefined; trigger?: 'poll' | 'edit' | 'focus' | 'online' | 'startup' }
	| { manual: true; kind?: undefined; preview?: boolean; forceFullScan?: boolean }
	| { manual: true; kind: 'resume' }
	| { manual: true; kind: 'resume-path' | 'file'; path: string }
	| { manual: true; kind: 'bootstrap-snapshot' }
	| { manual: true; kind: 'tool'; tool: Tool };

interface WorkflowContext {
	plugin: GDriveVaultSyncPlugin;
	scheduler: SyncScheduler;
	signal: AbortSignal;
	redraw: () => void;
	onBootstrapSnapshotDue?: (hadVaultChanges: boolean) => void;
}

export async function runWorkflow(request: SyncRequest, workflow: WorkflowContext): Promise<SyncResult | null> {
	const { plugin, scheduler, signal, redraw } = workflow;
	const { manual, kind } = request;
	const tool = kind === 'tool' ? request.tool : undefined;
	const bootstrapSnapshot = kind === 'bootstrap-snapshot';
	const onlyFile = kind === 'file' ? request.path : undefined;
	const resumeAutomatic = kind === 'resume';
	const resumePath = kind === 'resume-path' ? request.path : undefined;
	const paused = !!plugin.settings.automaticPause;
	const preview = request.kind === undefined && request.manual && request.preview;
	const inspecting = tool || paused || resumePath || preview;
	const fileTool = !!onlyFile || (tool && tool.kind !== 'health') || bootstrapSnapshot;
	plugin.setStatus(
		bootstrapSnapshot
			? tr('Drive: Updating snapshot…', '云端硬盘 · 正在更新快照…')
			: inspecting
				? tr('GDrive: Checking…', '云端硬盘 · 正在检查…')
				: tr('GDrive: Syncing...', '云端硬盘 · 正在同步…'),
		'syncing',
	);

	let progressNotice = manual
		? new Notice(
			bootstrapSnapshot
				? tr('Updating bootstrap snapshot…', '正在更新冷启动快照…')
				: inspecting
					? tr('Checking Google Drive…', '正在检查 Google Drive…')
					: tr('Syncing with Google Drive...', '正在与 Google Drive 同步…'),
			0,
		)
		: null;

	const hideProgress = () => {
		progressNotice?.hide();
		progressNotice = null;
	};
	signal.addEventListener('abort', hideProgress, { once: true });
	const handleProgress = (p: SyncProgress) => {
		if (signal.aborted) return;
		const label = p.phase === 'executing'
			? tr(`Transferring changes (${p.completed}/${p.total})`, `正在传输（${p.completed}/${p.total}）`)
			: tr(p.detail ?? '', { fetching: '正在获取云端更改', scanning: '正在扫描本地库', planning: '正在规划同步', saving: '正在保存进度' }[p.phase]);
		if (!label) return;
		plugin.setStatus(tr('Drive: ', '云端硬盘 · ') + label, 'syncing');
		progressNotice?.setMessage(label);
	};

	const execute = async (tracking: EditTracking) => {
		const loaded = manual && !resumeAutomatic ? undefined : await plugin.store.load();
		signal.throwIfAborted();
		if (loaded?.pendingMerge && resumeAutomatic) {
			plugin.setStatus(tr('Drive: Review required', '云端硬盘 · 需要检查'), 'idle');
			new Notice(tr('Receive only is still active. Review two-way sync first.', '目前仍为仅接收模式。请先检查双向同步。'));
			return null;
		}
		if (loaded && (!loaded.rootFolderId || !loaded.target?.accountId)) {
			if (resumeAutomatic) new Notice(tr('Run a manual sync to finish setup before resuming.', '恢复前请先手动同步，完成设置。'));
			plugin.setStatus(tr('Drive: Setup required', '云端硬盘 · 待设置'), 'idle');
			return null;
		}
		const context = {
			auth: plugin.auth, signal, app: plugin.app, pluginId: plugin.manifest.id,
			drive: new GoogleDriveClient(plugin.auth, signal, plugin.idPool),
			store: plugin.store, settings: { ...plugin.settings },
		};
		if (resumePath)
			context.settings.pausedPaths = context.settings.pausedPaths.filter(path => path !== resumePath);
		if (bootstrapSnapshot) {
			if (!context.settings.enableBootstrapSnapshot) {
				plugin.setStatus(tr('Drive: Idle', '云端硬盘 · 空闲'), 'idle');
				return null;
			}
			if (!isBootstrapCompressionSupported()) {
				plugin.setStatus(tr('Drive: Idle', '云端硬盘 · 空闲'), 'idle');
				new Notice(tr('Bootstrap snapshot is unavailable in this runtime.', '当前运行环境不支持冷启动快照压缩。'));
				return null;
			}
			const state = await plugin.store.load();
			signal.throwIfAborted();
			if (!state.rootFolderId || !state.target?.accountId) {
				plugin.setStatus(tr('Drive: Setup required', '云端硬盘 · 待设置'), 'idle');
				new Notice(tr('Complete vault setup before updating the bootstrap snapshot.', '请先完成笔记库同步设置，再更新冷启动快照。'));
				return null;
			}
			if (state.pendingMerge) {
				plugin.setStatus(tr('Drive: Review required', '云端硬盘 · 需要检查'), 'idle');
				new Notice(tr('Finish receive-only setup before updating the bootstrap snapshot.', '请先完成仅接收模式的设置，再更新冷启动快照。'));
				return null;
			}
			const accountId = await plugin.auth.getAccountId();
			signal.throwIfAborted();
			if (!matchesTarget(state, syncTarget(context.settings, plugin.app.vault.getName(), accountId))) {
				throw new Error(ROOT_ERROR);
			}
			await requireRoot(context.drive, state.rootFolderId);
			signal.throwIfAborted();
			const published = await publishBootstrapSnapshot({
				app: context.app,
				pluginId: context.pluginId,
				drive: context.drive,
				store: context.store,
				settings: context.settings,
				state,
				check: () => signal.throwIfAborted(),
				force: true,
			});
			signal.throwIfAborted();
			plugin.setStatus(tr('Drive: Idle', '云端硬盘 · 空闲'), 'idle');
			if (published.updated) {
				new Notice(
					tr(
						`Bootstrap snapshot updated (${published.includedCount ?? 0} files).`,
						`冷启动快照已更新（${published.includedCount ?? 0} 个文件）。`,
					),
				);
			} else {
				new Notice(tr('No eligible files to include in the bootstrap snapshot.', '没有可打包进冷启动快照的文件。'));
			}
			return null;
		}
		if (tool) {
			const approved = await approvedTool(context, tool, path => {
				plugin.setStatus(tr('Drive: Review', '云端硬盘 · 检查'), 'idle');
				return confirmRecovery(plugin.app, path, signal);
			});
			if (!approved) return null;
			const check = await showTool(approved, tool, plugin.unloadSignal, selected => {
				void plugin.triggerSync({ manual: true, kind: 'tool', tool: selected });
			});
			signal.throwIfAborted();
			if (check === 'incomplete') plugin.setStatus(tr('Drive: Check incomplete', '云端硬盘 · 检查未完成'), 'error');
			else plugin.setStatus(tr('Drive: Idle', '云端硬盘 · 空闲'), 'idle');
			return null;
		}
		return runSync({
			...context, ...tracking, loaded,
			allowInitial: manual && !resumeAutomatic,
			resumeAutomatic,
			preview,
			resumePath,
			onlyFile,
			forceFullScan: request.kind === undefined && manual && request.forceFullScan,
			onProgress: handleProgress,
			onBootstrapSnapshotDue: workflow.onBootstrapSnapshotDue,
			review: async (data) => {
				hideProgress();
				plugin.setStatus(tr('Drive: Review', '云端硬盘 · 检查'), 'idle');
				const decision = await reviewSync(plugin, data, signal, context.settings, resumeAutomatic);
				if (!decision || signal.aborted) return false;
				progressNotice = new Notice(tr('Verifying approved changes…', '正在核实已确认的更改…'), 0);
				plugin.setStatus(tr('Drive: Verifying…', '云端硬盘 · 正在核实…'), 'syncing');
				return decision;
			},
		});
	};

	try {
		const result = await scheduler.withSync(request, signal, execute);
		signal.throwIfAborted();
		if (!result) return null;
		if (resumeAutomatic && !plugin.settings.automaticPause) new Notice(tr('Automatic sync resumed.', '自动同步已恢复。'));
		if (result.errors.length) {
			const message = failureSummary(result, plugin.settings);
			await plugin.store.saveFailure(message);
			if (signal.aborted) return null;
			redraw();
			const review = result.configConflicts?.[0];
			plugin.setStatus(tr('Drive: ', '云端硬盘 · ') + result.errors.length + tr(' failed', ' 项失败') + (review ? tr(' · Review ', ' · 请检查 ') + preference(review) : ''), 'error');
			if (manual || result.revisionRescueFailures?.length) new Notice(message, 10000);
			return result;
		}
		if (!onlyFile && result.status === 'ok') await plugin.store.saveFailure();
		if (signal.aborted) return null;
		if (manual) redraw();
		if (result.pendingMerge) {
			plugin.setStatus(tr('Drive: Review required', '云端硬盘 · 需要检查'), 'idle');
			if (manual) new Notice(tr(`${receipt(result)} · ${result.skipped} skipped. `, `${receipt(result)} · 跳过 ${result.skipped} 项。`) +
				savedCopies(result, plugin.settings) +
				tr('Automatic sync paused. Select Sync now to retry downloads, view copies or review two-way sync.', '自动同步已暂停。点击“立即同步”可重试下载、查看副本或检查双向同步。'), 10000);
			return result;
		}
		if (onlyFile && result.status === 'ok') {
			plugin.setStatus(tr('Drive: Idle', '云端硬盘 · 空闲'), 'idle');
			const copy = result.conflicts[0];
			new Notice((result.merged?.length ? tr('Note merged · ', '已合并笔记 · ') : tr('File synced · ', '文件已同步 · ')) + onlyFile + (copy ? tr(' · Drive version saved as ', ' · 云端版本已另存为 ') + copy : ''));
		} else showSyncResult(plugin, result, manual);
		return result;
	} catch (err) {
		if (signal.aborted) {
			if (!plugin.unloadSignal.aborted) plugin.setStatus(tr('GDrive: Cancelled', '云端硬盘 · 已取消'), 'idle');
			return null;
		}
		const expired = err instanceof AuthError && err.isFatal;
		const message = failureAdvice(err, expired, !!fileTool);
		const summary = (tool ? tr('Drive action failed. ', '云端操作失败。') : tr('Sync failed. ', '同步失败。')) + message;
		if (tool) plugin.store.log('error', summary);
		else await plugin.store.saveFailure(summary);
		if (signal.aborted) return null;
		redraw();
		plugin.setStatus(tool ? tr('Drive: Check failed', '云端硬盘 · 检查失败') : tr('GDrive: Sync error', '云端硬盘 · 同步错误'), 'error');

		if (expired) {
			if (manual) plugin.openSetup();
			else new Notice(tr('Google Drive sign-in expired. Select sync to reconnect.', 'Google Drive 登录已过期。点击同步重新连接。'), 8000);
		} else if (manual) {
			new Notice(summary, 6000);
		}
		return null;
	} finally {
		signal.removeEventListener('abort', hideProgress);
		hideProgress();
	}
}
