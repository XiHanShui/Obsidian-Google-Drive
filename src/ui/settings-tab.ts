import {
	requireApiVersion,
	App,
	Notice,
	Platform,
	PluginSettingTab,
	Setting,
	type SettingDefinitionRender,
} from 'obsidian';
import type GDriveVaultSyncPlugin from '../main';
import { CredentialTransferModal, SyncLogModal } from './modals';

export class GDriveSettingTab extends PluginSettingTab {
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
		row('Sync status', '', (s) => {
			void this.diagnostics(s).catch(() =>
				s.setDesc('Cannot read the index. Review the target before resetting.'),
			);
		});
		row(
			'Sync actions',
			'Sync sends notes, attachments and paths to Google Drive. Changes and deletions apply on both sides. Run the first sync manually.',
			(s) => {
				s.addButton((b) =>
					b
						.setButtonText('Sync now')
						.setCta()
						.onClick(() => {
							void plugin.triggerSync({ manual: true });
						}),
				)
					.addButton((b) =>
						b.setButtonText('Full rescan').onClick(() => {
							void plugin.triggerSync({ manual: true, forceFullScan: true });
						}),
					)
					.addButton((b) =>
						b.setButtonText('View log').onClick(() =>
							new SyncLogModal(
								this.app,
								() => plugin.store.getLogs(),
								() => plugin.store.clearLogs(),
							).open(),
						),
					);
			},
		);
		row(
			'Reset local index',
			'Forget the binding and sync history. Check the account and folder first. The next manual sync merges both sides and can restore deleted notes.',
			(s) => {
				s.addButton((b) => {
					b.setClass('mod-warning');
					b.setButtonText('Reset local index').onClick(async () => {
						if (!(await plugin.resetIndex())) {
							new Notice('Wait for sync to finish.');
							return;
						}
						new Notice('Index reset. Check the target before syncing manually.');
						this.redraw();
					});
				});
			},
		);
		const credential = (
			name: string,
			desc: string,
			key: 'clientId' | 'clientSecret' | 'refreshToken',
		) => {
			row(
				name,
				desc,
				(s) =>
					void s.addText((t) => {
						if (key !== 'clientId') t.inputEl.type = 'password';
						t.setValue(settings[key]).onChange(async (value) => {
							plugin.auth.clearCachedAccessToken();
							settings[key] = value.trim();
							await plugin.saveSettings();
						});
					}),
			);
		};
		credential('Client ID', 'Use your own Google OAuth desktop client.', 'clientId');
		credential('Client secret', 'Stored locally in the plugin settings.', 'clientSecret');
		row(
			'Drive access scope',
			'Use a dedicated folder. With drive.file, externally added items may be invisible. Changing access clears the saved refresh token. Sign in again.',
			(s) => {
				s.addDropdown((d) =>
					d
						.addOption('drive.file', 'App-managed files (drive.file)')
						.addOption('drive', 'Full Google Drive (drive)')
						.setValue(settings.oauthScope)
						.onChange(async (value) => {
							if (value !== 'drive' && value !== 'drive.file') return;
							plugin.auth.clearCachedAccessToken();
							settings.oauthScope = value;
							settings.refreshToken = '';
							await plugin.saveSettings();
							this.redraw();
						}),
				);
			},
		);
		if (Platform.isDesktopApp)
			row(
				'Browser sign-in',
				'Authorize direct access to Google Drive through a temporary local callback.',
				(s) => {
					s.addButton((b) =>
						b
							.setButtonText('Sign in with Google')
							.setCta()
							.onClick(async () => {
								plugin.cancelSync();
								b.setDisabled(true);
								try {
									await plugin.auth.authorizeDesktop();
									new Notice('Signed in. Check your sync folder before syncing.');
									this.redraw();
								} catch (error) {
									new Notice(error instanceof Error ? error.message : 'Sign-in failed.');
								} finally {
									b.setDisabled(false);
								}
							}),
					);
				},
			);
		credential(
			'Refresh token',
			'Keep this private. You can also import credentials from your desktop.',
			'refreshToken',
		);
		row(
			'Transfer credentials across devices',
			'Exported JSON includes the client secret and refresh token. Only transfer it privately to a trusted device.',
			(s) => {
				s.addButton((b) =>
					b
						.setButtonText('Export JSON')
						.onClick(() =>
							new CredentialTransferModal(this.app, 'export', settings, async () => undefined).open(),
						),
				).addButton((b) =>
					b.setButtonText('Import JSON').onClick(() =>
						new CredentialTransferModal(this.app, 'import', settings, async (data) => {
							plugin.auth.clearCachedAccessToken();
							settings.clientId = data.clientId.trim();
							settings.clientSecret = data.clientSecret.trim();
							settings.refreshToken = data.refreshToken.trim();
							settings.oauthScope = data.oauthScope ?? 'drive.file';
							settings.remoteFolderName = data.remoteFolderName?.trim() ?? '';
							await plugin.saveSettings();
							this.redraw();
						}).open(),
					),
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
		const toggle = (
			name: string,
			key: 'autoSync' | 'syncOnFocus' | 'syncOnStartup' | 'syncConfigDir',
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
						}),
					),
			);
		};
		toggle('Sync on startup', 'syncOnStartup');
		toggle('Sync on window focus', 'syncOnFocus');
		toggle('Auto sync after local edits', 'autoSync');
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
		toggle(
			'Sync Obsidian configuration directory',
			'syncConfigDir',
			'Include selected settings, themes and snippets. Excludes all community plugin folders, credentials of this plugin and workspace files.',
		);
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
		number(
			'Bulk deletion guard threshold',
			'Confirm before deleting this many files and folders, including descendants. Set 0 to disable.',
			'massDeleteThreshold',
			0,
			10000,
		);
		return rows;
	}

	private async diagnostics(s: Setting) {
		const state = await this.plugin.store.load();
		const last = state.lastSyncAt ? new Date(state.lastSyncAt).toLocaleString() : 'Never';
		const account = this.plugin.auth.hasCredentials() ? 'Configured' : 'Not configured';
		s.setDesc(
			[
				account,
				'Drive folder ID: ' + (state.rootFolderId || 'Unbound'),
				'Indexed: ' + Object.keys(state.base).length,
				'Last sync: ' + last,
			].join(' · '),
		);
	}
}
