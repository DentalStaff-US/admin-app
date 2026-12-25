// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { ApiError, createApiClient, parseSigningKey, signAppToken, toApiError, unwrap } from './core';

function testKey(kid = 'admin-test') {
	const { privateKey } = generateKeyPairSync('ed25519');
	const jwk = privateKey.export({ format: 'jwk' });
	return { json: JSON.stringify({ ...jwk, kid, alg: 'EdDSA' }), key: parseSigningKey(JSON.stringify({ ...jwk, kid })) };
}

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

describe('parseSigningKey', () => {
	it('accepts the gen:issuer-key private JWK', () => {
		expect(testKey('admin-2026-12').key.kid).toBe('admin-2026-12');
	});
	it('refuses without echoing the value', () => {
		expect(() => parseSigningKey(undefined)).toThrow(/not set/);
		expect(() => parseSigningKey('{oops')).toThrow(/not valid JSON/);
		expect(() => parseSigningKey(JSON.stringify({ kty: 'RSA', d: 'secret-value' }))).toThrow(/Ed25519 private JWK/);
		try {
			parseSigningKey(JSON.stringify({ kty: 'RSA', d: 'secret-value' }));
		} catch (e) {
			expect(String(e)).not.toContain('secret-value');
		}
	});
});

describe('signAppToken', () => {
	it('is an EdDSA JWT the API accepts: iss, aud, sub, jti, short exp, act only when impersonating', () => {
		const { key } = testKey();
		const now = Date.UTC(2026, 11, 3, 12);
		const token = signAppToken(key, { userId: 'u1', actorUserId: 'admin-9' }, now);
		const [h, p, s] = token.split('.');
		expect(decode(h!)).toEqual({ alg: 'EdDSA', kid: 'admin-test', typ: 'JWT' });
		const claims = decode(p!);
		expect(claims).toMatchObject({ iss: 'admin-app', aud: 'platform-api', sub: 'u1', act: 'admin-9', iat: now / 1000, exp: now / 1000 + 60 });
		expect(claims.jti).toMatch(/^[0-9a-f-]{36}$/);
		expect(verify(null, Buffer.from(`${h}.${p}`), createPublicKey(key.key), Buffer.from(s!, 'base64url'))).toBe(true);

		expect(decode(signAppToken(key, { userId: 'u1' }).split('.')[1]!)).not.toHaveProperty('act');
		expect(decode(signAppToken(key, { userId: 'u1', actorUserId: 'u1' }).split('.')[1]!)).not.toHaveProperty('act');
	});
});

describe('createApiClient', () => {
	const ok = () => new Response(JSON.stringify({ userId: 'u1' }), { status: 200, headers: { 'content-type': 'application/json' } });

	it('signs every call, forwards the end user’s IP and browser, targets /v1/<surface>', async () => {
		const { key } = testKey();
		const fetch = vi.fn(async (_r: Request) => ok());
		const api = createApiClient('admin', { userId: 'u1', ip: '203.0.113.5', userAgent: 'UA/1', requestId: 'req-12345678' }, { baseUrl: 'https://api.test/', signingKey: key, fetch });
		await api.GET('/me');
		const req = fetch.mock.calls[0]![0];
		expect(req.url).toBe('https://api.test/v1/admin/me');
		expect(req.headers.get('authorization')).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
		expect(req.headers.get('x-dtss-client-ip')).toBe('203.0.113.5');
		expect(req.headers.get('x-dtss-client-ua')).toBe('UA/1');
		expect(req.headers.get('x-request-id')).toBe('req-12345678');

		await api.GET('/me');
		expect(fetch.mock.calls[1]![0].headers.get('authorization')).not.toBe(req.headers.get('authorization')); // fresh token per call
	});

	it('sends no token or forwarded headers to /v1/public', async () => {
		const fetch = vi.fn(async (_r: Request) => ok());
		const api = createApiClient('public', { userId: null, ip: '203.0.113.5' }, { baseUrl: 'https://api.test', signingKey: null, fetch });
		await api.GET('/taxonomy/occupations');
		const req = fetch.mock.calls[0]![0];
		expect(req.headers.get('authorization')).toBeNull();
		expect(req.headers.get('x-dtss-client-ip')).toBeNull();
	});

	it('calls the system surface as this app itself (service:admin-app), with no user headers', async () => {
		const { key } = testKey();
		const fetch = vi.fn(async (_r: Request) => ok());
		const api = createApiClient('system', { userId: null, asService: true, ip: '203.0.113.5' }, { baseUrl: 'https://api.test', signingKey: key, fetch });
		await api.POST('/payments/jobs/sync');
		const req = fetch.mock.calls[0]![0];
		expect(req.url).toBe('https://api.test/v1/system/payments/jobs/sync');
		const payload = decode(req.headers.get('authorization')!.slice(7).split('.')[1]!);
		expect(payload).toMatchObject({ iss: 'admin-app', sub: 'service:admin-app' });
		expect(payload).not.toHaveProperty('act');
		expect(req.headers.get('x-dtss-client-ip')).toBeNull();
	});

	it('refuses to call a signed-in surface without a user or a key', async () => {
		const fetch = vi.fn(async (_r: Request) => ok());
		await expect(createApiClient('admin', { userId: null }, { baseUrl: 'https://api.test', signingKey: testKey().key, fetch }).GET('/me')).rejects.toThrow(/signed-in user/);
		await expect(createApiClient('admin', { userId: 'u1' }, { baseUrl: 'https://api.test', signingKey: null, fetch }).GET('/me')).rejects.toThrow(/SIGNING_KEY/);
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe('unwrap / ApiError', () => {
	it('returns data on success', () => {
		expect(unwrap({ data: { a: 1 }, response: new Response(null, { status: 200 }) })).toEqual({ a: 1 });
	});

	it('throws the API’s error envelope as ApiError, WRONG_APP details included', () => {
		const body = { error: { code: 'WRONG_APP', message: 'This account uses a different app', requestId: 'r1', details: { homeApp: 'candidate-app', homeSurface: 'pro', redirectUrl: 'https://pro.test', endSession: true } } };
		try {
			unwrap({ error: body, response: new Response(null, { status: 403 }) });
			expect.unreachable();
		} catch (e) {
			expect(e).toBeInstanceOf(ApiError);
			const err = e as ApiError;
			expect([err.status, err.code, err.requestId]).toEqual([403, 'WRONG_APP', 'r1']);
			expect(err.wrongApp).toEqual({ homeApp: 'candidate-app', homeSurface: 'pro', redirectUrl: 'https://pro.test', endSession: true });
		}
	});

	it('a non-envelope failure still becomes an ApiError', () => {
		const err = toApiError(502, 'Bad gateway', 'r2');
		expect([err.code, err.requestId, err.wrongApp]).toEqual(['INTERNAL', 'r2', null]);
	});
});
