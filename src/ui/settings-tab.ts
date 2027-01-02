import { usesChinese } from './language';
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
import { readOverview } from './sync-overview';
import { triggerLabels } from './review-modal';
import { CredentialTransferModal } from './modals';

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
		this.pauseRow?.setDesc(usesChinese() ? pauseLabel(this.plugin.settings.automaticPause, true) : label);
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
			rows.push({ name, desc, render: setting => {
				setting.setClass('gdrive-setting');
				render(setting);
			} });
		};
		const zh = usesChinese();
		const text = (en: string, cn: string) => zh ? cn : en;
		const labels: Record<Page, string> = {
			'Automatic triggers': '触发条件', 'Sync content': '选择内容', 'Paused paths': '暂停列表',
			Connection: '连接设置', Maintenance: '维护工具',
		};
		const label = (page: Page) => zh ? labels[page] : page;
		const connected = plugin.auth.hasCredentials();
		if (!this.page) {
			// 两行共用本次渲染的本地快照，不因构建设置搜索索引而读盘。
			const triggers = triggerLabels(settings, zh);
			let snapshot: ReturnType<typeof readOverview> | undefined;
			const overview = () => snapshot ??= readOverview(plugin, zh, triggers);
			row('Google Drive', '', s => {
				s.setClass('gdrive-overview');
				if (!connected) {
					s.addButton(b => b.setButtonText(text('Connect Google Drive', '连接 Google Drive')).setCta().onClick(() => plugin.openSetup()));
				} else {
					s.addButton(b => b.setButtonText(text('Sync now', '立即同步')).setCta().onClick(() => {
						void plugin.triggerSync({ manual: true });
					})).addButton(b => b.setButtonText(text('Preview sync', '预览同步')).onClick(() => {
						void plugin.triggerSync({ manual: true, preview: true });
					}));
				}
				void overview().then(info => info.render(s)).catch(() => {
					s.setDesc(text('Cannot read the index. Review the target before resetting.', '无法读取本地索引。请先核对同步目标，再考虑重置。'));
				});
			});
			const pause = settings.automaticPause;
			row(text('Automatic sync', '自动同步'), pause ? pauseLabel(pause, zh) : '', s => {
				this.pauseRow = s;
				if (!pause) {
					// Setting 自带 then，不能将 setDesc 返回的控件交给 Promise。
					void overview().then(info => {
						s.setDesc(info.schedule);
					}).catch(() => {
						s.setDesc(text('Check the local index.', '请检查本地索引。'));
					});
				}
				if (connected && (pause || triggers.length)) {
					const action = pause ? text('Review and resume', '检查并恢复') : text('Pause automatic sync', '暂停自动同步');
					s.addButton(b => b.setButtonText(action).onClick(() => {
						if (pause) void plugin.triggerSync({ manual: true, kind: 'resume' });
						else plugin.openAutomaticSync();
					}));
				}
				s.addButton(b => b.setButtonText(label('Automatic triggers')).onClick(() => this.navigate('Automatic triggers')));
			});
			const section = (name: string, desc: string, page: Page) => row(name, desc, s => {
				s.setClass('gdrive-section');
				s.addButton(b => b.setButtonText(label(page)).onClick(() => this.navigate(page)));
			});
			const content = [
				settings.syncNotes && text('Markdown notes', '笔记'),
				settings.syncAttachments && text('Attachments and other files', '附件及其他文件'),
				settings.syncConfigDir && settings.configGroups.length > 0 && text('Selected preferences', '所选偏好设置'),
			].filter(Boolean);
			section(text('Included files', '同步范围'), content.join(' · ') || text('Nothing selected', '尚未选择同步内容'), 'Sync content');
			const count = settings.pausedPaths.length;
			section(text('Local exceptions', '暂停同步的路径'), count ? text(count + ' paused on this device', `本设备已暂停 ${count} 项`) : text('No paused paths', '暂无暂停项'), 'Paused paths');
			section(text('Account and folder', '账号与文件夹'), text('Drive folder, device label and credentials', '云端文件夹、设备名称与授权凭据'), 'Connection');
			section(text('Troubleshooting', '诊断与维护'), text('Log, health checks, deletion guard and index', '同步日志、健康检查、删除保护与本地索引'), 'Maintenance');
			return rows;
		}
		const description = this.page === 'Automatic triggers'
			? text('Each trigger syncs changes and deletions both ways.', '每条规则都会双向同步更改和删除。')
			: '';
		row(label(this.page), description, s => {
			s.addButton(b => b.setButtonText(text('Back to overview', '返回概览')).onClick(() => this.navigate()));
		});
		if (this.page === 'Paused paths') {
			if (!settings.pausedPaths.length) row(text('No paused paths', '没有暂停的路径'), text('Pause a file from its Drive actions menu.', '在文件右键菜单的“云端文件操作”中暂停同步。'), () => {});
			for (const path of settings.pausedPaths) {
				row(text('Paused on this device', '已在本设备暂停'), path + text(' · Renaming allows the new path to sync.', ' · 重命名后，新路径会参与同步。'), s => {
					s.addButton(b => b.setButtonText(text('Resume', '恢复同步')).onClick(() => plugin.togglePaused(path)));
				});
			}
			return rows;
		}
		if (this.page === 'Connection') {
			row('Google Drive', text('Verify the account and permissions before saving changes.', '保存前请核对 Google 账号和授权范围。'), s => {
				s.addButton(b => b.setButtonText(connected ? text('Reconnect Google Drive', '重新连接 Google Drive') : text('Connect Google Drive', '连接 Google Drive')).onClick(() => plugin.openSetup()));
			});
			row(
				text('Import or export credentials', '导入或导出凭据'),
				text('Exported JSON contains the client secret and refresh token. Keep it private and outside your vault.', '导出的 JSON 含有客户端密钥和刷新令牌。请在笔记库外妥善保管。'),
				(s) => {
					s.addButton((b) =>
						b
							.setButtonText(text('Export JSON', '导出 JSON'))
							.setDisabled(!plugin.auth.hasCredentials())
							.onClick(() => {
								if (plugin.auth.hasCredentials())
									new CredentialTransferModal(this.app, settings).openUntil(plugin.unloadSignal);
							}),
					).addButton((b) =>
						b.setButtonText(text('Import JSON', '导入 JSON')).onClick(() => {
							plugin.openSetup(true);
						}),
					);
				},
			);
			row(
				text('Remote folder name', '云端文件夹名称'),
				text('Defaults to this vault name. After switching targets, reset the local index and sync manually.', '留空使用笔记库名称。切换目标后，请重置本地索引并手动同步。'),
				(s) => {
					s.addText((t) =>
						t
							.setPlaceholder(this.app.vault.getName())
							.setValue(settings.remoteFolderName)
							.onChange(async (value) => {
								await plugin.saveSettings(() => ({ remoteFolderName: value.trim() }));
							}),
					);
				},
			);
			row(
				text('Device label', '设备名称'),
				text('Optional label for conflict copies.', '可选，用于区分不同设备保存的冲突副本。'),
				(s) =>
					void s.addText((t) =>
						t
							.setPlaceholder(text('Laptop', '笔记本电脑'))
							.setValue(settings.deviceName)
							.onChange(async (value) => {
								await plugin.saveSettings(() => ({ deviceName: value.trim() }));
							}),
					),
			);
			return rows;
		}
		const toggle = (
			name: string,
			key:
				| 'autoSync'
				| 'syncOnFocus'
				| 'syncOnStartup'
				| 'adaptivePolling'
				| 'syncConfigDir'
				| 'syncNotes'
				| 'syncAttachments'
				| 'autoMergeMarkdown'
				| 'enableBootstrapSnapshot',
			desc: string,
			isDisabled = false,
			onToggle?: (t: { setDisabled: (disabled: boolean) => unknown }) => void,
		) => {
			row(
				name,
				desc,
				(s) =>
					void s.addToggle((t) => {
						t.setDisabled(isDisabled);
						onToggle?.(t);
						t.setValue(settings[key]).onChange(async (value) => {
							await plugin.saveSettings(() => ({ [key]: value }));
							if (key === 'syncConfigDir' || key === 'autoSync' || key === 'enableBootstrapSnapshot') this.redraw();
						});
					}),
			);
		};
		const number = (
			name: string,
			desc: string,
			key: 'pollIntervalMin' | 'autoSyncDelaySec' | 'massDeleteThreshold',
			min: number,
			max: number,
			onSaved?: (value: number) => void,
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
							if (await plugin.saveSettings(() => ({ [key]: n }))) onSaved?.(n);
						});
					}),
			);
		};
		if (this.page === 'Automatic triggers') {
			let adaptiveToggle: { setDisabled: (disabled: boolean) => unknown } | undefined;
			toggle(text('Sync on startup', '启动时同步'), 'syncOnStartup', text('Sync when you open this vault.', '打开此笔记库时同步。'));
			toggle(text('Sync on window focus', '切回窗口时同步'), 'syncOnFocus', text('Sync when you return to Obsidian.', '回到 Obsidian 时检查两端的更改。'));
			toggle(
				text('Auto sync after local edits', '编辑后同步'),
				'autoSync',
				text('Wait until you stop editing before syncing, or flush pending edits when switching notes or leaving Obsidian.', '停止编辑一段时间后同步；切换笔记或离开窗口时会尽快发出待同步的更改。'),
			);
			number(
				text('Auto sync delay (seconds)', '编辑后等待时间（秒）'),
				text('Wait 3 to 600 seconds after editing.', '可设为 3 至 600 秒。'),
				'autoSyncDelaySec',
				3,
				600,
			);
			number(
				text('Background poll interval (minutes)', '定时同步（分钟）'),
				text('Sync changes and deletions both ways every 1 to 120 minutes. Set 0 to disable.', '每隔 1 至 120 分钟自动同步一次，填 0 关闭。'),
				'pollIntervalMin',
				0,
				120,
				n => adaptiveToggle?.setDisabled(n === 0),
			);
			toggle(
				text('Adaptive polling', '自适应轮询'),
				'adaptivePolling',
				text('Poll every 25 seconds while active, back off exponentially to the poll interval when idle, pause while hidden, and check on focus or reconnect. Turn off for a fixed interval.', '活跃时每 25 秒检查一次，空闲时指数退避至定时同步间隔，窗口隐藏时暂停，切回窗口或重新联网时立即检查。关闭则使用固定间隔。'),
				settings.pollIntervalMin === 0,
				t => { adaptiveToggle = t; },
			);
			return rows;
		}
		if (this.page === 'Sync content') {
			toggle(text('Sync Markdown notes', '同步 Markdown 笔记'), 'syncNotes', text('Include .md files on this device.', '包含本设备的 .md 文件。'));
			toggle(text('Merge independent Markdown edits', '合并互不重叠的笔记修改'), 'autoMergeMarkdown',
				text('During direct sync, merge separate edits when the shared version is in memory. Keep a local backup and a Drive conflict copy. Previews retain the usual conflict policy.',
					'直接同步时，若内存中有共同版本，自动合并不同段落的改动。本地备份原稿，并保留云端冲突副本。预览时仍按原规则处理冲突。'));
			toggle(text('Sync attachments and other files', '同步附件及其他文件'), 'syncAttachments', text('Include images, PDFs, canvases and other non-Markdown files.', '包含图片、PDF、白板等非 Markdown 文件。'));
			toggle(
				text('Sync Obsidian configuration directory', '同步 Obsidian 设置'),
				'syncConfigDir',
				text('Include selected settings, themes and snippets. Excludes all community plugin folders, credentials of this plugin and workspace files.', '选择要同步的设置、主题和样式片段。始终排除社区插件目录、本插件凭据和工作区文件。'),
			);
			if (settings.syncConfigDir) {
				const groups: Record<ConfigGroup, string> = {
					bookmarks: text('Bookmarks and starred items', '书签与星标'), hotkeys: text('Hotkeys', '快捷键'),
					appearance: text('Appearance settings', '外观设置'), themes: text('Themes', '主题'), snippets: text('CSS snippets', 'CSS 代码片段'),
					preferences: text('App and core plugin preferences', '应用与核心插件偏好设置'),
				};
				for (const key of Object.keys(groups) as ConfigGroup[]) {
					row(groups[key], '', s => {
						s.addToggle(t => t.setValue(settings.configGroups.includes(key)).onChange(async enabled => {
							await plugin.saveSettings(() => ({
								configGroups: enabled
									? [...settings.configGroups, key]
									: settings.configGroups.filter(group => group !== key),
							}));
						}));
					});
				}
			}
			row(
				text('Additional ignore patterns', '额外忽略规则'),
				text('Enter one vault-relative path or glob per line.', '每行输入一个相对于笔记库的路径或通配符规则。'),
				(s) =>
					void s.addTextArea((t) => {
						t.inputEl.rows = 4;
						t.setPlaceholder('private/**\n*.tmp')
							.setValue(settings.ignorePatterns)
							.onChange(async (value) => {
								await plugin.saveSettings(() => ({ ignorePatterns: value }));
							});
					}),
			);
			return rows;
		}
		row(text('Sync log', '同步日志'), text('Review recent operations.', '查看最近的操作和失败记录。'), s => {
			s.addButton(b => b.setButtonText(text('View log', '查看日志')).onClick(() => plugin.openLog()));
		});
		row(text('Diagnostics', '健康检查'), text('Read only. Quick check skips file contents. Deep verification reads all included files and lists the Drive tree.', '检查不会修改文件。快速检查跳过正文，深度检查会读取同步范围内的所有文件并列出云端目录。'), s => {
			s.addButton(b => b.setButtonText(text('Quick check', '快速检查')).onClick(() => {
				void plugin.triggerSync({ manual: true, kind: 'tool', tool: { kind: 'health', mode: 'quick' } });
			})).addButton(b => b.setButtonText(text('Deep verification', '深度检查')).onClick(() => {
				void plugin.triggerSync({ manual: true, kind: 'tool', tool: { kind: 'health', mode: 'deep' } });
			}));
		});
		number(
			text('Bulk deletion guard threshold', '批量删除确认阈值'),
			text('Confirm before deleting this many files and folders, including descendants. Set 0 to disable the count limit. Folder deletions always require confirmation.', '删除数量达到该值时要求确认，包含子文件和子文件夹。填 0 关闭数量限制。删除文件夹始终需要确认。'),
			'massDeleteThreshold',
			0,
			10000,
		);
		row(
			text('Bootstrap snapshot', '冷启动快照'),
			text(
				'Optional. After clean syncs, maintain one hidden gzipped archive (.gdrive-sync-bootstrap.v1.gz) in the Drive root to speed up new-device setup. Plain Drive files stay unchanged.',
				'可选。干净同步后在云端根目录维护一个隐藏的压缩快照（.gdrive-sync-bootstrap.v1.gz），用于加速新设备初始化。云端普通文件保持不变。',
			),
			(s) => {
				if (settings.enableBootstrapSnapshot) {
					s.addButton((b) =>
						b.setButtonText(text('Update bootstrap snapshot', '更新冷启动快照')).onClick(() => {
							void plugin.triggerSync({ manual: true, kind: 'bootstrap-snapshot' });
						}),
					);
				}
				s.addToggle((t) =>
					t.setValue(settings.enableBootstrapSnapshot).onChange(async (value) => {
						await plugin.saveSettings(() => ({ enableBootstrapSnapshot: value }));
						this.redraw();
					}),
				);
			},
		);
		row(
			text('Index and rescan', '全量扫描'),
			text('Review all changes and deletions before syncing.', '重新扫描两端，确认变更和删除后再同步。'),
			(s) => {
				s.addButton(b => b.setButtonText(text('Full rescan and sync', '全量扫描并同步')).onClick(() => {
					void plugin.triggerSync({ manual: true, forceFullScan: true });
				}));
			},
		);
		const reset = text('Reset local index', '重置本地索引');
		row(reset, text('Forget the folder and sync history on this device. Files stay in place. Set up sync again before resuming.',
			'清除此设备上的文件夹绑定和同步记录，保留两端文件。之后需重新设置同步。'), s => {
			s.addButton(b => b.setButtonText(reset).setClass('mod-warning').onClick(() => plugin.resetIndex()));
		});
		return rows;
	}
}
