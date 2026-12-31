import type { GoogleAuthManager } from '../drive/auth';
import { type ConfigChoices, compareConfig, resolveConfig } from './config-conflicts';
import type { SyncPlan, SyncState } from '../types';
import { prepareSync, verifyReviewRoot, type Prepared, type SyncContext } from './prepare';
import { requireRoot, ROOT_ERROR, SyncCheckError } from './remote';

export type Tool = { kind: 'health'; mode: 'quick' | 'deep' } | { kind: 'view' | 'recover' | 'open'; path: string };
export type Decision = { config: ConfigChoices } | 'receive' | 'sync' | 'create' | false;
export interface ReviewData {
	compareConfig: (path: string) => ReturnType<typeof compareConfig>;
	plan: SyncPlan;
	receivePlan?: SyncPlan;
	folderName: string;
	accountId: string;
	vaultName: string;
	root: string;
	initial: boolean;
	pendingMerge: boolean;
	remoteCount: number;
	changed: boolean;
	resumePath?: string;
	missingBaseline?: boolean;
}

export interface SyncExecutorOptions extends Omit<SyncContext, 'accountId'> {
	auth: Pick<GoogleAuthManager, 'getAccountId'>;
	loaded?: SyncState;
	resumeAutomatic?: boolean;
	pauseRequested?: () => boolean;
	preview?: boolean;
	review?: (data: ReviewData) => Promise<Decision>;
	onCommitted?: (base: SyncState['base']) => Promise<void> | undefined;
}

function reviewData(p: Prepared, changed: boolean, options: SyncContext): ReviewData {
	return {
		compareConfig: path => compareConfig(options, p.plan, path),
		resumePath: p.resumePath,
		missingBaseline: p.returning.some(path => !p.state.base[path]),
		initial: p.initial, plan: p.plan, receivePlan: p.receivePlan, changed,
		pendingMerge: !!p.state.pendingMerge,
		root: p.state.rootFolderId, folderName: p.checkpoint.folderName ?? p.state.target!.folderName,
		accountId: p.state.target!.accountId, vaultName: p.state.target!.vaultName,
		remoteCount: Object.keys(p.state.remoteNodes).length,
	};
}

// 异步读盘完成顺序可能不同，比较内容时忽略动作排列顺序。
function signature(data: Prepared, decision: Exclude<Decision, false>) {
	const { state, snapshot } = data;
	const plan = decision === 'receive' ? data.receivePlan :
		typeof decision === 'object' ? resolveConfig(data.plan, decision.config) : data.plan;
	if (!plan) throw new Error('Preview downloads again.');
	// 合并目录操作后，动作本身不再携带各子项的版本。
	const versions: string[] = [];
	const capture = (source: string, local = source) => {
		const path = source.replace(/\/$/, '');
		const base = state.base[path];
		versions.push(JSON.stringify([path, base && state.remoteNodes[base.id], snapshot.files[local]]));
	};
	for (const path of [...plan.deletePreview.local, ...plan.deletePreview.remote]) capture(path);
	for (const action of plan.actions) {
		if ('remote' in action) {
			const { id } = action.remote;
			versions.push(JSON.stringify([id, state.remoteNodes[id]?.version]));
		}
		if (action.kind === 'remoteMove') capture(action.fromPath, action.toPath);
		if (action.kind !== 'renameFolder') continue;
		const { fromPath, toPath, onDrive, descendants } = action;
		for (const path of [fromPath, ...descendants]) {
			capture(path, onDrive ? toPath + path.slice(fromPath.length) : path);
		}
	}
	return JSON.stringify([
		typeof decision === 'object' ? 'sync' : decision, versions.sort(), data.targetFile?.nodes,
		state.rootFolderId, state.revision, state.target, state.pendingMerge, data.checkpoint.folderName,
		plan.actions.map(a => JSON.stringify(a)).sort(), plan.deletePreview,
		plan.summary.skipped,
	]);
}

async function recheckAccount(auth: SyncExecutorOptions['auth'], accountId: string) {
	if (await auth.getAccountId(true) !== accountId)
		throw new Error('Google account changed. Preview again.');
}

