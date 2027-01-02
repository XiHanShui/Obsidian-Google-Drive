import { describe, expect, it } from 'vitest';
import {
	ancestorDirsOf,
	BOOTSTRAP_SNAPSHOT_NAME,
	buildConflictPath,
	createPathFilter,
	normalizeVaultPath,
	parseIgnorePatterns,
} from '../src/utils/path';

describe('path utilities', () => {
	it('normalizes separators and Unicode NFD to NFC', () => {
		const nfd = 'Cafe\u0301/no\u0308te.md';
		expect(normalizeVaultPath(`/${nfd}\\`)).toBe(
			'Café/nöte.md'.normalize('NFC'),
		);
		expect(ancestorDirsOf('a/b/c/note.md')).toEqual(['a', 'a/b', 'a/b/c']);
	});

	it('builds conflict paths preserving directory and extension', () => {
		const fixedDate = new Date(2026, 11, 31, 13, 5, 9);
		expect(buildConflictPath('notes/daily.md', 'MacBook Pro', fixedDate)).toBe(
			'notes/daily (conflict MacBook-Pro 2026-12-31 13-05-09).md',
		);
		expect(buildConflictPath('README', '', fixedDate)).toBe(
			'README (conflict 2026-12-31 13-05-09)',
		);
	});

	it('excludes .obsidian by default and enforces strict whitelist when enabled', () => {
		const filterOff = createPathFilter({
			configDir: '.obsidian',
			pluginId: 'gdrive-vault-sync-xhs',
			syncConfigDir: false,
			ignorePatterns: parseIgnorePatterns('private/**\n*.tmp\n# comment'),
		});

		expect(filterOff('notes/a.md', 'file')).toBe(true);
		expect(filterOff('.obsidian/app.json', 'file')).toBe(false);
		expect(filterOff('private/secret.md', 'file')).toBe(false);
		expect(filterOff('draft.tmp', 'file')).toBe(false);
		expect(filterOff('.git/HEAD', 'file')).toBe(false);

		const filterOn = createPathFilter({
			configDir: '.obsidian',
			pluginId: 'gdrive-vault-sync-xhs',
			syncConfigDir: true,
			ignorePatterns: [],
		});

		expect(filterOn('.obsidian/app.json', 'file')).toBe(true);
		expect(filterOn('.obsidian/workspace.json', 'file')).toBe(false);
		expect(filterOn('.obsidian/workspace-mobile.json', 'file')).toBe(false);
		expect(filterOn('.obsidian/graph.json', 'file')).toBe(false);
		expect(filterOn('.obsidian/snippets/custom.css', 'file')).toBe(true);
		for (const file of ['data.json', 'main.js', 'manifest.json']) {
			expect(filterOn('.obsidian/plugins/other-plugin/' + file, 'file')).toBe(false);
		}
		// 硬编码保护：本插件自身目录在任何情况下都不允许同步
		expect(
			filterOn('.obsidian/plugins/gdrive-vault-sync-xhs/data.json', 'file'),
		).toBe(false);
		expect(
			filterOn('.obsidian/plugins/gdrive-vault-sync-xhs/local-state.json', 'file'),
		).toBe(false);
		expect(
			filterOn('.obsidian/plugins/gdrive-vault-sync-xhs', 'folder'),
		).toBe(false);

		// 隐藏冷启动快照文件绝不纳入本地库同步
		expect(BOOTSTRAP_SNAPSHOT_NAME).toBe('.gdrive-sync-bootstrap.v1.gz');
		expect(filterOff(BOOTSTRAP_SNAPSHOT_NAME, 'file')).toBe(false);
		expect(filterOn(BOOTSTRAP_SNAPSHOT_NAME, 'file')).toBe(false);
		expect(filterOn(`sub/${BOOTSTRAP_SNAPSHOT_NAME}`, 'file')).toBe(false);
	});
});
