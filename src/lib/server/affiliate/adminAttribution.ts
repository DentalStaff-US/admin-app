/**
 * Admin control over who referred a user: link, move or unlink.
 *
 * A referral row is unique per referred user, so a move rewrites that row in
 * place (source MANUAL) and an unlink marks it REJECTED rather than deleting it:
 * commission events point at the row and must keep their target. Commission
 * already accrued stays with whoever earned it; only invoices paid after the
 * change follow the new link (accrual reads the referral at payment time and
 * never accrues one side of an invoice twice). The before/after of every change
 * is in action_history, so the row itself doesn't need a history.
 *
 * `decideAdminAttribution` holds all the rules and is pure;
 * `setReferralForUser` loads, locks, writes and records.
 */
import { and, asc, eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import db from '$lib/server/database/drizzle';
import { affiliateProfileTable, affiliateReferralTable } from '$lib/server/database/schemas/affiliate';
import { userTable } from '$lib/server/database/schemas/auth';
import { recordAction, type AuditActor } from '$lib/server/audit/audit';
import { USER_ROLES } from '$lib/config/constants';

export type ReferralStatus = 'PENDING' | 'QUALIFIED' | 'REJECTED';

/** Only practices (the account owner) and professionals can be referred. */
export const REFERRABLE_ROLES: readonly string[] = [USER_ROLES.CLIENT, USER_ROLES.CANDIDATE];

/** Prefix on rejected_reason for a link an admin removed. */
export const REMOVED_BY_ADMIN = 'REMOVED_BY_ADMIN';

export type AdminAttributionInput = {
	referredUserId: string;
	referredRole: string;
	/** The user's referral row, if any. */
	current: { affiliateId: string; status: ReferralStatus } | null;
	/** null = remove the link. */
	target: { affiliateId: string; affiliateUserId: string } | null;
};

export type AdminAttributionDecision =
	| { kind: 'INSERT'; outcome: 'LINKED' }
	| { kind: 'UPDATE'; outcome: 'LINKED' | 'MOVED' }
	| { kind: 'UNLINK'; outcome: 'UNLINKED' }
	| { kind: 'NOOP'; reason: 'ALREADY_LINKED' | 'NOT_LINKED' }
	| { kind: 'REFUSE'; reason: 'NOT_REFERRABLE' | 'SELF_REFERRAL' };

/** A referral that earns or is waiting to (PENDING = flagged for review). */
const isLive = (status: ReferralStatus) => status !== 'REJECTED';

export function decideAdminAttribution(input: AdminAttributionInput): AdminAttributionDecision {
	if (!REFERRABLE_ROLES.includes(input.referredRole)) return { kind: 'REFUSE', reason: 'NOT_REFERRABLE' };

	const { current, target } = input;
	if (!target) {
		return current && isLive(current.status) ? { kind: 'UNLINK', outcome: 'UNLINKED' } : { kind: 'NOOP', reason: 'NOT_LINKED' };
	}
	if (target.affiliateUserId === input.referredUserId) return { kind: 'REFUSE', reason: 'SELF_REFERRAL' };
	if (!current) return { kind: 'INSERT', outcome: 'LINKED' };
	if (current.affiliateId === target.affiliateId) {
		// Same affiliate: a flagged or removed link is confirmed; a live one is left alone.
		return current.status === 'QUALIFIED' ? { kind: 'NOOP', reason: 'ALREADY_LINKED' } : { kind: 'UPDATE', outcome: 'LINKED' };
	}
	return { kind: 'UPDATE', outcome: isLive(current.status) ? 'MOVED' : 'LINKED' };
}

export type AffiliateRef = { affiliateId: string; pid: number | null; name: string | null };

export type SetReferralResult =
	| { ok: true; outcome: 'LINKED' | 'MOVED' | 'UNLINKED' | 'UNCHANGED'; from: AffiliateRef | null; to: AffiliateRef | null }
	/** A move needs an explicit yes: commission on future invoices changes hands. */
	| { ok: false; reason: 'CONFIRM_MOVE'; from: AffiliateRef }
	| { ok: false; reason: 'NOT_REFERRABLE' | 'SELF_REFERRAL' | 'USER_NOT_FOUND' | 'AFFILIATE_NOT_FOUND' };

/** "#12 Jane Doe", for messages. */
export function affiliateLabel(a: Pick<AffiliateRef, 'pid' | 'name'> | null): string {
	if (!a) return 'no affiliate';
	return [a.pid != null ? `#${a.pid}` : null, a.name].filter(Boolean).join(' ') || 'an affiliate';
}

async function affiliateRef(tx: Pick<typeof db, 'select'>, affiliateId: string): Promise<(AffiliateRef & { userId: string }) | null> {
	const [row] = await tx
		.select({ affiliateId: affiliateProfileTable.id, pid: affiliateProfileTable.pid, userId: affiliateProfileTable.userId, name: userTable.name })
		.from(affiliateProfileTable)
		.innerJoin(userTable, eq(affiliateProfileTable.userId, userTable.id))
		.where(eq(affiliateProfileTable.id, affiliateId))
		.limit(1);
	return row ?? null;
}

const plainRef = (r: (AffiliateRef & { userId: string }) | null): AffiliateRef | null =>
	r ? { affiliateId: r.affiliateId, pid: r.pid, name: r.name } : null;

/**
 * Link `referredUserId` to `affiliateId`, move them to it, or (affiliateId null)
 * remove their link. `reason` is required and lands in action_history.
 */
export async function setReferralForUser(input: {
	referredUserId: string;
	affiliateId: string | null;
	reason: string;
	confirmMove?: boolean;
	actor?: AuditActor | string | null;
}): Promise<SetReferralResult> {
	return db.transaction(async (tx) => {
		const [user] = await tx
			.select({ id: userTable.id, role: userTable.role })
			.from(userTable)
			.where(eq(userTable.id, input.referredUserId))
			.limit(1);
		if (!user) return { ok: false, reason: 'USER_NOT_FOUND' } as const;

		const [current] = await tx
			.select({ id: affiliateReferralTable.id, affiliateId: affiliateReferralTable.affiliateId, status: affiliateReferralTable.status })
			.from(affiliateReferralTable)
			.where(eq(affiliateReferralTable.referredUserId, user.id))
			.for('update');

		const target = input.affiliateId ? await affiliateRef(tx, input.affiliateId) : null;
		if (input.affiliateId && !target) return { ok: false, reason: 'AFFILIATE_NOT_FOUND' } as const;
		const from = current ? await affiliateRef(tx, current.affiliateId) : null;

		const decision = decideAdminAttribution({
			referredUserId: user.id,
			referredRole: user.role ?? '',
			current: current ? { affiliateId: current.affiliateId, status: current.status } : null,
			target: target ? { affiliateId: target.affiliateId, affiliateUserId: target.userId } : null
		});

		if (decision.kind === 'REFUSE') return { ok: false, reason: decision.reason } as const;
		if (decision.kind === 'NOOP') {
			return { ok: true, outcome: 'UNCHANGED', from: plainRef(from), to: plainRef(target) } as const;
		}
		if (decision.outcome === 'MOVED' && !input.confirmMove && from) {
			return { ok: false, reason: 'CONFIRM_MOVE', from: plainRef(from)! } as const;
		}

		const now = new Date();
		if (decision.kind === 'INSERT') {
			await tx.insert(affiliateReferralTable).values({
				id: nanoid(),
				affiliateId: target!.affiliateId,
				referredUserId: user.id,
				referredRole: user.role ?? '',
				attributionSource: 'MANUAL',
				status: 'QUALIFIED'
			});
		} else if (decision.kind === 'UPDATE') {
			await tx
				.update(affiliateReferralTable)
				.set({
					affiliateId: target!.affiliateId,
					codeId: null,
					clickId: null,
					firstTouchAt: null,
					attributionSource: 'MANUAL',
					status: 'QUALIFIED',
					flaggedReason: null,
					rejectedReason: null,
					updatedAt: now
				})
				.where(and(eq(affiliateReferralTable.id, current!.id)));
		} else {
			await tx
				.update(affiliateReferralTable)
				.set({ status: 'REJECTED', rejectedReason: `${REMOVED_BY_ADMIN}: ${input.reason}`.slice(0, 500), updatedAt: now })
				.where(eq(affiliateReferralTable.id, current!.id));
		}

		const live = current && current.status !== 'REJECTED';
		await recordAction({
			entityType: 'USERS',
			entityId: user.id,
			action: 'UPDATE',
			actor: input.actor,
			before: { affiliateId: live ? current!.affiliateId : null, referralStatus: current?.status ?? null },
			after: { affiliateId: target?.affiliateId ?? null, referralStatus: decision.kind === 'UNLINK' ? 'REJECTED' : 'QUALIFIED' },
			metadata: { field: 'affiliate', outcome: decision.outcome, reason: input.reason },
			tx
		});

		return { ok: true, outcome: decision.outcome, from: live ? plainRef(from) : null, to: plainRef(target) } as const;
	});
}

/** Who referred this user, if anyone (live links only). */
export async function getReferralForUser(userId: string) {
	const [row] = await db
		.select({
			affiliateId: affiliateReferralTable.affiliateId,
			status: affiliateReferralTable.status,
			source: affiliateReferralTable.attributionSource,
			pid: affiliateProfileTable.pid,
			name: userTable.name
		})
		.from(affiliateReferralTable)
		.innerJoin(affiliateProfileTable, eq(affiliateReferralTable.affiliateId, affiliateProfileTable.id))
		.innerJoin(userTable, eq(affiliateProfileTable.userId, userTable.id))
		.where(eq(affiliateReferralTable.referredUserId, userId))
		.limit(1);
	return row && row.status !== 'REJECTED' ? row : null;
}

/** Every affiliate, for the "Referred by" picker. */
export async function listAffiliateOptions() {
	return db
		.select({ id: affiliateProfileTable.id, pid: affiliateProfileTable.pid, name: userTable.name, status: affiliateProfileTable.status })
		.from(affiliateProfileTable)
		.innerJoin(userTable, eq(affiliateProfileTable.userId, userTable.id))
		.orderBy(asc(affiliateProfileTable.pid));
}

/** The user an admin typed into "Add referral", by login email. */
export async function findReferrableUserByEmail(email: string) {
	const [row] = await db
		.select({ id: userTable.id, name: userTable.name, email: userTable.email, role: userTable.role })
		.from(userTable)
		.where(eq(userTable.email, email.trim().toLowerCase()))
		.limit(1);
	return row ?? null;
}

/** The flash message for a result, shared by every page that offers this. */
export function referralResultMessage(result: SetReferralResult, who: string): { type: 'success' | 'error'; message: string } {
	if (!result.ok) {
		const message = {
			CONFIRM_MOVE: `${who} is referred by ${affiliateLabel(result.ok === false && 'from' in result ? result.from : null)}. Confirm to move them.`,
			NOT_REFERRABLE: 'Only practices (the account owner) and professionals can be referred.',
			SELF_REFERRAL: "An affiliate can't be linked to their own account.",
			USER_NOT_FOUND: 'No account with that email.',
			AFFILIATE_NOT_FOUND: 'That affiliate no longer exists.'
		}[result.reason];
		return { type: 'error', message };
	}
	const message = {
		LINKED: `${who} is now referred by ${affiliateLabel(result.to)}.`,
		MOVED: `${who} moved from ${affiliateLabel(result.from)} to ${affiliateLabel(result.to)}. Invoices paid from now on earn for the new affiliate.`,
		UNLINKED: `${who} is no longer referred by ${affiliateLabel(result.from)}.`,
		UNCHANGED: `No change: ${who} is already ${result.to ? `referred by ${affiliateLabel(result.to)}` : 'unreferred'}.`
	}[result.outcome];
	return { type: 'success', message };
}
