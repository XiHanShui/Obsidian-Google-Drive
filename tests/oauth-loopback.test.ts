import * as http from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { GoogleAuthManager } from '../src/drive/auth';
import { DEFAULT_SETTINGS } from '../src/types';

vi.mock('obsidian', () => ({ Platform: { isDesktopApp: true }, requestUrl: vi.fn() }));

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

async function startLogin() {
	const auth = new GoogleAuthManager(
		() => ({ ...DEFAULT_SETTINGS, clientId: 'fixture', clientSecret: 'fixture' }),
		vi.fn(),
	);
	const exchange = vi.spyOn(auth, 'exchangeAuthorizationCode')
		.mockResolvedValue({ accessToken: 'fake', refreshToken: 'test' });
	const opened = new Promise<URL>((resolve) => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		vi.stubGlobal('window', {
			require: () => http,
			setTimeout, clearTimeout,
			open: (url: string) => resolve(new URL(url)),
		});
	});
	const result = auth.authorizeDesktop().catch((error: unknown) => error);
	const params = (await opened).searchParams;
	const callback = new URL(params.get('redirect_uri')!);
	expect(callback.hostname).toBe('127.0.0.1');
	callback.searchParams.set('state', params.get('state')!);
	callback.searchParams.set('code', 'fixture');
	return { auth, callback, result, exchange };
}

function visit(callback: URL) {
	return new Promise<number | undefined>((resolve, reject) => {
		http.get(callback, { agent: false }, (response) => {
			response.resume();
			resolve(response.statusCode);
		}).on('error', reject);
	});
}

it.each([179_000, 183_000])('accepts a desktop callback after %i ms on the consent screen', async (delay) => {
	const { auth, callback, result, exchange } = await startLogin();
	try {
		vi.advanceTimersByTime(delay);
		expect(await visit(callback)).toBe(200);
		expect(await result).toBe('test');
		expect(exchange).toHaveBeenCalledOnce();
	} finally {
		auth.dispose();
	}
});

it('closes the listener and gives retry instructions after ten minutes', async () => {
	const { auth, callback, result, exchange } = await startLogin();
	try {
		vi.advanceTimersByTime(600_000);
		const error = await result;
		expect(error).toMatchObject({ status: 408 });
		expect(String(error)).toContain('Sign in with Google');
		await expect(visit(callback)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
		expect(exchange).not.toHaveBeenCalled();
	} finally {
		auth.dispose();
	}
});

it('closes the listener immediately when the user dismisses setup', async () => {
	const { auth, callback, result, exchange } = await startLogin();
	auth.dispose();
	expect(await result).toMatchObject({ message: 'Google sign-in cancelled.' });
	await expect(visit(callback)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
	expect(exchange).not.toHaveBeenCalled();
});

it('uses a new callback on retry and invalidates the earlier login', async () => {
	const { auth, callback, result, exchange } = await startLogin();
	try {
		const opened = new Promise<URL>((resolve) => {
			window.open = (url) => { resolve(new URL(String(url))); return null; };
		});
		const retry = auth.authorizeDesktop();
		const params = (await opened).searchParams;
		expect(await result).toMatchObject({ message: 'Google sign-in cancelled.' });
		expect(params.get('state')).not.toBe(callback.searchParams.get('state'));
		const next = new URL(params.get('redirect_uri')!);
		next.searchParams.set('state', params.get('state')!);
		next.searchParams.set('code', 'fixture');
		expect(await visit(next)).toBe(200);
		expect(await retry).toBe('test');
		expect(exchange).toHaveBeenCalledOnce();
	} finally {
		auth.dispose();
	}
});
