export type OAuthScopeMode = 'drive.file' | 'drive';

export type ConfigGroup = 'bookmarks' | 'hotkeys' | 'appearance' | 'themes' | 'snippets' | 'preferences';

export interface PluginSettings {
	clientId: string;
	clientSecret: string;
	refreshToken: string;
	oauthScope: OAuthScopeMode;
	/** 云端根目录名，默认取当前 Vault 名 */
	remoteFolderName: string;
	/** 启动后自动双向同步 */
	syncOnStartup: boolean;
	/** 窗口切回前台自动增量同步 */
	syncOnFocus: boolean;
	/** 本地文件改动后自动同步 */
	autoSync: boolean;
	/** 编辑防抖秒数 */
	autoSyncDelaySec: number;
	/** 定时双向同步间隔（分钟），0 表示禁用 */
	pollIntervalMin: number;
	/** 定时同步时启用按活跃度自适应轮询（活跃期 25 秒，空闲指数退避至定时同步间隔） */
	adaptivePolling: boolean;
	/** 是否同步 .obsidian 安全白名单配置（默认关闭） */
	syncConfigDir: boolean;
	syncNotes: boolean;
	autoMergeMarkdown: boolean;
	syncAttachments: boolean;
	configGroups: ConfigGroup[];
	pausedPaths: string[];
	automaticPause?: number | 'manual' | null;
	/** 额外忽略路径规则（每行一条，支持简单前缀和 * 通配） */
	ignorePatterns: string;
	/** 单次删除数量保护阈值（超过则弹窗确认，0 表示禁用） */
	massDeleteThreshold: number;
	/** 设备标签（用于冲突文件名标识） */
	deviceName: string;
	/** 启用冷启动压缩快照加速新设备初始化（默认关闭） */
	enableBootstrapSnapshot: boolean;
}

export const DEFAULT_SETTINGS: PluginSettings = {
	clientId: '',
	clientSecret: '',
	refreshToken: '',
	oauthScope: 'drive.file',
	remoteFolderName: '',
	syncOnStartup: false,
	syncOnFocus: false,
	autoSync: false,
	autoSyncDelaySec: 15,
	pollIntervalMin: 0,
	adaptivePolling: true,
	syncConfigDir: false,
	syncNotes: true,
	autoMergeMarkdown: false,
	syncAttachments: true,
	configGroups: ['bookmarks', 'hotkeys', 'appearance', 'themes', 'snippets', 'preferences'],
	pausedPaths: [],
	ignorePatterns: '',
	massDeleteThreshold: 20,
	deviceName: '',
	enableBootstrapSnapshot: false,
};

export interface AccessTokenState {
	token: string;
	expiresAt: number;
}

export interface BaseEntry {
	verifiedTrash?: boolean;
	id: string;
	parentId: string;
	type: 'file' | 'folder';
	path: string;
	/** 文件最后一次同步时的本地 mtime (ms) */
	localMtime: number;
	/** 文件最后一次同步时的本地字节数 */
	localSize: number;
	/** 文件内容 MD5（文件夹为空字符串） */
	md5: string;
	/** 远端 modifiedTime ISO 字符串 */
	remoteModifiedTime: string;
}

export interface RemoteNode {
	version?: string;
	headRevisionId?: string;
	id: string;
	name: string;
	parentId: string;
	type: 'file' | 'folder';
	md5: string;
	modifiedTime: string;
	size: number;
	trashed: boolean;
}

export interface SyncTarget {
	accountId: string;
	clientId: string;
	scope: OAuthScopeMode;
	vaultName: string;
	folderName: string;
}

export interface BootstrapSnapshotMeta {
	fileId: string;
	createdAt: number;
	changesCount: number;
	changesPageToken: string;
}

export interface SyncState {
	configConflicts?: string[];
	selection?: Pick<PluginSettings, 'syncNotes' | 'syncAttachments' | 'syncConfigDir' | 'configGroups' | 'ignorePatterns' | 'pausedPaths'>;
	target?: SyncTarget;
	pendingMerge?: boolean;
	receiptPaths?: string[];
	recoveryCopies?: Record<string, { path: string; md5: string; modifiedTime: string; copyId?: string }>;
	bootstrapSnapshot?: BootstrapSnapshotMeta;
	revision?: string;
	version: 1;
	rootFolderId: string;
	changesPageToken: string;
	lastSyncAt: number;
	/** key = NFC normalized relative path */
	base: Record<string, BaseEntry>;
	/** key = Google Drive fileId */
	remoteNodes: Record<string, RemoteNode>;
}

