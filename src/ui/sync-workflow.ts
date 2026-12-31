import { Notice } from 'obsidian';
import type GDriveVaultSyncPlugin from '../main';
import { AuthError } from '../drive/auth';
import { GoogleDriveClient } from '../drive/client';
import { preference } from '../sync/config-conflicts';
import { runSync } from '../sync/executor';
import type { SyncScheduler } from '../sync/scheduler';
import type { SyncProgress, SyncResult } from '../types';
import { showTool, type Tool } from './file-tools';
import { confirmRecovery } from './pause-modal';
import { failureAdvice, failureSummary, receipt, savedCopies, showSyncResult } from './receipt';
import { reviewSync } from './review-modal';

export type SyncRequest =
	| { manual: false; kind?: undefined }
	| { manual: true; kind?: undefined; preview?: boolean; forceFullScan?: boolean }
	| { manual: true; kind: 'resume' }
	| { manual: true; kind: 'resume-path' | 'file'; path: string }
	| { manual: true; kind: 'tool'; tool: Tool };

interface WorkflowContext {
	plugin: GDriveVaultSyncPlugin;
	scheduler?: SyncScheduler;
	signal: AbortSignal;
	redraw: () => void;
	persistPause: (value: 'manual' | null) => Promise<void>;
}

export async function runWorkflow(request: SyncRequest, workflow: WorkflowContext): Promise<SyncResult | null> {
	const { plugin, scheduler, signal, redraw, persistPause } = workflow;
	const { manual, kind } = request;
	const tool = kind === 'tool' ? request.tool : undefined;
	const onlyFile = kind === 'file' ? request.path : undefined;
	const resumeAutomatic = kind === 'resume';
	const resumePath = kind === 'resume-path' ? request.path : undefined;
	const dirtyPaths = tool || onlyFile ? undefined : scheduler?.begin();
	const paused = !!plugin.settings.automaticPause;
	const preview = paused || !!resumePath || (request.kind === undefined && request.manual && request.preview);
	const inspecting = tool || preview;
	const fileTool = !!onlyFile || (tool && tool.kind !== 'health');
	let closedPreview = false;
	plugin.setStatus(inspecting ? 'GDrive: Checking…' : 'GDrive: Syncing...', 'syncing');

	let progressNotice = manual ? new Notice(inspecting ? 'Checking Google Drive…' : 'Syncing with Google Drive...', 0) : null;

	const hideProgress = () => {
		progressNotice?.hide();
		progressNotice = null;
	};
	signal.addEventListener('abort', hideProgress, { once: true });
	const handleProgress = (p: SyncProgress) => {
		if (signal.aborted) return;
		const label = p.phase === 'executing'
			? `Transferring changes (${p.completed}/${p.total})` : p.detail;
		if (!label) return;
		plugin.setStatus('Drive: ' + label, 'syncing');
		progressNotice?.setMessage(label);
	};

	try {
		if (resumeAutomatic && typeof plugin.settings.automaticPause === 'number') {
			// 先把到期转为手动暂停，关闭预览或重启都不再触发。
			plugin.settings.automaticPause = 'manual';
			scheduler?.refresh();
			await persistPause('manual');
		}
		const loaded = manual && !resumeAutomatic ? undefined : await plugin.store.load();
		signal.throwIfAborted();
		if (loaded?.pendingMerge && resumeAutomatic) {
			plugin.setStatus('Drive: Review required', 'idle');
			new Notice('Receive only is still active. Review two-way sync first.');
			return null;
		}
		if (loaded && (!loaded.rootFolderId || !loaded.target?.accountId)) {
			if (resumeAutomatic) new Notice('Run a manual sync to finish setup before resuming.');
			plugin.setStatus('Drive: Setup required', 'idle');
			return null;
		}
		const accountId = await plugin.auth.getAccountId(!!tool || !!onlyFile || resumeAutomatic);
		signal.throwIfAborted();
		const context = {
			accountId, signal, app: plugin.app, pluginId: plugin.manifest.id,
			drive: new GoogleDriveClient(plugin.auth, signal),
			store: plugin.store, settings: { ...plugin.settings },
		};
		if (resumePath)
			context.settings.pausedPaths = context.settings.pausedPaths.filter(path => path !== resumePath);
		if (tool) {
			if (plugin.settings.automaticPause && tool.kind === 'recover') {
				plugin.setStatus('Drive: Review', 'idle');
				if (!await confirmRecovery(plugin.app, tool.path, signal)) return null;
				signal.throwIfAborted();
				if (await plugin.auth.getAccountId(true) !== accountId) throw new Error('Google account changed. Review again.');
			}
			const check = await showTool(context, tool, plugin.unloadSignal);
			signal.throwIfAborted();
			if (check === 'incomplete') plugin.setStatus('Drive: Check incomplete', 'error');
			else plugin.setStatus('Drive: Idle', 'idle');
			return null;
		}
		const result = await runSync({
			...context, dirtyPaths, loaded,
			reviewChanges: () => scheduler?.reviewChanges() ?? null,
			allowInitial: manual && !resumeAutomatic,
			resumeAutomatic,
			pauseRequested: () => !paused && !!plugin.settings.automaticPause,
			preview,
			resumePath,
			onlyFile,
			onCommitted: (base) => scheduler?.reconcile(base),
			forceFullScan: request.kind === undefined && manual && request.forceFullScan,
			onProgress: handleProgress,
			review: async (data) => {
				hideProgress();
				plugin.setStatus('Drive: Review', 'idle');
				const decision = await reviewSync(plugin, data, signal, context.settings, resumeAutomatic);
				closedPreview = !decision;
				if (!decision || signal.aborted) return false;
				progressNotice = new Notice('Verifying approved changes…', 0);
				plugin.setStatus('Drive: Verifying…', 'syncing');
				if (await plugin.auth.getAccountId(true) !== accountId)
					throw new Error('Google account changed. Preview again.');
				return decision;
			},
		});

		signal.throwIfAborted();
		if (resumeAutomatic && result.status === 'ok' && !result.pendingMerge) {
			await persistPause(null);
			signal.throwIfAborted();
			scheduler?.refresh();
			new Notice('Automatic sync resumed.');
		}
		if (result.errors.length) {
			const message = failureSummary(result, plugin.settings);
			await plugin.store.saveFailure(message);
			if (signal.aborted) return null;
			redraw();
			const review = result.configConflicts?.[0];
			plugin.setStatus('Drive: ' + result.errors.length + ' failed' + (review ? ' · Review ' + preference(review) : ''), 'error');
			if (manual) new Notice(message, 10000);
			return result;
		}
		if (!onlyFile && result.status === 'ok') await plugin.store.saveFailure();
		if (signal.aborted) return null;
		if (manual) redraw();
		if (result.pendingMerge) {
			plugin.setStatus('Drive: Review required', 'idle');
			if (manual) new Notice(`${receipt(result)} · ${result.skipped} skipped. ` +
				savedCopies(result, plugin.settings) +
				'Automatic sync paused. Select Sync now to retry downloads, view copies or review two-way sync.', 10000);
			return result;
		}
		if (onlyFile && result.status === 'ok') {
			plugin.setStatus('Drive: Idle', 'idle');
			const copy = result.conflicts[0];
			new Notice('File synced · ' + onlyFile + (copy ? ' · Drive version saved as ' + copy : ''));
		} else showSyncResult(plugin, result, manual);
		return result;
	} catch (err) {
		if (signal.aborted) {
			if (!plugin.unloadSignal.aborted) plugin.setStatus('GDrive: Cancelled', 'idle');
			return null;
		}
		const expired = err instanceof AuthError && err.isFatal;
		const message = failureAdvice(err, expired, !!fileTool);
		const summary = (tool ? 'Drive action failed. ' : 'Sync failed. ') + message;
		if (tool) plugin.store.log('error', summary);
		else await plugin.store.saveFailure(summary);
		if (signal.aborted) return null;
		redraw();
		plugin.setStatus(tool ? 'Drive: Check failed' : 'GDrive: Sync error', 'error');

		if (expired) {
			if (manual) plugin.openSetup();
			else new Notice('Google Drive sign-in expired. Select sync to reconnect.', 8000);
		} else if (manual) {
			new Notice(summary, 6000);
		}
		return null;
	} finally {
		signal.removeEventListener('abort', hideProgress);
		hideProgress();
		if (!plugin.unloadSignal.aborted) scheduler?.finish(!signal.aborted, closedPreview);
	}
}
