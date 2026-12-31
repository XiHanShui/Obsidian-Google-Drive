import { expect, it } from 'vitest';
import { parseCredentialJson } from '../src/drive/credentials';

const installed = { client_id: ' id ', client_secret: ' secret ', token_uri: 'https://example.invalid' };
const backup = { clientId: 'id', clientSecret: 'secret', refreshToken: 'token' };

it('extracts only the Google desktop client fields, ignoring custom endpoints', () => {
	expect(parseCredentialJson('\uFEFF' + JSON.stringify({ installed }))).toEqual({
		kind: 'google',
		data: { clientId: 'id', clientSecret: 'secret' },
	});
});

it('keeps legacy plugin exports without optional fields readable', () => {
	expect(parseCredentialJson(JSON.stringify(backup))).toEqual({ kind: 'plugin', data: backup });
});

it.each([
	null, [], {}, { installed: null }, { web: installed }, { type: 'service_account' },
	{ installed: { ...installed, client_secret: ' ' } },
	{ installed, ...backup }, { ...backup, refreshToken: 42 },
	{ ...backup, oauthScope: 'unknown' }, { ...backup, remoteFolderName: 5 },
])('rejects unsupported, ambiguous or incomplete JSON (case %#)', (input) => {
	expect(() => parseCredentialJson(JSON.stringify(input))).toThrow();
});

it('does not surface the contents of malformed credentials in parser errors', () => {
	expect(() => parseCredentialJson('sensitive-credential')).toThrow(/^Invalid JSON\./);
});
