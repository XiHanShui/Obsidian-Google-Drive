import { Platform, requestUrl, type RequestUrlParam } from 'obsidian';
import type { AccessTokenState, OAuthScopeMode, PluginSettings } from '../types';
import { md5String } from '../utils/md5';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

const SCOPE_URLS: Record<OAuthScopeMode, string> = {
	'drive.file': 'https://www.googleapis.com/auth/drive.file',
	drive: 'https://www.googleapis.com/auth/drive',
};

const REFRESH_BUFFER_MS = 60_000;
export const AUTH_TIMEOUT_MINUTES = 10;

interface TokenResponse {
	access_token: string;
	expires_in: number;
	refresh_token?: string;
	error?: string;
	error_description?: string;
}

interface NodeHttpRequest {
	url?: string;
}

interface NodeHttpResponse {
	writeHead(status: number, headers: Record<string, string>): void;
	end(body: string): void;
}

interface NodeHttpServer {
	listen(port: number, host: string, cb: () => void): void;
	address(): { port: number } | string | null;
	close(cb?: () => void): void;
	on(event: string, listener: (...args: unknown[]) => void): void;
}

interface NodeHttpModule {
	createServer(handler: (req: NodeHttpRequest, res: NodeHttpResponse) => void): NodeHttpServer;
}

function base64UrlEncode(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i] ?? 0);
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function generateRandomToken(byteLength = 32): string {
	const bytes = new Uint8Array(byteLength);
	crypto.getRandomValues(bytes);
	return base64UrlEncode(bytes);
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
	const verifier = generateRandomToken(32);
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
	return {
		verifier,
		challenge: base64UrlEncode(new Uint8Array(digest)),
	};
}

export class AuthError extends Error {
	readonly status: number;
	readonly isFatal: boolean;

	constructor(message: string, status: number, isFatal: boolean) {
		super(message);
		this.name = 'AuthError';
		this.status = status;
		this.isFatal = isFatal;
	}
}

// 请求异常和 JSON 解析错误可能带有原始凭据，只向调用方返回安全的错误。
async function authRequest<T>(params: RequestUrlParam): Promise<T> {
	try {
		const response = await requestUrl({ ...params, throw: false });
		if (response.status < 200 || response.status >= 300) {
			throw new AuthError(
				`Google authorization failed (HTTP ${response.status}). Check your connection and try signing in again.`,
				response.status,
				[400, 401, 403].includes(response.status),
			);
		}
		return response.json as T;
	} catch (error) {
		if (error instanceof AuthError) throw error;
		throw new AuthError('Unable to verify Google authorization. Check your connection and try again.', 500, false);
	}
}

export class GoogleAuthManager {
	private accessToken: AccessTokenState = { token: '', expiresAt: 0 };
	private accountId = '';
	private accountFingerprint = '';
	private tokenFingerprint = '';
	private cancelLogin?: () => void;
	private generation = 0;
	private disposed = false;
	private inFlightRefresh: Promise<string> | null = null;

	constructor(
		private readonly getSettings: () => PluginSettings,
		private readonly onRefreshTokenUpdated: (refreshToken: string) => Promise<void>,
		private readonly onCredentialsInvalidated?: () => void,
	) {}

	private readCredentialFingerprint(): string {
		const s = this.getSettings();
		// 只暴露凭据哈希摘要，避免把明文 refreshToken 拷贝进 DriveIdPool 等下游缓存。
		return md5String(`${s.clientId.trim()}\0${s.refreshToken.trim()}`);
	}

	getCredentialFingerprint(): string {
		return this.syncCredentials();
	}

	private syncCredentials(): string {
		const fingerprint = this.readCredentialFingerprint();
		const changed =
			(this.accountFingerprint && this.accountFingerprint !== fingerprint) ||
			(this.tokenFingerprint && this.tokenFingerprint !== fingerprint);
		if (changed) {
			this.generation++;
			this.inFlightRefresh = null;
			this.accountId = '';
			this.accountFingerprint = '';
			this.tokenFingerprint = '';
			this.accessToken = { token: '', expiresAt: 0 };
			this.onCredentialsInvalidated?.();
		}
		return fingerprint;
	}

	hasCredentials(): boolean {
		const s = this.getSettings();
		return (
			!this.disposed &&
			!this.cancelLogin &&
			Boolean(s.clientId.trim() && s.clientSecret.trim() && s.refreshToken.trim())
		);
	}

	dispose() {
		this.disposed = true;
		this.clearCachedAccessToken();
	}

	private check(generation: number) {
		if (this.disposed || generation !== this.generation)
			throw new Error('Google authorization cancelled.');
	}

