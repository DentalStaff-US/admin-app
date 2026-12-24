/**
 * Referral resolution at signup — the glue between the cookie, the link, what
 * the person typed, the DB, and the pure `decideAttribution` decision.
 *
 * Returns a DECISION, not a write. The caller performs the write, so the admin
 * app can do it inside the same transaction that patches role/verified (making
 * "fully set up and attributed, or neither" atomic), while the candidate app
 * calls it over the external API.
 *
 * Order: the cookie (first touch), then `?ref=` on the signup request, then the
 * optional "Referral code or partner's email" field. A link that resolves to a
 * real code always wins; one that resolves to nothing (a typo'd URL) falls
 * through to what they typed.
 */
import { parseRefCookie } from '$lib/server/affiliate/cookie';
import { decideAttribution, type AttributionDecision } from '$lib/server/affiliate/attribution';
import { parseReferralEntry } from '$lib/server/affiliate/referralEntry';
import { recordAction } from '$lib/server/audit/audit';
import { resolveAffiliateByEmail, resolveCode, hasReferral } from '$lib/server/database/queries/affiliates';
import { logger } from '$lib/server/logger';

/** SKIP reason when they typed something that matches no code or partner. */
export const ENTERED_REFERRAL_NOT_FOUND = 'ENTERED_REFERRAL_NOT_FOUND';

export async function resolveReferralForSignup(input: {
	cookieValue: string | null | undefined;
	urlCode: string | null;
	/** Raw text from the signup form's optional referral field. */
	enteredReferral?: string | null;
	hasInvite: boolean;
	signupUserId: string;
	signupEmail: string;
	signupRole: string;
}): Promise<AttributionDecision> {
	try {
		const base = {
			hasInvite: input.hasInvite,
			alreadyAttributed: await hasReferral(input.signupUserId),
			signupUserId: input.signupUserId,
			signupEmail: input.signupEmail,
			signupRole: input.signupRole,
			clickId: null
		};

		const cookie = parseRefCookie(input.cookieValue);
		const linkCode = cookie?.code ?? input.urlCode ?? null;
		if (linkCode) {
			const resolved = await resolveCode(linkCode);
			if (resolved) {
				return decideAttribution({
					...base,
					cookieCode: cookie?.code ?? null,
					urlCode: input.urlCode,
					firstTouchAt: cookie?.firstTouchAt ?? null,
					affiliate: resolved.affiliate,
					code: resolved.code
				});
			}
		}

		const typed = input.enteredReferral?.trim();
		if (!typed) return { action: 'SKIP', reason: linkCode ? 'UNKNOWN_CODE' : 'NO_REFERRAL_CODE' };

		const entry = parseReferralEntry(typed);
		const resolved = !entry
			? null
			: entry.kind === 'CODE'
				? await resolveCode(entry.code)
				: await resolveAffiliateByEmail(entry.email);
		if (!entry || !resolved) return { action: 'SKIP', reason: ENTERED_REFERRAL_NOT_FOUND };

		return decideAttribution({
			...base,
			cookieCode: null,
			urlCode: null,
			enteredCode: entry.kind === 'CODE' ? entry.code : resolved.code.id,
			firstTouchAt: null,
			affiliate: resolved.affiliate,
			code: { id: resolved.code.id, active: resolved.code.active }
		});
	} catch (err) {
		// A broken referral must never block a signup.
		logger.error('affiliate referral resolution failed at signup', {
			error: err,
			userId: input.signupUserId
		});
		return { action: 'SKIP', reason: 'RESOLUTION_ERROR' };
	}
}

/**
 * They typed a referral we couldn't match. Keep what they typed on the account's
 * history so an admin can link the right affiliate by hand (Referred by → Change)
 * instead of the entry vanishing. Never throws.
 */
export async function noteUnmatchedReferral(userId: string, entered: string): Promise<void> {
	try {
		await recordAction({
			entityType: 'USERS',
			entityId: userId,
			action: 'UPDATE',
			actor: userId,
			before: { referralEntered: null },
			after: { referralEntered: entered.trim().slice(0, 300) },
			metadata: { field: 'affiliate', outcome: 'UNMATCHED_AT_SIGNUP' }
		});
		logger.info('affiliate referral entered at signup did not match', { userId });
	} catch (err) {
		logger.error('could not record an unmatched referral entry', { error: err, userId });
	}
}

/** The line added to the signup confirmation when their entry matched nothing. */
export const UNMATCHED_REFERRAL_MESSAGE =
	"We couldn't match the referral code or email you entered. Your account is fine; ask the person who referred you to contact us and we'll link it.";
