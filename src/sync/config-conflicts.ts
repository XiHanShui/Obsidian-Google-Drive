import type { PluginSettings, SyncAction, SyncPlan } from '../types';
import { md5 } from '../utils/md5';
import { summarize } from './effects';
import type { SyncExecutorOptions } from './prepare';
import { baseNameOf } from '../utils/path';

export function preference(path: string) {
	const name = baseNameOf(path).replace(/\.json$/, '').replaceAll('-', ' ');
	return name.charAt(0).toUpperCase() + name.slice(1) + ' · ' + path;
}

export type ConfigChoices = Map<string, 'local' | 'drive'>;

export function resolveConfig(plan: SyncPlan, choices: ConfigChoices): SyncPlan {
	if (!choices.size) return plan;
	const actions = plan.actions.map((a): SyncAction => {
		if (a.kind !== 'conflict' || a.receive || !a.local.isConfig) return a;
		const { path, local, remote } = a;
		switch (choices.get(path)) {
			case 'drive': return { kind: 'download', configResolution: true, path, local, remote, isConfig: true };
			case 'local': return { kind: 'uploadUpdate', configResolution: true, path, local, remote, fileId: remote.id };
			default: return a;
		}
	});
	return { ...plan, actions, summary: summarize(actions, plan.deletePreview, plan.summary.skipped) };
}

function display(content: ArrayBuffer, settings: PluginSettings) {
	let text = new TextDecoder().decode(content);
	if (text.includes('\0')) return 'Binary file · ' + content.byteLength + ' bytes';
	try {
		text = JSON.stringify(JSON.parse(text), (key, value: unknown) =>
			/secret|token|password|authorization|api[_-]?key/i.test(key) ? '••••' : value, 2);
	} catch {
		// CSS 和其他纯文本按原文比较。
	}
	for (const value of [settings.clientSecret, settings.refreshToken]) {
		if (value) text = text.replaceAll(value, '••••');
	}
	return text;
}

export async function compareConfig(options: SyncExecutorOptions, plan: SyncPlan, path: string) {
	const action = plan.actions.find(a => a.kind === 'conflict' && a.path === path);
	if (action?.kind !== 'conflict' || !action.local.isConfig || action.receive || !action.remote.md5)
		throw new Error('Cannot verify configuration.');
	const [local, drive] = await Promise.all([
		options.app.vault.adapter.readBinary(path),
		options.drive.downloadFile(action.remote.id),
	]);
	options.signal?.throwIfAborted();
	if (md5(local) !== action.local.md5 || md5(drive) !== action.remote.md5)
		throw new Error('Configuration changed.');
	return { local: display(local, options.settings), drive: display(drive, options.settings) };
}
