import { DEFAULT_SETTINGS, type PluginSettings } from '../types';
import { normalizeVaultPath } from '../utils/path';

export function readSettings(raw: unknown) {
	const saved = raw as (Partial<PluginSettings> & { settingsVersion?: number }) | null;
	const settings = { ...DEFAULT_SETTINGS, ...saved };
	let needsReview = false;

	const paths = settings.pausedPaths;
	const groups = settings.configGroups;
	settings.pausedPaths = Array.isArray(paths) ? paths
		.filter(path => typeof path === 'string')
		.map(normalizeVaultPath)
		.filter(path => !!path && !path.split('/').some(part => part === '.' || part === '..')) : [];
	settings.configGroups = Array.isArray(groups)
		? groups.filter(group => DEFAULT_SETTINGS.configGroups.includes(group)) : [];
	if (!Array.isArray(paths) || paths.length !== settings.pausedPaths.length ||
		!Array.isArray(groups) || groups.length !== settings.configGroups.length) needsReview = true;
	settings.pausedPaths = [...new Set(settings.pausedPaths)];
	settings.configGroups = [...new Set(settings.configGroups)];

	for (const key of ['autoMergeMarkdown', 'syncNotes', 'syncAttachments', 'syncConfigDir'] as const) {
		if (typeof settings[key] !== 'boolean') {
			settings[key] = false;
			needsReview = true;
		}
	}
	if (typeof settings.ignorePatterns !== 'string') {
		settings.ignorePatterns = '';
		needsReview = true;
	}
	for (const key of ['clientId', 'clientSecret', 'refreshToken', 'deviceName', 'remoteFolderName'] as const) {
		if (typeof settings[key] !== 'string') settings[key] = '';
	}
	if (settings.oauthScope !== 'drive' && settings.oauthScope !== 'drive.file') settings.oauthScope = 'drive.file';
	settings.enableBootstrapSnapshot = settings.enableBootstrapSnapshot === true;
	for (const key of ['syncOnStartup', 'syncOnFocus', 'autoSync'] as const)
		settings[key] = saved?.settingsVersion === 2 && settings[key] === true;
	const { pollIntervalMin, autoSyncDelaySec, massDeleteThreshold, automaticPause } = settings;
	if (saved?.settingsVersion !== 2 || !Number.isInteger(pollIntervalMin) || pollIntervalMin < 0 || pollIntervalMin > 120)
		settings.pollIntervalMin = 0;
	if (typeof settings.adaptivePolling !== 'boolean')
		settings.adaptivePolling = DEFAULT_SETTINGS.adaptivePolling;
	if (!Number.isInteger(autoSyncDelaySec) || autoSyncDelaySec < 3 || autoSyncDelaySec > 600)
		settings.autoSyncDelaySec = DEFAULT_SETTINGS.autoSyncDelaySec;
	if (!Number.isInteger(massDeleteThreshold) || massDeleteThreshold < 0)
		settings.massDeleteThreshold = DEFAULT_SETTINGS.massDeleteThreshold;
	if (automaticPause != null && automaticPause !== 'manual' && (!Number.isFinite(automaticPause) || automaticPause <= 0))
		needsReview = true;
	// 排除规则损坏时保留触发偏好，但必须先由用户检查并恢复。
	if (needsReview) settings.automaticPause = 'manual';
	return { settings, needsReview };
}
