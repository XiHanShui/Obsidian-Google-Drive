// 用独立 Chrome 配置目录测试真实 DOM 事件。宿主只提供控件接口，禁止网络与正式库访问。
import { buildSync } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import process from 'node:process';

const chrome = process.env.CHROME_PATH ?? (process.platform === 'darwin'
	? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
const temp = mkdtempSync(join(tmpdir(), 'gdrive-buttons-'));
const source = buildSync({
	stdin: { contents: "export * from './src/ui/settings-tab'; export * from './src/ui/pause-modal'; export * from './src/ui/sync-log';",
		resolveDir: process.cwd() }, bundle: true, external: ['obsidian'], format: 'cjs', write: false,
}).outputFiles[0].text;

async function exercise(loadPlugin) {
	const root = document.querySelector('main');
	const create = (parent, tag, { cls, text } = {}) => {
		const e = document.createElement(tag);
		if (cls) e.className = Array.isArray(cls) ? cls.join(' ') : cls;
		if (text) e.textContent = text;
		parent.append(e);
		return e;
	};
	HTMLElement.prototype.empty = function () { this.replaceChildren(); };
	HTMLElement.prototype.createEl = function (tag, options) { return create(this, tag, options); };
	HTMLElement.prototype.createDiv = function (options) { return create(this, 'div', options); };
	HTMLElement.prototype.createSpan = function (options) { return create(this, 'span', options); };
	class Setting {
		constructor(parent) {
			this.row = create(parent, 'section');
			this.nameEl = create(this.row, 'span');
			this.descEl = create(this.row, 'div');
		}
		then(resolve, reject) {
			if (reject) { document.body.dataset.leak = 'thenable'; reject(new Error('Setting returned to promise')); }
			else resolve(this);
			return this;
		}
		setClass() { return this; }
		setName(text) { this.nameEl.textContent = text; return this; }
		setDesc(text) { this.descEl.textContent = text; return this; }
		addButton(fn) {
			const button = create(this.row, 'button');
			fn({
				setCta() { return this; }, setClass() { return this; },
				setDisabled(v) { button.disabled = v; return this; },
				setButtonText(v) { button.textContent = v; return this; },
				onClick(cb) { button.addEventListener('click', cb); return this; },
			});
			return this;
		}
		addText(fn) {
			const inputEl = create(this.row, 'input');
			fn({ inputEl, setValue() { return this; }, setPlaceholder() { return this; }, setDisabled() { return this; },
				onChange(cb) { inputEl.oninput = () => cb(inputEl.value); return this; } });
			return this;
		}
		addToggle(fn) { return this.addText(fn); }
		addTextArea(fn) { return this.addText(fn); }
	}
	class Modal {
		contentEl = create(document.body, 'aside');
		setTitle(value) { this.contentEl.textContent = value; }
		open() { this.onOpen(); }
		close() { this.onClose(); this.contentEl.remove(); }
	}
	let modern = true;
	const sdk = { Setting, Modal, PluginSettingTab: class { constructor(app) { this.app = app; } containerEl = root; update() { this.display(); } },
		requireApiVersion: version => version !== '1.13.0' || modern, getLanguage: () => 'en', Platform: { isDesktopApp: true } };
	const api = loadPlugin(() => sdk);
	const events = [];
	const click = async label => {
		const button = [...document.querySelectorAll('button')].find(b => b.textContent === label);
		if (!button || button.disabled || !button.offsetWidth) throw Error('Missing button ' + label);
		button.click();
		await new Promise(done => window.setTimeout(done, 10));
	};
	const expect = value => { if (!value) throw Error('Unexpected view ' + JSON.stringify(document.body.dataset) + ' ' + events + ' ' + document.body.innerText.slice(0, 100)); };
	for (modern of [true, false]) {
		const controller = new AbortController();
		const plugin = {
			unloadSignal: controller.signal, app: { vault: { getName: () => 'Probe' } },
			auth: { hasCredentials: () => true }, settings: {
				autoSync: true, syncNotes: true, clientId: 'demo', oauthScope: 'drive.file', configGroups: [],
				pausedPaths: ['skip.md'], autoSyncDelaySec: 5, pollIntervalMin: 5, adaptivePolling: true, enableBootstrapSnapshot: true, remoteFolderName: 'Probe',
			},
			store: { load: async () => ({ base: {} }), getLastFailure: () => '' },
			triggerSync: request => events.push(request.kind === 'bootstrap-snapshot' ? 'snapshot' : request.tool?.mode ?? (request.preview ? 'preview' : request.forceFullScan ? 'full' : 'sync')),
			openAutomaticSync: () => new api.AutomaticSyncModal(plugin).openUntil(controller.signal),
			pauseAutomatic: m => events.push(m), openSetup: file => events.push(file ? 'import' : 'connect'),
			togglePaused: path => events.push(path), resetIndex: () => events.push('reset'),
			openLog: () => new api.SyncLogModal({}, () => [
				{ action: 'download', level: 'info', path: 'probe.md', timestamp: 1 },
				{ action: 'uploadCreate', level: 'info', path: 'other.md', timestamp: 2 },
			], async () => true).openUntil(controller.signal),
		};
		const tab = new api.GDriveSettingTab(plugin.app, plugin);
		tab.display();
		await click('Sync now');
		await click('Preview sync');
		await click('Pause automatic sync');
		await click('Pause for 15 minutes');
		for (const [label, check, actions] of [
			['Automatic triggers', 'Adaptive polling', []],
			['Sync content', 'Merge independent Markdown edits', []],
			['Paused paths', 'skip.md', ['Resume']],
			['Connection', 'Import JSON', ['Reconnect Google Drive', 'Import JSON', 'Export JSON', 'Close']],
			['Maintenance', 'Quick check', ['View log', 'Close', 'Quick check', 'Deep verification', 'Update bootstrap snapshot', 'Full rescan and sync', 'Reset local index']],
		]) {
			await click(label);
			expect(root.innerText.toLowerCase().includes(check.toLowerCase()));
			for (const action of actions) {
				await click(action);
				if (action === 'View log') {
					const input = document.querySelector('aside input');
					input.value = 'probe';
					input.dispatchEvent(new Event('input'));
					const rows = document.querySelector('aside').innerText;
					expect(rows.includes('probe.md') && !rows.includes('other.md'));
				}
			}
			await click('Back to overview');
			expect(root.innerText.includes('Preview sync'));
		}
		expect(events.slice(0).join(',') === 'sync,preview,15,skip.md,connect,import,quick,deep,snapshot,full,reset');
		events.length = 0;
		controller.abort();
	}
	expect(!document.body.dataset.leak && !document.body.dataset.error);
	document.body.dataset.passed = 'true';
}

try {
	const html = join(temp, 'probe.html');
	writeFileSync(html, `<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'"><main></main><script>
	window.onerror = msg => document.body.dataset.error = msg;
	function loadPlugin(require){const module={exports:{}};${source}
	return module.exports;}
	(${exercise.toString()})(loadPlugin).catch(error=>document.body.dataset.error=error.message);
	</script>`);
	const result = execFileSync(chrome, ['--headless', '--disable-background-networking', '--no-first-run',
		'--user-data-dir=' + temp, '--virtual-time-budget=4000', '--dump-dom', pathToFileURL(html).href],
	{ timeout: 20000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	if (!result.includes('<body data-passed="true">')) throw Error(result.match(/<body[^>]*>/)?.[0] ?? 'DOM unavailable');
	process.stdout.write('Chrome settings navigation and actions passed on both host API branches.\n');
} finally {
	rmSync(temp, { recursive: true, force: true });
}