export async function approvedTool(
	{ auth, ...context }: SyncExecutorOptions, tool: Tool, confirmRecovery: (path: string) => Promise<boolean>,
) {
	const accountId = await auth.getAccountId(true);
	context.signal?.throwIfAborted();
	if (context.settings.automaticPause && tool.kind === 'recover') {
		if (!await confirmRecovery(tool.path)) return;
		context.signal?.throwIfAborted();
		await recheckAccount(auth, accountId);
		context.signal?.throwIfAborted();
	}
	return { ...context, accountId };
}

function hasChanges(plan: SyncPlan) {
	return plan.actions.some(a => a.kind !== 'converge' && a.kind !== 'convergeFolder' && a.kind !== 'pruneBase');
}

function requiresReview(current: Prepared, request: SyncExecutorOptions) {
	if (current.initial || current.state.pendingMerge || current.returning.length || request.forceFullScan) return true;
	if (request.resumeAutomatic) return hasChanges(current.plan);
	if (request.preview || request.settings.automaticPause || request.resumePath) return true;
	const { local, remote } = current.plan.deletePreview;
	const limit = request.settings.massDeleteThreshold;
	return (limit > 0 && local.length + remote.length >= limit) ||
		local.some(p => p.endsWith('/')) || remote.some(p => p.endsWith('/'));
}

export async function approvedSync(request: SyncExecutorOptions) {
	const { auth, drive, review, signal } = request;
	const saved = request.loaded ?? await request.store.load();
	if (saved.pendingMerge && !request.allowInitial) return 'paused' as const;
	const fresh = !!request.onlyFile || !!request.resumeAutomatic;
	const accountId = await auth.getAccountId(fresh);
	signal?.throwIfAborted();
	const options = { ...request, accountId };
	const copyDate = new Date();
	let current = await prepareSync(options, saved, copyDate);
	if (options.pauseRequested?.()) return;
	if (request.resumeAutomatic) await verifyReviewRoot(drive, current);
	if (!requiresReview(current, request)) {
		// 空闲增量只查游标。直接执行的写入也要验证当前账号。
		if (!fresh && hasChanges(current.plan)) await recheckAccount(auth, accountId);
		if (options.pauseRequested?.()) return;
		return current;
	}
	if (!review) return;
	await verifyReviewRoot(drive, current);
	let changed = false;
	for (;;) {
		signal?.throwIfAborted();
		const decision = await review(reviewData(current, changed, options));
		signal?.throwIfAborted();
		if (!decision) return;
		await recheckAccount(auth, accountId);
		signal?.throwIfAborted();
		const before = signature(current, decision);
		const reviewedRoot = current.state.rootFolderId;
		const latest = await options.store.load();
		if (latest.rootFolderId !== (current.initial ? '' : reviewedRoot)) throw new SyncCheckError(ROOT_ERROR);
		current = await prepareSync(options, latest, copyDate, current.plan);
		if (reviewedRoot && !current.state.rootFolderId) throw new SyncCheckError(ROOT_ERROR);
		await verifyReviewRoot(drive, current);
		signal?.throwIfAborted();
		if (options.pauseRequested?.()) return;
		if (before !== signature(current, decision)) {
			changed = true;
			continue;
		}
		const { state, checkpoint, initial } = current;
		if (!state.rootFolderId) {
			if (!initial || decision !== 'create') throw new Error('Choose an existing Drive folder.');
			state.rootFolderId = await drive.createRootFolder(state.target!.folderName);
			await requireRoot(drive, state.rootFolderId);
			checkpoint.token = await drive.getStartPageToken();
			if (!checkpoint.token) throw new Error('Missing Drive checkpoint.');
			checkpoint.verified = true;
		} else if (decision === 'create') {
			throw new Error('The sync target changed. Preview again.');
		}
		if (decision === 'receive') {
			if (!current.receivePlan) throw new Error('Preview downloads again.');
			state.pendingMerge = true;
			checkpoint.dirty = true;
			state.receiptPaths = [...new Set([
				...(state.receiptPaths ?? []), ...Object.keys(current.snapshot.files), ...Object.keys(current.snapshot.folders),
			])].filter(path => !state.base[path]);
			current.plan = current.receivePlan;
		} else if (state.pendingMerge) {
			delete state.pendingMerge;
			delete state.receiptPaths;
			checkpoint.dirty = true;
		}
		if (typeof decision === 'object') current.plan = resolveConfig(current.plan, decision.config);
		return current;
	}
}
