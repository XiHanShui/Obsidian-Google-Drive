import type { PluginSettings } from '../types';

export type DesktopClient = Pick<PluginSettings, 'clientId' | 'clientSecret'>;
export type ExportedCredentials = DesktopClient & Pick<PluginSettings, 'refreshToken'> &
	Partial<Pick<PluginSettings, 'oauthScope' | 'remoteFolderName'>>;

export type CredentialImport =
	| { kind: 'google'; data: DesktopClient }
	| { kind: 'plugin'; data: ExportedCredentials };

function isObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

type Translate = (en: string, zh: string) => string;

function required(value: unknown, tr: Translate): string {
	if (typeof value !== 'string' || !value.trim()) {
		throw new Error(tr('Missing credentials. Choose a desktop client or a signed-in plugin export.', '缺少凭据。请选择桌面客户端文件或已登录插件导出的文件。'));
	}
	return value.trim();
}

export function parseCredentialJson(text: string, tr: Translate = en => en): CredentialImport {
	let value: unknown;
	try {
		value = JSON.parse(text.trim());
	} catch {
		// 解析器的原始报错可能含有密钥片段。
		throw new Error(tr('Invalid JSON. Choose the downloaded file or paste the complete JSON.', 'JSON 无效。请选择下载的文件或粘贴完整内容。'));
	}
	if (!isObject(value) || 'web' in value || 'type' in value || 'private_key' in value) {
		throw new Error(tr('Use a Google desktop client or a plugin export. Web clients and service accounts are unsupported.', '请使用 Google 桌面客户端或插件导出的文件。不支持 Web 客户端和服务账号。'));
	}
	if ('installed' in value) {
		if (!isObject(value.installed) || 'refreshToken' in value || 'clientId' in value || 'clientSecret' in value) {
			throw new Error(tr('Choose one Google desktop client file without plugin credentials.', '请选择单个 Google 桌面客户端文件，请勿混入插件凭据。'));
		}
		return {
			kind: 'google',
			data: {
				clientId: required(value.installed.client_id, tr),
				clientSecret: required(value.installed.client_secret, tr),
			},
		};
	}

	const { oauthScope, remoteFolderName } = value;
	if (
		(oauthScope !== undefined && oauthScope !== 'drive.file' && oauthScope !== 'drive') ||
		(remoteFolderName !== undefined && typeof remoteFolderName !== 'string')
	) {
		throw new Error(tr('Check the folder name and access scope in the plugin export.', '请检查导出文件中的文件夹名称及访问范围。'));
	}
	return {
		kind: 'plugin',
		data: {
			clientId: required(value.clientId, tr),
			clientSecret: required(value.clientSecret, tr),
			refreshToken: required(value.refreshToken, tr),
			oauthScope,
			remoteFolderName: remoteFolderName?.trim(),
		},
	};
}
