/**
 * The change form the permission screens post: which permission, Allow / Block /
 * Use the default, an optional reason, and (personal overrides) an optional end
 * date. Validated here; the API checks the rules (ceilings, who may edit what).
 */
export type PermissionChange = {
	permission: string;
	effect: 'GRANT' | 'REVOKE' | 'DEFAULT';
	reason: string | null;
	expiresAt: string | null;
};

const EFFECTS = new Set(['GRANT', 'REVOKE', 'DEFAULT']);

/**
 * An end date (YYYY-MM-DD) means "through that day" in New York time; stored as
 * the instant that day ends. EST offset on purpose: during daylight time it
 * runs an hour past midnight, never ends early.
 */
export function endOfDay(date: string): string {
	return new Date(`${date}T23:59:59.999-05:00`).toISOString();
}

export function parseChangeForm(
	form: FormData,
	opts: { withExpiry?: boolean; now?: Date } = {}
): { ok: true; change: PermissionChange } | { ok: false; message: string } {
	const permission = String(form.get('permission') ?? '').trim();
	const effect = String(form.get('effect') ?? '');
	const reason = String(form.get('reason') ?? '').trim();
	const until = String(form.get('expiresOn') ?? '').trim();

	if (!/^[a-z]+(\.[a-zA-Z]+)+$/.test(permission)) return { ok: false, message: 'Choose a permission.' };
	if (!EFFECTS.has(effect)) return { ok: false, message: 'Choose allow, block or the default.' };
	if (reason.length > 500) return { ok: false, message: 'Keep the reason under 500 characters.' };

	let expiresAt: string | null = null;
	if (opts.withExpiry && until && effect !== 'DEFAULT') {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || Number.isNaN(Date.parse(until))) return { ok: false, message: 'That end date isn’t valid.' };
		expiresAt = endOfDay(until);
		if (Date.parse(expiresAt) <= (opts.now ?? new Date()).getTime()) return { ok: false, message: 'The end date has to be in the future.' };
	}

	return { ok: true, change: { permission, effect: effect as PermissionChange['effect'], reason: reason || null, expiresAt } };
}
