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

function required(value: unknown): string {
	if (typeof value !== 'string' || !value.trim()) {
		throw new Error('Missing credentials. Choose a desktop client or a signed-in plugin export.');
	}
	return value.trim();
}

export function parseCredentialJson(text: string): CredentialImport {
	let value: unknown;
	try {
		value = JSON.parse(text.trim());
	} catch {
		// 解析器的原始报错可能含有密钥片段。
		throw new Error('Invalid JSON. Choose the downloaded file or paste the complete JSON.');
	}
	if (!isObject(value) || 'web' in value || 'type' in value || 'private_key' in value) {
		throw new Error('Use a Google desktop client or a plugin export. Web clients and service accounts are unsupported.');
	}
	if ('installed' in value) {
		if (!isObject(value.installed) || 'refreshToken' in value || 'clientId' in value || 'clientSecret' in value) {
			throw new Error('Choose one Google desktop client file without plugin credentials.');
		}
		return {
			kind: 'google',
			data: {
				clientId: required(value.installed.client_id),
				clientSecret: required(value.installed.client_secret),
			},
		};
	}

	const { oauthScope, remoteFolderName } = value;
	if (
		(oauthScope !== undefined && oauthScope !== 'drive.file' && oauthScope !== 'drive') ||
		(remoteFolderName !== undefined && typeof remoteFolderName !== 'string')
	) {
		throw new Error('Check the folder name and access scope in the plugin export.');
	}
	return {
		kind: 'plugin',
		data: {
			clientId: required(value.clientId),
			clientSecret: required(value.clientSecret),
			refreshToken: required(value.refreshToken),
			oauthScope,
			remoteFolderName: remoteFolderName?.trim(),
		},
	};
}
