import type { ConfigGroup, PluginSettings } from '../types';

/**
 * Cross-platform path normalization (NFC), filtering, and naming helpers.
 */

const CONFIG_ROOT_WHITELIST = new Set([
	'app.json',
	'appearance.json',
	'core-plugins.json',
	'core-plugins-migration.json',
	'hotkeys.json',
	'types.json',
	'bookmarks.json',
	'templates.json',
	'daily-notes.json',
	'backlink.json',
	'page-preview.json',
	'starred.json',
]);

export const RECOVERY_DIR = 'GDrive recovery';
export const BOOTSTRAP_SNAPSHOT_NAME = '.gdrive-sync-bootstrap.v1.gz';

export function syncFilter(configDir: string, pluginId: string, settings: PluginSettings) {
	return createPathFilter({
		configDir, pluginId,
		syncConfigDir: settings.syncConfigDir,
		configGroups: settings.configGroups,
		syncNotes: settings.syncNotes,
		syncAttachments: settings.syncAttachments,
		pausedPaths: settings.pausedPaths,
		ignorePatterns: parseIgnorePatterns(settings.ignorePatterns),
	});
}

const recoveryName = RECOVERY_DIR.toLowerCase();

const ALWAYS_IGNORED_SEGMENTS = new Set([
	'.git',
	'.trash',
	'.DS_Store',
	'Thumbs.db',
	'desktop.ini',
	BOOTSTRAP_SNAPSHOT_NAME,
]);

export function normalizeVaultPath(rawPath: string): string {
	return rawPath
		.replaceAll('\\', '/')
		.replace(/^\/+|\/+$/g, '')
		.replace(/\/+/g, '/')
		.normalize('NFC');
}

export function parentPathOf(path: string): string {
	const normalized = normalizeVaultPath(path);
	const idx = normalized.lastIndexOf('/');
	return idx === -1 ? '' : normalized.slice(0, idx);
}

export function baseNameOf(path: string): string {
	const normalized = normalizeVaultPath(path);
	const idx = normalized.lastIndexOf('/');
	return idx === -1 ? normalized : normalized.slice(idx + 1);
}

export function pathDepth(path: string): number {
	const normalized = normalizeVaultPath(path);
	if (!normalized) return 0;
	return normalized.split('/').length;
}

export function ancestorDirsOf(path: string): string[] {
	const normalized = normalizeVaultPath(path);
	const parts = normalized.split('/');
	const dirs: string[] = [];
	for (let i = 1; i < parts.length; i++) {
		dirs.push(parts.slice(0, i).join('/'));
	}
	return dirs;
}

export function isConfigPath(path: string, configDir: string): boolean {
	const norm = normalizeVaultPath(path);
	const cfg = normalizeVaultPath(configDir);
	return norm === cfg || norm.startsWith(`${cfg}/`);
}

export interface PathFilterOptions {
	configDir: string;
	pluginId: string;
	syncConfigDir: boolean;
	ignorePatterns: string[];
	configGroups?: ConfigGroup[];
	syncNotes?: boolean;
	syncAttachments?: boolean;
	pausedPaths?: string[];
}

export function parseIgnorePatterns(raw: string): string[] {
	return raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith('#'));
}

function globToRegex(pattern: string): RegExp {
	const normalized = normalizeVaultPath(pattern);
	const escaped = normalized
		.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		.replace(/\*\*/g, '__DOUBLE_STAR__')
		.replace(/\*/g, '[^/]*')
		.replace(/__DOUBLE_STAR__/g, '.*');
	return new RegExp(`^${escaped}(?:/.*)?$`);
}

