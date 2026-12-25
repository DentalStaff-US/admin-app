/**
 * An ADMIN's effective permissions, from platform-api.
 *
 * The API is the single place permissions are resolved (role defaults, the
 * rules a SUPERADMIN sets for a role, a person's own overrides). hooks.server.ts
 * calls this for ADMIN users and puts the result on `locals.user.permissions`;
 * `can()` then uses it instead of this app's built-in defaults.
 *
 * - SUPERADMIN holds everything: no call. Other roles have no admin permissions.
 * - Cached per user for CACHE_MS, matching the API's own role-rule cache, so a
 *   page doesn't wait on the API every time. A change made from this app's
 *   screens clears that user (or everyone, for a role rule) at once.
 * - If the API can't be reached, null: `can()` falls back to the built-in ADMIN
 *   defaults (owner's decision 2026-12-04). Logged at most once a minute.
 */
import type { RequestEvent } from '@sveltejs/kit';
import { fromApiPermissions, type Permission } from '$lib/authz';
import { api, unwrap } from '$lib/server/api';

export const CACHE_MS = 30_000;
const WARN_EVERY_MS = 60_000;

type Entry = { permissions: Permission[]; at: number };
const cache = new Map<string, Entry>();
let lastWarnAt = 0;

export type Fetcher = (event: RequestEvent) => Promise<string[]>;

const fetchFromApi: Fetcher = async (event) => unwrap(await api(event, 'admin').GET('/me')).permissions;

export async function loadAdminPermissions(
	event: RequestEvent,
	opts: { fetch?: Fetcher; now?: () => number } = {}
): Promise<Permission[] | null> {
	const user = event.locals.user;
	if (user?.role !== 'ADMIN') return null;
	const now = (opts.now ?? Date.now)();
	const hit = cache.get(user.id);
	if (hit && now - hit.at < CACHE_MS) return hit.permissions;
	try {
		const permissions = fromApiPermissions(await (opts.fetch ?? fetchFromApi)(event));
		cache.set(user.id, { permissions, at: now });
		return permissions;
	} catch (err) {
		if (now - lastWarnAt > WARN_EVERY_MS) {
			lastWarnAt = now;
			console.warn('[authz] platform-api unavailable; ADMIN permissions fall back to the built-in defaults', err);
		}
		return null;
	}
}

/** After a change: one user, or everyone (a role rule touches every ADMIN). */
export function forgetAdminPermissions(userId?: string): void {
	if (userId) cache.delete(userId);
	else cache.clear();
}
