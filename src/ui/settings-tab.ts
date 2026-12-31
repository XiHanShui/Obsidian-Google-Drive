import { preference } from '../sync/config-conflicts';
import {
	requireApiVersion,
	App,
	PluginSettingTab,
	Setting,
	type SettingDefinitionRender,
} from 'obsidian';
import type GDriveVaultSyncPlugin from '../main';
import type { ConfigGroup } from '../types';
import { pauseLabel } from './pause-modal';
import { matchesTarget } from '../sync/remote';
import { folderLink, scheduleSummary } from './review-modal';
import { CredentialTransferModal, SyncLogModal } from './modals';

type Page = 'Automatic triggers' | 'Sync content' | 'Paused paths' | 'Connection' | 'Maintenance';

export class GDriveSettingTab extends PluginSettingTab {
	private page?: Page;
	private pauseRow?: Setting;

	hide() {
		this.page = undefined;
		this.pauseRow = undefined;
		super.hide();
	}

	constructor(
		app: App,
		private readonly plugin: GDriveVaultSyncPlugin,
	) {
		super(app, plugin);
	}

	// 旧版 Obsidian 用相同的定义渲染设置页。
	display() {
		this.renderLegacy();
	}

	private renderLegacy() {
		this.containerEl.empty();
		for (const row of this.getSettingDefinitions()) {
			const setting = new Setting(this.containerEl).setName(row.name);
			if (row.desc) setting.setDesc(row.desc);
			row.render(setting);
		}
	}

	redrawIfOpen() {
		if (this.containerEl?.isConnected) this.redraw();
	}

	updatePauseLabel(label: string) {
		this.pauseRow?.setDesc(label);
	}

	private navigate(page?: Page) {
		this.pauseRow = undefined;
		this.page = page;
		this.redraw();
		this.containerEl.scrollTop = 0;
	}

	private redraw() {
		if (requireApiVersion('1.13.0')) this.update();
		else this.renderLegacy();
	}