export function createPathFilter(options: PathFilterOptions) {
	const cfg = normalizeVaultPath(options.configDir);
	const selfPluginPrefix = `${cfg}/plugins/${options.pluginId}`;
	const paused = new Set(options.pausedPaths?.map(normalizeVaultPath));
	const enabled = (key: ConfigGroup) => !options.configGroups || options.configGroups.includes(key);
	const customRegexes = options.ignorePatterns.map(globToRegex);

	/**
	 * 判断某个文件/目录路径是否应该纳入同步。
	 * @param kind 'file' 或 'folder'
	 */
	return (rawPath: string, kind: 'file' | 'folder'): boolean => {
		const path = normalizeVaultPath(rawPath);
		if (!path || paused.has(path)) return false;

		const segments = path.split('/');
		if (segments[0]?.toLowerCase() === recoveryName) return false;
		if (segments.some((seg) => seg === '.' || seg === '..' || ALWAYS_IGNORED_SEGMENTS.has(seg))) {
			return false;
		}

		// 任何时候都硬编码排除本插件自身目录（保护凭据和本地同步状态绝不被上传或覆盖）
		if (path === selfPluginPrefix || path.startsWith(`${selfPluginPrefix}/`)) {
			return false;
		}

		if (customRegexes.some((re) => re.test(path))) {
			return false;
		}

		if (path.toLowerCase().startsWith(cfg.toLowerCase() + '/') && !path.startsWith(cfg + '/')) return false;
		if (path === cfg || path.startsWith(`${cfg}/`)) {
			if (!options.syncConfigDir || options.configGroups?.length === 0) return false;
			if (path === cfg) return kind === 'folder';

			const rel = path.slice(cfg.length + 1);
			const relParts = rel.split('/');
			const first = relParts[0] ?? '';

			if (first === 'snippets' || first === 'themes') return enabled(first);

			if (relParts.length === 1 && kind === 'file') {
				if (!CONFIG_ROOT_WHITELIST.has(first)) return false;
				if (first === 'hotkeys.json') return enabled('hotkeys');
				if (first === 'bookmarks.json' || first === 'starred.json') return enabled('bookmarks');
				if (first === 'appearance.json') return enabled('appearance');
				return enabled('preferences');
			}

			return false;
		}

		if (kind === 'folder') return options.syncNotes !== false || options.syncAttachments !== false;
		return path.toLowerCase().endsWith('.md') ? options.syncNotes !== false : options.syncAttachments !== false;
	};
}

export function buildConflictPath(
	originalPath: string,
	deviceLabel: string,
	now: Date = new Date(),
): string {
	return copyPath(originalPath, 'conflict', deviceLabel, now);
}

export function recoveryPath(originalPath: string, date = new Date()) {
	return RECOVERY_DIR + '/' + copyPath(baseNameOf(originalPath), 'Drive', '', date);
}

export function beforeMergePath(path: string) {
	return RECOVERY_DIR + '/' + copyPath(baseNameOf(path), 'before merge', '', new Date());
}

export function numberedRecoveryPath(preferred: string, number: number) {
	return RECOVERY_DIR + '/' + number + '-' + baseNameOf(preferred);
}

function copyPath(originalPath: string, label: string, deviceLabel: string, now: Date) {
	const normalized = normalizeVaultPath(originalPath);
	const dir = parentPathOf(normalized);
	const name = baseNameOf(normalized);

	const pad = (n: number) => String(n).padStart(2, '0');
	const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
	const safeDevice = deviceLabel
		.trim()
		.replace(/[^a-zA-Z0-9_-]+/g, '-')
		.slice(0, 24);
	const suffix = safeDevice
		? ` (${label} ${safeDevice} ${stamp})`
		: ` (${label} ${stamp})`;

	const dotIdx = name.lastIndexOf('.');
	const conflictName =
		dotIdx > 0
			? `${name.slice(0, dotIdx)}${suffix}${name.slice(dotIdx)}`
			: `${name}${suffix}`;

	return dir ? `${dir}/${conflictName}` : conflictName;
}

export function inferMimeType(path: string): string {
	const lower = path.toLowerCase();
	if (lower.endsWith('.md')) return 'text/markdown';
	if (lower.endsWith('.json')) return 'application/json';
	if (lower.endsWith('.css')) return 'text/css';
	if (lower.endsWith('.js')) return 'application/javascript';
	if (lower.endsWith('.txt')) return 'text/plain';
	if (lower.endsWith('.png')) return 'image/png';
	if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
	if (lower.endsWith('.gif')) return 'image/gif';
	if (lower.endsWith('.webp')) return 'image/webp';
	if (lower.endsWith('.svg')) return 'image/svg+xml';
	if (lower.endsWith('.pdf')) return 'application/pdf';
	if (lower.endsWith('.canvas')) return 'application/json';
	return 'application/octet-stream';
}