export const createEmptySyncState = (): SyncState => ({
	version: 1,
	rootFolderId: '',
	changesPageToken: '',
	lastSyncAt: 0,
	base: {},
	remoteNodes: {},
});

export interface LocalFileEntry {
	path: string;
	type: 'file';
	mtime: number;
	size: number;
	md5: string;
	/** 是否属于 .obsidian 配置目录（需要通过 adapter 读写） */
	isConfig: boolean;
}

export interface LocalFolderEntry {
	path: string;
	type: 'folder';
	isConfig: boolean;
}

export interface LocalSnapshot {
	files: Record<string, LocalFileEntry>;
	folders: Record<string, LocalFolderEntry>;
}

export interface RemoteFileEntry {
	id: string;
	parentId: string;
	path: string;
	type: 'file';
	md5: string;
	modifiedTime: string;
	size: number;
}

export interface RemoteFolderEntry {
	id: string;
	parentId: string;
	path: string;
	type: 'folder';
	modifiedTime: string;
}

export interface RemoteSnapshot {
	files: Record<string, RemoteFileEntry>;
	folders: Record<string, RemoteFolderEntry>;
}

export type SyncAction =
	| { kind: 'renameFolder'; fromPath: string; toPath: string; onDrive: boolean; descendants: string[] }
	| { kind: 'converge'; path: string; local: LocalFileEntry; remote: RemoteFileEntry }
	| { kind: 'convergeFolder'; path: string; remote: RemoteFolderEntry }
	| { kind: 'uploadCreate'; path: string; local: LocalFileEntry }
	| { kind: 'uploadUpdate'; configResolution?: true; path: string; remote: RemoteFileEntry; fileId: string; local: LocalFileEntry }
	| { kind: 'download'; configResolution?: true; path: string; local?: LocalFileEntry; remote: RemoteFileEntry; isConfig: boolean }
	| { kind: 'conflict'; path: string; copyPath?: string; receive?: boolean; reuse?: string; copyId?: string; local: LocalFileEntry; remote: RemoteFileEntry }
	| { kind: 'localMove'; fromPath: string; toPath: string; remote: RemoteFileEntry; isConfig: boolean }
	| { kind: 'remoteMove'; fileId: string; fromPath: string; toPath: string; local: LocalFileEntry }
	| { kind: 'localTrash'; path: string; isConfig: boolean }
	| { kind: 'remoteTrash'; path: string; fileId: string; itemType: 'file' | 'folder' }
	| { kind: 'localCreateFolder'; path: string; remote: RemoteFolderEntry; isConfig: boolean }
	| { kind: 'remoteCreateFolder'; path: string }
	| { kind: 'localRemoveEmptyDir'; path: string; isConfig: boolean }
	| { kind: 'pruneBase'; path: string };

export interface SyncPlan {
	actions: SyncAction[];
	summary: {
		skipped: number;
		uploads: number;
		downloads: number;
		moves: number;
		conflicts: number;
		localDeletes: number;
		remoteDeletes: number;
		folderCreates: number;
		emptyDirRemovals: number;
	};
	/** 涉及删除的路径清单（供批量删除保护弹窗展示） */
	deletePreview: {
		local: string[];
		remote: string[];
	};
}

export interface SyncProgress {
	phase: 'scanning' | 'fetching' | 'planning' | 'executing' | 'saving';
	completed: number;
	total: number;
	detail?: string;
}

export interface SyncResult {
	configConflicts?: string[];
	pendingMerge?: boolean;
	skipped: number;
	status: 'ok' | 'paused' | 'cancelled' | 'partial' | 'error';
	uploads: number;
	downloads: number;
	moves: number;
	movedItems: number;
	deletes: number;
	folderRemovals: number;
	folderCreates: number;
	conflicts: string[];
	merged?: string[];
	revisionRescueFailures?: string[];
	errors: string[];
	durationMs: number;
}

export interface SyncLogEntry {
	action?: SyncAction['kind'] | 'merged' | 'restore' | 'revisionRescue';
	path?: string;
	from?: string;
	timestamp: number;
	level: 'info' | 'warn' | 'error';
	message: string;
}