	getSettingDefinitions(): (SettingDefinitionRender & { render: (row: Setting) => void })[] {
		const plugin = this.plugin;
		const settings = plugin.settings;
		const rows: (SettingDefinitionRender & { render: (row: Setting) => void })[] = [];
		const row = (name: string, desc: string, render: (setting: Setting) => void) => {
			rows.push({ name, desc, render });
		};
		const connected = plugin.auth.hasCredentials();
		if (!this.page) {
			row('Sync status', '', s => {
				if (!connected) s.addButton(b => b.setButtonText('Connect Google Drive').setCta().onClick(() => plugin.openSetup()));
				void this.diagnostics(s).catch(() => s.setDesc('Cannot read the index. Review the target before resetting.'));
			});
			if (connected) {
				row('Sync actions', 'Two-way sync sends included files and paths to Google Drive and applies deletions on both sides.', s => {
					s.addButton(b => b.setButtonText('Sync now').setCta().onClick(() => {
						void plugin.triggerSync({ manual: true });
					})).addButton(b => b.setButtonText('Preview sync').onClick(() => {
						void plugin.triggerSync({ manual: true, preview: true });
					}));
				});
				const pause = settings.automaticPause;
				row('Automatic sync', pause ? pauseLabel(pause) : 'Pause on this device without changing triggers.', s => {
					this.pauseRow = s;
					s.addButton(b => b.setButtonText(pause ? 'Review and resume' : 'Pause automatic sync').onClick(() => {
						if (pause) void plugin.triggerSync({ manual: true, resumeAutomatic: true });
						else plugin.openAutomaticSync();
					}));
				});
			}
			const section = (name: string, page: Page) => row(name, '', s => {
				s.addButton(b => b.setButtonText(page).onClick(() => this.navigate(page)));
			});
			section('Startup, focus, edits and polling', 'Automatic triggers');
			section('Notes, attachments and preferences', 'Sync content');
			section(settings.pausedPaths.length + ' paused on this device', 'Paused paths');
			section('Account, folder and credentials', 'Connection');
			section('Diagnostics, log and safeguards', 'Maintenance');
			return rows;
		}
		row(this.page, '', s => {
			s.addButton(b => b.setButtonText('Back to overview').onClick(() => this.navigate()));
		});
		if (this.page === 'Paused paths') {
			if (!settings.pausedPaths.length) row('No paused paths', 'Pause a file from its Drive actions menu.', () => {});
			for (const path of settings.pausedPaths) {
				row('Paused on this device', path + ' · Renaming allows the new path to sync.', s => {
					s.addButton(b => b.setButtonText('Resume').onClick(() => plugin.togglePaused(path)));
				});
			}
			return rows;
		}
		if (this.page === 'Connection') {
			row('Google Drive', 'Verify the account and permissions before saving changes.', s => {
				s.addButton(b => b.setButtonText(connected ? 'Reconnect Google Drive' : 'Connect Google Drive').onClick(() => plugin.openSetup()));
			});
			row(
				'Import or export credentials',
				'Exported JSON contains the client secret and refresh token. Keep it private and outside your vault.',
				(s) => {
					s.addButton((b) =>
						b
							.setButtonText('Export JSON')
							.setDisabled(!plugin.auth.hasCredentials())
							.onClick(() => {
								if (plugin.auth.hasCredentials())
									new CredentialTransferModal(this.app, settings).open();
							}),
					).addButton((b) =>
						b.setButtonText('Import JSON').onClick(() => {
							plugin.openSetup(true);
						}),
					);
				},
			);
			row(
				'Remote folder name',
				'Defaults to this vault name. After switching targets, reset the local index and sync manually.',
				(s) => {
					s.addText((t) =>
						t
							.setPlaceholder(this.app.vault.getName())
							.setValue(settings.remoteFolderName)
							.onChange(async (value) => {
								settings.remoteFolderName = value.trim();
								await plugin.saveSettings();
							}),
					);
				},
			);
			row(
				'Device label',
				'Optional label for conflict copies.',
				(s) =>
					void s.addText((t) =>
						t
							.setPlaceholder('Laptop')
							.setValue(settings.deviceName)
							.onChange(async (value) => {
								settings.deviceName = value.trim();
								await plugin.saveSettings();
							}),
					),
			);
			return rows;
		}
		const toggle = (
			name: string,
			key: 'autoSync' | 'syncOnFocus' | 'syncOnStartup' | 'syncConfigDir' | 'syncNotes' | 'syncAttachments',
			desc = 'Automatically upload, download and propagate deletions on both sides.',
		) => {
			row(
				name,
				desc,
				(s) =>
					void s.addToggle((t) =>
						t.setValue(settings[key]).onChange(async (value) => {
							settings[key] = value;
							await plugin.saveSettings();
							if (key === 'syncConfigDir' || key === 'autoSync') this.redraw();
						}),
					),
			);
		};
		const number = (
			name: string,
			desc: string,
			key: 'pollIntervalMin' | 'autoSyncDelaySec' | 'massDeleteThreshold',
			min: number,
			max: number,
		) => {
			row(
				name,
				desc,
				(s) =>
					void s.addText((t) => {
						t.setDisabled(key === 'autoSyncDelaySec' && !settings.autoSync);
						t.inputEl.type = 'number';
						t.inputEl.min = String(min);
						t.inputEl.max = String(max);
						t.setValue(String(settings[key])).onChange(async (value) => {
							const n = Number(value);
							if (!value.trim() || !Number.isInteger(n) || n < min || n > max) return;
							settings[key] = n;
							await plugin.saveSettings();
						});
					}),
			);
		};
		if (this.page === 'Automatic triggers') {
			toggle('Sync on startup', 'syncOnStartup');
			toggle('Sync on window focus', 'syncOnFocus');
			toggle('Auto sync after local edits', 'autoSync');
			number(
				'Auto sync delay (seconds)',
				'Wait 3 to 300 seconds after editing.',
				'autoSyncDelaySec',
				3,
				300,
			);
			number(
				'Background poll interval (minutes)',
				'Sync changes and deletions both ways every 1 to 120 minutes. Set 0 to disable.',
				'pollIntervalMin',
				0,
				120,
			);
			return rows;
		}
		if (this.page === 'Sync content') {
			toggle('Sync Markdown notes', 'syncNotes', 'Include .md files on this device.');
			toggle('Sync attachments and other files', 'syncAttachments', 'Include images, PDFs, canvases and other non-Markdown files.');
			toggle(
				'Sync Obsidian configuration directory',
				'syncConfigDir',
				'Include selected settings, themes and snippets. Excludes all community plugin folders, credentials of this plugin and workspace files.',
			);
			if (settings.syncConfigDir) {
				const groups: Record<ConfigGroup, string> = {
					bookmarks: 'Bookmarks and starred items', hotkeys: 'Hotkeys',
					appearance: 'Appearance settings', themes: 'Themes', snippets: 'CSS snippets',
					preferences: 'App and core plugin preferences',
				};
				for (const key of Object.keys(groups) as ConfigGroup[]) {
					row(groups[key], '', s => {
						s.addToggle(t => t.setValue(settings.configGroups.includes(key)).onChange(async enabled => {
							settings.configGroups = enabled
								? [...settings.configGroups, key]
								: settings.configGroups.filter(group => group !== key);
							await plugin.saveSettings();
						}));
					});
				}
			}
			row(
				'Additional ignore patterns',
				'Enter one vault-relative path or glob per line.',
				(s) =>
					void s.addTextArea((t) => {
						t.inputEl.rows = 4;
						t.setPlaceholder('private/**\n*.tmp')
							.setValue(settings.ignorePatterns)
							.onChange(async (value) => {
								settings.ignorePatterns = value;
								await plugin.saveSettings();
							});
					}),
			);
			return rows;
		}
		row('Sync log', 'Review recent operations.', s => {
			s.addButton(b => b.setButtonText('View log').onClick(() =>
				new SyncLogModal(this.app, () => plugin.store.getLogs(), () => plugin.store.clearLogs()).open(),
			));
		});
		row('Diagnostics', 'Read only. Quick check skips file contents. Deep verification reads all included files and lists the Drive tree.', s => {
			s.addButton(b => b.setButtonText('Quick check').onClick(() => {
				void plugin.triggerSync({ manual: true, tool: { kind: 'health', mode: 'quick' } });
			})).addButton(b => b.setButtonText('Deep verification').onClick(() => {
				void plugin.triggerSync({ manual: true, tool: { kind: 'health', mode: 'deep' } });
			}));
		});
		number(
			'Bulk deletion guard threshold',
			'Confirm before deleting this many files and folders, including descendants. Set 0 to disable the count limit. Folder deletions always require confirmation.',
			'massDeleteThreshold',
			0,
			10000,
		);
		row(
			'Index and rescan',
			'Review a full sync, including deletions, or reset the index to set up this vault again.',
			(s) => {
				s.addButton(b => b.setButtonText('Full rescan and sync').onClick(() => {
					void plugin.triggerSync({ manual: true, forceFullScan: true });
				}));
				s.addButton(b => b.setButtonText('Reset local index').setClass('mod-warning').onClick(() => plugin.resetIndex()));
			},
		);
		return rows;
	}

