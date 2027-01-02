import type { GoogleAuthManager } from '../drive/auth';
import { type ConfigChoices, compareConfig, resolveConfig } from './config-conflicts';
import type { SyncAction, SyncPlan, SyncState } from '../types';
import { prepareSync, verifyReviewRoot, type Prepared, type SyncContext } from './prepare';
import type { localFiles } from './local';
import { applyReceiptChoice } from './receive-only';
import { requireRoot, ROOT_ERROR, SyncCheckError } from './remote';

export type Tool = { kind: 'history'; path: string; id?: string; token?: string } |
	{ kind: 'restore'; path: string; id: string; revision: import('../drive/client').DriveRevision } |
	{ kind: 'health'; mode: 'quick' | 'deep' } | { kind: 'view' | 'recover' | 'open'; path: string };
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
	onBootstrapSnapshotDue?: (hadVaultChanges: boolean) => void;
}

async function reviewChoice(
	p: Prepared, changed: boolean, options: SyncContext, review: NonNullable<SyncExecutorOptions['review']>,
): Promise<Decision> {
	// 每轮只接受本次已核对内容的配置选择，重新预览后旧选择失效。
	const compared = new Set<string>();
	const decision = await review({
		compareConfig: async path => {
			compared.delete(path);
			const versions = await compareConfig(options, p.plan, path);
			compared.add(path);
			return versions;
		},
		resumePath: p.resumePath,
		missingBaseline: p.returning.some(path => !p.state.base[path]),
		initial: p.initial, plan: p.plan, receivePlan: p.receivePlan, changed,
		pendingMerge: !!p.state.pendingMerge,
		root: p.state.rootFolderId, folderName: p.checkpoint.folderName ?? p.state.target!.folderName,
		accountId: p.state.target!.accountId, vaultName: p.state.target!.vaultName,
		remoteCount: Object.keys(p.state.remoteNodes).length,
	});
	if (typeof decision !== 'object') return decision;
	return { config: new Map([...decision.config].filter(([path]) => compared.has(path))) };
}

// 异步读盘完成顺序可能不同，比较内容时忽略动作排列顺序。
function reviewEffects(data: Prepared, decision: Exclude<Decision, false>) {
	const { state, snapshot, checkpoint } = data;
	const trashed = 'trashed' in checkpoint ? checkpoint.trashed : undefined;
	const plan = decision === 'receive' ? data.receivePlan :
		typeof decision === 'object' ? resolveConfig(data.plan, decision.config) : data.plan;
	if (!plan) throw new Error('Preview downloads again.');
	// 合并目录操作后，动作本身不再携带各子项的版本。
	const paths = new Set<string>();
	const versions: string[] = [];
	const capture = (source: string, local = source) => {
		const path = source.replace(/\/$/, '');
		const localPath = local.replace(/\/$/, '');
		paths.add(localPath);
		const base = state.base[path];
		const node = trashed?.get(path) ?? (base && state.remoteNodes[base.id]);
		versions.push(JSON.stringify([path, node, snapshot.files[localPath] ?? snapshot.folders[localPath]]));
	};
	for (const path of [...plan.deletePreview.local, ...plan.deletePreview.remote]) capture(path);
	for (const action of plan.actions) {
		if ('path' in action) paths.add(action.path);
		else {
			paths.add(action.fromPath);
			paths.add(action.toPath);
		}
		if ('remote' in action) {
			const { id } = action.remote;
			versions.push(JSON.stringify([id, state.remoteNodes[id]?.version]));
		}
		if (action.kind === 'conflict' && action.copyPath) {
			paths.add(action.copyPath);
			if (action.copyId) versions.push(JSON.stringify([action.copyId, state.remoteNodes[action.copyId]?.version]));
		}
		if (action.kind === 'remoteMove') capture(action.fromPath, action.toPath);
		if (action.kind !== 'renameFolder') continue;
		const { fromPath, toPath, onDrive, descendants } = action;
		for (const path of [fromPath, ...descendants]) {
			capture(path, onDrive ? toPath + path.slice(fromPath.length) : path);
		}
	}
	const signature = JSON.stringify([
		typeof decision === 'object' ? 'sync' : decision, versions.sort(),
		state.rootFolderId, state.revision, state.target, state.pendingMerge, data.checkpoint.folderName,
		plan.actions.map(a => JSON.stringify(a)).sort(), plan.deletePreview,
		plan.summary.skipped,
	]);
	return { signature, paths, plan };
}

async function recheckAccount(auth: SyncExecutorOptions['auth'], accountId: string) {
	if (await auth.getAccountId() !== accountId)
		throw new Error('Google account changed. Preview again.');
}