	async getAccountId(refresh = false): Promise<string> {
		const fingerprint = this.syncCredentials();
		if (!refresh && this.accountId && this.accountFingerprint === fingerprint) return this.accountId;
		const generation = this.generation;
		const token = await this.getAccessToken();
		this.check(generation);
		const verifiedFingerprint = this.readCredentialFingerprint();
		const response = await authRequest<{ user?: { permissionId?: string } }>({
			url: 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId)',
			headers: { Authorization: 'Bearer ' + token },
		});
		this.check(generation);
		const id = response?.user?.permissionId;
		if (!id) throw new Error('Unable to verify the Google account.');
		if (this.readCredentialFingerprint() === verifiedFingerprint) {
			this.accountId = id;
			this.accountFingerprint = verifiedFingerprint;
		}
		return id;
	}

	clearCachedAccessToken(): void {
		this.cancelLogin?.();
		this.generation++;
		this.inFlightRefresh = null;
		this.accountId = '';
		this.accountFingerprint = '';
		this.tokenFingerprint = '';
		this.accessToken = { token: '', expiresAt: 0 };
		this.onCredentialsInvalidated?.();
	}

	async getAccessToken(forceRefresh = false): Promise<string> {
		const fingerprint = this.syncCredentials();
		if (
			!forceRefresh &&
			this.accessToken.token &&
			this.tokenFingerprint === fingerprint &&
			this.accessToken.expiresAt - Date.now() > REFRESH_BUFFER_MS
		) {
			return this.accessToken.token;
		}

		// 并发锁：多个并行请求同时遇到过期时，仅发起一次 refresh
		this.check(this.generation);
		if (!this.inFlightRefresh) {
			const generation = this.generation;
			this.inFlightRefresh = this.refreshAccessToken().finally(() => {
				if (generation === this.generation) this.inFlightRefresh = null;
			});
		}
		return this.inFlightRefresh;
	}

	private async refreshAccessToken(): Promise<string> {
		const { clientId, clientSecret, refreshToken } = this.getSettings();
		if (!clientId.trim() || !clientSecret.trim() || !refreshToken.trim()) {
			throw new AuthError(
				'Missing Google OAuth credentials (Client ID, Client Secret, or Refresh Token).',
				400,
				true,
			);
		}

		const generation = this.generation;
		this.check(generation);
		const data = await authRequest<TokenResponse>({
			url: GOOGLE_TOKEN_URL,
			method: 'POST',
			contentType: 'application/x-www-form-urlencoded',
			body: new URLSearchParams({
				client_id: clientId.trim(),
				client_secret: clientSecret.trim(),
				grant_type: 'refresh_token',
				refresh_token: refreshToken.trim(),
			}).toString(),
		});

		this.check(generation);
		if (!data?.access_token?.trim()) {
			throw new AuthError('Google OAuth response missing access_token.', 500, false);
		}

		// 刷新令牌轮换后，立即清除旧账号缓存与预分配 ID 池，确保下次同步核验账号。
		if (data.refresh_token && data.refresh_token !== refreshToken) {
			this.accountId = '';
			this.accountFingerprint = '';
			await this.onRefreshTokenUpdated(data.refresh_token);
			this.check(generation);
			this.onCredentialsInvalidated?.();
		}

		this.accessToken = {
			token: data.access_token,
			expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
		};
		this.tokenFingerprint = this.readCredentialFingerprint();

		return this.accessToken.token;
	}

	async exchangeAuthorizationCode(
		code: string,
		redirectUri: string,
		codeVerifier?: string,
	): Promise<{ refreshToken: string; accessToken: string }> {
		const { clientId, clientSecret } = this.getSettings();
		if (!clientId.trim() || !clientSecret.trim()) {
			throw new AuthError('Please enter Client ID and Client Secret first.', 400, true);
		}

		const params = new URLSearchParams({
			client_id: clientId.trim(),
			client_secret: clientSecret.trim(),
			code: code.trim(),
			grant_type: 'authorization_code',
			redirect_uri: redirectUri,
		});
		if (codeVerifier) {
			params.set('code_verifier', codeVerifier);
		}

		const generation = this.generation;
		this.check(generation);
		const data = await authRequest<TokenResponse>({
			url: GOOGLE_TOKEN_URL,
			method: 'POST',
			contentType: 'application/x-www-form-urlencoded',
			body: params.toString(),
		});

		this.check(generation);
		if (!data?.refresh_token?.trim()) {
			throw new AuthError(
				'Google did not return a refresh_token. Please revoke previous access or re-authorize with consent.',
				400,
				true,
			);
		}

		this.accountId = '';
		this.accountFingerprint = '';
		await this.onRefreshTokenUpdated(data.refresh_token);
		this.check(generation);
		this.accessToken = {
			token: data.access_token,
			expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
		};
		this.tokenFingerprint = this.readCredentialFingerprint();
		this.onCredentialsInvalidated?.();

		return {
			refreshToken: data.refresh_token,
			accessToken: data.access_token,
		};
	}

	/**
	 * 桌面端一键浏览器 OAuth 登录：在 127.0.0.1 随机空闲端口启动一次性回调服务。
	 * 移动端不会调用此方法，避免触碰 Node API。
	 */
	async authorizeDesktop(chinese = false): Promise<string> {
		if (!Platform.isDesktopApp) {
			throw new AuthError(
				'Interactive browser OAuth is only available on desktop. On mobile, paste credentials exported from desktop.',
				400,
				true,
			);
		}

		const { clientId, clientSecret, oauthScope } = this.getSettings();
		if (!clientId.trim() || !clientSecret.trim()) {
			throw new AuthError('Please fill in Client ID and Client Secret before signing in.', 400, true);
		}

		const nodeRequire = (window as unknown as { require?: (id: string) => unknown }).require;
		if (!nodeRequire) {
			throw new AuthError('Desktop Node runtime is unavailable for local OAuth callback.', 500, true);
		}

		const http = nodeRequire('http') as NodeHttpModule;
		this.clearCachedAccessToken();
		const generation = this.generation;
		const { verifier, challenge } = await createPkcePair();
		this.check(generation);
		const state = generateRandomToken(16);

		return new Promise<string>((resolve, reject) => {
			let settled = false;
			let exchanging = false;
			let redirectUri = '';

			const finish = (err: Error | null, refreshToken?: string) => {
				if (settled) return;
				settled = true;
				this.cancelLogin = undefined;
				window.clearTimeout(timer);
				try {
					server.close();
				} catch {
					// ignore
				}
				if (err) {
					this.generation++;
					reject(err);
				} else resolve(refreshToken as string);
			};

			const server = http.createServer((req, res) => {
				const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
				if (settled || exchanging || urlObj.pathname !== '/callback') {
					res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
					res.end('Not found');
					return;
				}

				const errorParam = urlObj.searchParams.get('error');
				const returnedState = urlObj.searchParams.get('state');
				const code = urlObj.searchParams.get('code');

				if (errorParam) {
					res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
					res.end(
						chinese ? '<h2>Google 授权失败</h2><p>请关闭此标签页，返回 Obsidian 重试。</p>' : '<h2>Google authorization failed</h2><p>You can close this tab and return to Obsidian.</p>',
					);
					finish(new AuthError('Google sign-in was declined. Try again when ready.', 400, true));
					return;
				}

				if (!code || returnedState !== state) {
					res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
					res.end(chinese ? '<h2>授权回调无效</h2><p>请求状态不匹配或缺少授权码。</p>' : '<h2>Invalid OAuth callback</h2><p>State mismatch or missing code.</p>');
					finish(new AuthError('Invalid OAuth callback state or missing code.', 400, true));
					return;
				}

				exchanging = true;
				res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
				res.end(chinese ? '<h2>已收到授权</h2><p>请返回 Obsidian 核实登录结果。</p>' : '<h2>Authorization received</h2><p>Return to Obsidian to verify sign-in.</p>');

				void this.exchangeAuthorizationCode(code, redirectUri, verifier)
					.then(({ refreshToken }) => finish(null, refreshToken))
					.catch((err: unknown) => finish(err instanceof Error ? err : new Error(String(err))));
			});

			server.on('error', (err) => {
				finish(
					err instanceof Error ? err : new Error(`Local OAuth callback server error: ${String(err)}`),
				);
			});

			this.cancelLogin = () => finish(new Error('Google sign-in cancelled.'));
			const timer = window.setTimeout(() => {
				finish(new AuthError(
					`Sign-in timed out after ${AUTH_TIMEOUT_MINUTES} minutes. Close the old browser tab and select “Sign in with Google” again in Obsidian.`,
					408,
					false,
				));
			}, AUTH_TIMEOUT_MINUTES * 60_000);

			server.listen(0, '127.0.0.1', () => {
				if (settled) return;
				const addr = server.address();
				const port = typeof addr === 'object' && addr ? addr.port : 0;
				if (!port) {
					finish(new Error('Could not bind local OAuth callback port.'));
					return;
				}
				redirectUri = `http://127.0.0.1:${port}/callback`;
				const authUrl = new URL(GOOGLE_AUTH_URL);
				authUrl.searchParams.set('client_id', clientId.trim());
				authUrl.searchParams.set('redirect_uri', redirectUri);
				authUrl.searchParams.set('response_type', 'code');
				authUrl.searchParams.set('scope', SCOPE_URLS[oauthScope]);
				authUrl.searchParams.set('access_type', 'offline');
				authUrl.searchParams.set('prompt', 'consent');
				authUrl.searchParams.set('state', state);
				authUrl.searchParams.set('code_challenge', challenge);
				authUrl.searchParams.set('code_challenge_method', 'S256');

				window.open(authUrl.toString());
			});
		});
	}
}
