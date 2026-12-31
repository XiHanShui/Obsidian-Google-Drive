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

const CONFIG_SUBDIR_WHITELIST = new Set(['snippets', 'themes']);

const ALWAYS_IGNORED_SEGMENTS = new Set([
	'.git',
	'.trash',
	'.DS_Store',
	'Thumbs.db',
	'desktop.ini',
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
	const customRegexes = options.ignorePatterns.map(globToRegex);

	/**
	 * 判断某个文件/目录路径是否应该纳入同步。
	 * @param kind 'file' 或 'folder'
	 */
	return (rawPath: string, kind: 'file' | 'folder'): boolean => {
		const path = normalizeVaultPath(rawPath);
		if (!path) return false;

		const segments = path.split('/');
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
			if (!options.syncConfigDir) return false;
			if (path === cfg) return kind === 'folder';

			const rel = path.slice(cfg.length + 1);
			const relParts = rel.split('/');
			const first = relParts[0] ?? '';

			if (CONFIG_SUBDIR_WHITELIST.has(first)) {
				return true;
			}

			if (relParts.length === 1 && kind === 'file') {
				return CONFIG_ROOT_WHITELIST.has(first);
			}

			return false;
		}

		return true;
	};
}

export function buildConflictPath(
	originalPath: string,
	deviceLabel: string,
	now: Date = new Date(),
): string {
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
		? ` (conflict ${safeDevice} ${stamp})`
		: ` (conflict ${stamp})`;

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
