/**
 * The "Referred by" section on the professional and practice pages: one load
 * and one action, shared so both pages behave the same.
 */
import { fail, type RequestEvent } from '@sveltejs/kit';
import { setFlash } from 'sveltekit-flash-message/server';
import { z } from 'zod';
import { can } from '$lib/authz';
import { getReferralForUser, listAffiliateOptions, referralResultMessage, setReferralForUser } from './adminAttribution';

/** Changing who earns on a user's invoices is a money decision, like the rest of the affiliate controls. */
export const canManageReferral = (user: App.Locals['user']) => can(user, 'payouts.manage');

export async function loadReferredBy(viewer: App.Locals['user'], referredUserId: string | null | undefined) {
	if (!referredUserId) return { referral: null, affiliateOptions: null, canManageReferral: false };
	const canManage = canManageReferral(viewer);
	const [referral, affiliateOptions] = await Promise.all([
		getReferralForUser(referredUserId),
		canManage ? listAffiliateOptions() : Promise.resolve(null)
	]);
	return { referral, affiliateOptions, canManageReferral: canManage };
}

const schema = z.object({
	/** Blank = no affiliate. */
	affiliateId: z.string().trim(),
	reason: z.string().trim().min(3, 'A reason is required').max(300),
	confirmMove: z.literal('true').optional()
});

/** `?/setAffiliate`: link, move (after a confirm) or unlink this page's user. */
export async function setAffiliateAction(event: RequestEvent, referredUserId: string | null | undefined, who: string) {
	if (!canManageReferral(event.locals.user)) return fail(403, { referralError: 'Only a super admin can change who referred someone.' });
	if (!referredUserId) return fail(404, { referralError: 'Account not found.' });

	const parsed = schema.safeParse(Object.fromEntries(await event.request.formData()));
	if (!parsed.success) return fail(400, { referralError: parsed.error.issues[0]?.message ?? 'Invalid input' });
	const { affiliateId, reason, confirmMove } = parsed.data;

	const result = await setReferralForUser({
		referredUserId,
		affiliateId: affiliateId || null,
		reason,
		confirmMove: confirmMove === 'true'
	});
	const flash = referralResultMessage(result, who);
	if (!result.ok && result.reason === 'CONFIRM_MOVE') {
		return fail(409, { referralMove: { affiliateId, reason, message: flash.message } });
	}
	if (!result.ok) return fail(400, { referralError: flash.message });
	setFlash(flash, event);
	return { referralSaved: true };
}