	private async diagnostics(s: Setting) {
		const state = await this.plugin.store.load();
		const last = state.lastSyncAt ? new Date(state.lastSyncAt).toLocaleString() : 'Never';
		const { settings, auth } = this.plugin;
		const vaultName = this.app.vault.getName();
		const bound = state.target && matchesTarget(state, {
			vaultName, folderName: settings.remoteFolderName.trim() || vaultName,
			scope: settings.oauthScope, clientId: settings.clientId, accountId: state.target.accountId,
		});
		const connected = auth.hasCredentials();
		const status = [connected ? 'Connected' : 'Disconnected'];
		if (!connected) status.push('Connect Google Drive to set up sync.');
		else if (!bound) status.push(state.rootFolderId
			? 'Check your account and folder in Connection before syncing.'
			: 'Select Preview sync to verify the folder and set up this vault.');
		else {
			status.push('Saved binding · ' + vaultName + ' → ' + state.target!.folderName);
			if (state.pendingMerge) status.push('Receive only. Automatic sync paused. Select Sync now to retry downloads or review two-way sync.');
			else {
				status.push('Two-way sync');
				if (!settings.automaticPause) status.push(scheduleSummary(settings));
			}
		}
		status.push('Last success · ' + last);
		for (const path of state.configConflicts ?? []) status.push('Preview sync to review ' + preference(path));
		const failure = this.plugin.store.getLastFailure();
		if (failure) status.push('Last failure · ' + failure);
		s.setDesc(status.join(' · '));
		if (bound && connected) {
			s.descEl.createEl('br');
			folderLink(s.descEl, state.rootFolderId);
		}
	}
}
