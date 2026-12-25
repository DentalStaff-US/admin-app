/**
 * Calling platform-api from this app's server: framework-free, so it is
 * testable on its own. `index.ts` wires it to SvelteKit (signed-in user,
 * impersonation, client IP, env).
 *
 * Every call carries a fresh app token (platform-api `platform/auth`):
 * EdDSA, aud `platform-api`, iss `admin-app`, ≤120 s, `act` when an admin is
 * acting as the user. The API reloads the user itself; the token only says
 * who is asking. The end user's IP and browser go on x-dtss-client-* headers,
 * which the API trusts only from a verified app.
 */
import { createPrivateKey, randomUUID, sign, type KeyObject } from 'node:crypto';
import createClient, { type Client, type Middleware } from 'openapi-fetch';
import type { paths as AdminPaths } from './generated/admin';
import type { paths as PracticePaths } from './generated/practice';
import type { paths as PublicPaths } from './generated/public';
import type { paths as SystemPaths } from './generated/system';

export type Surface = 'admin' | 'practice' | 'public' | 'system';
type PathsFor = { admin: AdminPaths; practice: PracticePaths; public: PublicPaths; system: SystemPaths };

/** The subject this app uses when it calls the system surface as itself (cron, billing). */
export const SERVICE_SUBJECT = 'service:admin-app';
export type ApiClient<S extends Surface> = Client<PathsFor[S]>;

export const ISSUER = 'admin-app';
export const AUDIENCE = 'platform-api';
/** Well under the API's 120 s ceiling, so clock drift never makes a fresh token "too long-lived". */
export const TOKEN_LIFETIME_S = 60;
export const TIMEOUT_MS = 10_000;

/* -------------------------------------------------------------------------- */
/* Signing key and tokens                                                      */
/* -------------------------------------------------------------------------- */

export type SigningKey = { kid: string; key: KeyObject };

/**
 * PLATFORM_API_SIGNING_KEY: the private JWK printed by platform-api
 * `npm run gen:issuer-key -- admin-app` ({ kty: 'OKP', crv: 'Ed25519', d, x, kid }).
 * Throws with a message that never echoes the value.
 */
export function parseSigningKey(json: string | undefined): SigningKey {
	if (!json) throw new Error('PLATFORM_API_SIGNING_KEY is not set');
	let jwk: { kty?: string; crv?: string; d?: string; x?: string; kid?: string };
	try {
		jwk = JSON.parse(json);
	} catch {
		throw new Error('PLATFORM_API_SIGNING_KEY is not valid JSON');
	}
	if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || !jwk.d || !jwk.x || !jwk.kid) {
		throw new Error('PLATFORM_API_SIGNING_KEY must be an Ed25519 private JWK with a kid');
	}
	return { kid: jwk.kid, key: createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: jwk.d, x: jwk.x }, format: 'jwk' }) };
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');

/** A one-request app token for `userId` (and `actorUserId` when an admin acts as them). */
export function signAppToken(key: SigningKey, claims: { userId: string; actorUserId?: string | null }, now: number = Date.now()): string {
	const iat = Math.floor(now / 1000);
	const header = { alg: 'EdDSA', kid: key.kid, typ: 'JWT' };
	const payload = {
		iss: ISSUER,
		aud: AUDIENCE,
		sub: claims.userId,
		jti: randomUUID(),
		iat,
		exp: iat + TOKEN_LIFETIME_S,
		...(claims.actorUserId && claims.actorUserId !== claims.userId ? { act: claims.actorUserId } : {})
	};
	const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
	return `${input}.${b64url(sign(null, Buffer.from(input), key.key))}`;
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

export type WrongAppDetails = { homeApp: string; homeSurface: string; redirectUrl: string | null; endSession: boolean };

/** Any non-2xx from the API, in its one error shape. Branch on `code`, never on `message`. */
export class ApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		readonly requestId: string | null,
		readonly details?: unknown
	) {
		super(message);
		this.name = 'ApiError';
	}

	get wrongApp(): WrongAppDetails | null {
		return this.code === 'WRONG_APP' ? (this.details as WrongAppDetails) : null;
	}
}

type Envelope = { error?: { code?: string; message?: string; requestId?: string; details?: unknown } };

export function toApiError(status: number, body: unknown, requestId: string | null): ApiError {
	const e = (body as Envelope | undefined)?.error;
	return new ApiError(status, e?.code ?? (status >= 500 ? 'INTERNAL' : 'UNKNOWN'), e?.message ?? `platform-api responded ${status}`, e?.requestId ?? requestId, e?.details);
}

/**
 * Returns the data of a successful call, or throws ApiError.
 *
 *   const me = unwrap(await api.GET('/me'));
 */
export function unwrap<T>(result: { data?: T; error?: unknown; response: Response }): T {
	if (result.response.ok && result.data !== undefined) return result.data;
	if (result.response.ok && result.response.status === 204) return undefined as T;
	throw toApiError(result.response.status, result.error, result.response.headers.get('x-request-id'));
}

/* -------------------------------------------------------------------------- */
/* Client                                                                      */
/* -------------------------------------------------------------------------- */

export type Caller = {
	/** The signed-in user; null on the public surface. */
	userId: string | null;
	/** Call as this app itself (system surface): signs `service:admin-app`, no user. */
	asService?: boolean;
	/** The admin acting as this user (impersonation), if any. */
	actorUserId?: string | null;
	ip?: string | null;
	userAgent?: string | null;
	requestId?: string | null;
};

/** `fetch` is for tests and in-process calls; openapi-fetch always passes a Request. */
export type ClientOptions = { baseUrl: string; signingKey: SigningKey | null; fetch?: (input: Request) => Promise<Response>; timeoutMs?: number };

export function createApiClient<S extends Surface>(surface: S, caller: Caller, opts: ClientOptions): ApiClient<S> {
	const client = createClient<PathsFor[S]>({
		baseUrl: `${opts.baseUrl.replace(/\/+$/, '')}/v1/${surface}`,
		...(opts.fetch ? { fetch: opts.fetch } : {})
	});
	const middleware: Middleware = {
		onRequest({ request }) {
			if (surface === 'system' || caller.asService) {
				if (!opts.signingKey) throw new Error('PLATFORM_API_SIGNING_KEY is not set');
				request.headers.set('authorization', `Bearer ${signAppToken(opts.signingKey, { userId: SERVICE_SUBJECT })}`);
			} else if (surface !== 'public') {
				if (!caller.userId) throw new Error(`platform-api /v1/${surface} needs a signed-in user`);
				if (!opts.signingKey) throw new Error('PLATFORM_API_SIGNING_KEY is not set');
				request.headers.set('authorization', `Bearer ${signAppToken(opts.signingKey, { userId: caller.userId, actorUserId: caller.actorUserId })}`);
				if (caller.ip) request.headers.set('x-dtss-client-ip', caller.ip);
				if (caller.userAgent) request.headers.set('x-dtss-client-ua', caller.userAgent);
			}
			if (caller.requestId) request.headers.set('x-request-id', caller.requestId);
			// Callers don't pass their own signal, so the timeout is the only one.
			return new Request(request, { signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS) });
		}
	};
	client.use(middleware);
	return client as ApiClient<S>;
}
