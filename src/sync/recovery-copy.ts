import type { App } from 'obsidian';
import { RECOVERY_DIR, recoveryPath, numberedRecoveryPath } from '../utils/path';

export async function writeRecoveryCopy(
	app: App, source: string, data: ArrayBuffer, check: () => void, approvedPath?: string,
) {
	const { vault } = app;
	if (vault.configDir.toLowerCase() === RECOVERY_DIR.toLowerCase())
		throw new Error('The recovery destination is the configuration directory.');
	check();
	if (!await vault.adapter.exists(RECOVERY_DIR)) {
		check();
		await vault.createFolder(RECOVERY_DIR);
	}
	const preferred = approvedPath ?? recoveryPath(source);
	let path = preferred;
	for (let n = 2; await vault.adapter.exists(path); n++) {
		check();
		if (approvedPath) throw new Error('Recovery destination changed. Preview again.');
		path = numberedRecoveryPath(preferred, n);
	}
	check();
	await vault.createBinary(path, data);
	return path;
}