export async function approvedTool(
	{ auth, ...context }: SyncExecutorOptions, tool: Tool, confirmRecovery: (path: string) => Promise<boolean>,
) {
	const accountId = await auth.getAccountId(true);
	context.signal?.throwIfAborted();
	if (context.settings.automaticPause && (tool.kind === 'recover' || tool.kind === 'restore')) {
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

export function deletionApproval({ plan, checkpoint, state }: Prepared, drive: SyncContext['drive']) {
	const { local, remote } = plan.deletePreview;
	if (!local.length && !remote.length) return;
	const trashed = 'trashed' in checkpoint ? checkpoint.trashed : undefined;
	async function verifyLocalDeletion(path: string, emptyDir: boolean) {
		const expected = trashed?.get(path);
		if (!expected) {
			// 移入库内其他路径的项目仍可见，只清理已完成移动的旧路径。
			const base = state.base[path];
			if (!base && emptyDir) return;
			const moved = base && state.remoteNodes[base.id];
			if (!moved) throw new Error('Missing Drive deletion evidence: ' + path);
			await drive.requireUnchanged(moved);
			return;
		}
		const actual = await drive.getNode(expected.id);
		if (!actual.trashed || actual.id !== expected.id || actual.name !== expected.name ||
			actual.type !== expected.type || (expected.version && expected.version !== actual.version) ||
			(expected.parentId && expected.parentId !== actual.parentId) ||
			(expected.modifiedTime && expected.modifiedTime !== actual.modifiedTime) ||
			(expected.md5 && expected.md5 !== actual.md5))
			throw new Error('Drive trash changed during sync: ' + path);
	}
	return {
		remote: new Set(remote),
		async removeLocal(
			action: Extract<SyncAction, { kind: 'localTrash' | 'localRemoveEmptyDir' }>,
			files: ReturnType<typeof localFiles>,
		) {
			const { path, isConfig } = action;
			await verifyLocalDeletion(path, action.kind === 'localRemoveEmptyDir');
			if (action.kind === 'localTrash') {
				await files.trashLocalPath(path, isConfig);
				delete state.base[path];
				return true;
			}
			const outcome = await files.removeLocalEmptyDir(path, isConfig);
			if (outcome !== 'protected') delete state.base[path];
			return outcome === 'removed';
		},
	};
}

export async function approvedSync(request: SyncExecutorOptions) {
	const { auth, drive, review, signal } = request;
	const saved = request.loaded ?? await request.store.load();
	if (saved.pendingMerge && !request.allowInitial) return 'paused' as const;
	const accountId = await auth.getAccountId();
	signal?.throwIfAborted();
	const options = {
		...request, accountId,
		folderRename: request.preview || request.resumeAutomatic || request.settings.automaticPause ? undefined : request.folderRename,
		canShortCircuitIdle: request.preview || request.resumeAutomatic || request.settings.automaticPause ? false : request.canShortCircuitIdle,
	};
	const copyDate = new Date();
	let current = await prepareSync(options, saved, copyDate);
	if (options.pauseRequested?.()) return;
	if (request.resumeAutomatic) await verifyReviewRoot(drive, current);
	if (!requiresReview(current, request)) {
		if (hasChanges(current.plan)) await recheckAccount(auth, accountId);
		if (options.pauseRequested?.()) return;
		return { ...current, direct: true };
	}
	if (!review) return;
	await verifyReviewRoot(drive, current);
	let changed = false;
	for (;;) {
		signal?.throwIfAborted();
		const decision = await reviewChoice(current, changed, options, review);
		signal?.throwIfAborted();
		if (!decision) return;
		await recheckAccount(auth, accountId);
		signal?.throwIfAborted();
		const before = reviewEffects(current, decision);
		const reviewedRoot = current.state.rootFolderId;
		const latest = await options.store.load();
		if (latest.rootFolderId !== (current.initial ? '' : reviewedRoot)) throw new SyncCheckError(ROOT_ERROR);
		current = await prepareSync(options, latest, copyDate, before.paths);
		if (reviewedRoot && !current.state.rootFolderId) throw new SyncCheckError(ROOT_ERROR);
		await verifyReviewRoot(drive, current);
		await recheckAccount(auth, accountId);
		signal?.throwIfAborted();
		if (options.pauseRequested?.()) return;
		const after = reviewEffects(current, decision);
		if (before.signature !== after.signature) {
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
		applyReceiptChoice(current, decision === 'receive');
		if (typeof decision === 'object') current.plan = after.plan;
		return current;
	}
}
