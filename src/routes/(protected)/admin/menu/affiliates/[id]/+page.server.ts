import { error, fail } from '@sveltejs/kit';
import { z } from 'zod';
import { setFlash } from 'sveltekit-flash-message/server';
import { USER_ROLES, affiliateTypeForRole } from '$lib/config/constants';
import { getAffiliateConfig } from '$lib/server/database/queries/affiliates';
import {
	getAffiliateDetailForAdmin,
	setAffiliateRateOverride,
	setAffiliateStatus,
	resolveFlaggedReferral,
	recordManualAdjustment
} from '$lib/server/database/queries/affiliatesAdmin';
import { resolveCommissionRate } from '$lib/server/affiliate/commission';
import type { AffiliateStatus } from '$lib/server/affiliate/eligibility';
import { can } from '$lib/authz';
import {
	findReferrableUserByEmail,
	getReferralForUser,
	referralResultMessage,
	setReferralForUser
} from '$lib/server/affiliate/adminAttribution';

const rateOverrideSchema = z.object({
	ratePercent: z.string().optional(),
	reason: z.string().max(500).optional()
});

const statusSchema = z.object({
	status: z.enum(['PENDING', 'ACTIVE', 'ON_HOLD', 'DENIED']),
	reason: z.string().min(3, 'A reason is required').max(500)
});

const adjustmentSchema = z.object({
	amount: z.string().min(1),
	reason: z.string().min(3, 'A reason is required').max(300)
});

const linkSchema = z.object({
	email: z.string().trim().email('Enter the email they sign in with'),
	reason: z.string().trim().min(3, 'A reason is required').max(300),
	confirmMove: z.literal('true').optional()
});

const unlinkSchema = z.object({
	userId: z.string().min(1),
	reason: z.string().trim().min(3, 'A reason is required').max(300)
});

const flaggedSchema = z.object({
	referralId: z.string().min(1),
	approve: z.boolean()
});

/** Rate overrides, status, ledger adjustments and flagged referrals: payouts.manage. */
function canManagePayouts(locals: App.Locals) {
	return can(locals.user, 'payouts.manage');
}

export async function load(event) {
	const detail = await getAffiliateDetailForAdmin(event.params.id);
	if (!detail) throw error(404, 'Affiliate not found');

	const config = await getAffiliateConfig();
	const rate = resolveCommissionRate({
		affiliateOverride: detail.profile.commissionRateOverride,
		programDefault: config.commissionRate
	});

	return {
		...detail,
		affiliateType: affiliateTypeForRole(detail.profile.role),
		programRate: config.commissionRate,
		effectiveRate: rate,
		isSuperadmin: canManagePayouts(event.locals)
	};
}

export const actions = {
	setRateOverride: async (event) => {
		if (!canManagePayouts(event.locals)) return fail(403, { message: 'Superadmin only' });
		const parsed = rateOverrideSchema.safeParse(Object.fromEntries(await event.request.formData()));
		if (!parsed.success) return fail(400, { message: 'Invalid override' });

		const raw = (parsed.data.ratePercent ?? '').trim();
		let ratePercent: string | null = null;
		if (raw !== '') {
			const n = Number(raw);
			if (!Number.isFinite(n) || n < 0 || n > 100) {
				return fail(400, { message: 'Override must be between 0 and 100' });
			}
			ratePercent = n.toFixed(2);
		}

		await setAffiliateRateOverride({
			affiliateId: event.params.id,
			ratePercent,
			reason: parsed.data.reason ?? null,
			setBy: event.locals.user!.id
		});
		setFlash(
			{
				type: 'success',
				message: ratePercent
					? `Override set to ${ratePercent}%`
					: 'Override cleared — using the program default'
			},
			event
		);
		return { success: true };
	},

	setStatus: async (event) => {
		if (!canManagePayouts(event.locals)) return fail(403, { message: 'Superadmin only' });
		const parsed = statusSchema.safeParse(Object.fromEntries(await event.request.formData()));
		if (!parsed.success) return fail(400, { message: 'A reason is required' });

		await setAffiliateStatus({
			affiliateId: event.params.id,
			status: parsed.data.status as AffiliateStatus,
			reason: parsed.data.reason,
			setBy: event.locals.user!.id
		});
		setFlash({ type: 'success', message: `Status set to ${parsed.data.status}` }, event);
		return { success: true };
	},

	adjust: async (event) => {
		if (!canManagePayouts(event.locals)) return fail(403, { message: 'Superadmin only' });
		const parsed = adjustmentSchema.safeParse(Object.fromEntries(await event.request.formData()));
		if (!parsed.success) return fail(400, { message: 'Amount and a reason are required' });

		try {
			const { created } = await recordManualAdjustment({
				affiliateId: event.params.id,
				amountDollars: parsed.data.amount,
				reason: parsed.data.reason,
				setBy: event.locals.user!.id
			});
			setFlash(
				{
					type: created ? 'success' : 'error',
					message: created
						? `Adjustment of $${Number(parsed.data.amount).toFixed(2)} recorded`
						: 'An identical adjustment was already recorded today'
				},
				event
			);
			return { success: created };
		} catch (err) {
			return fail(400, { message: err instanceof Error ? err.message : 'Invalid adjustment' });
		}
	},

	resolveFlagged: async (event) => {
		if (!canManagePayouts(event.locals)) return fail(403, { message: 'Superadmin only' });
		const data = Object.fromEntries(await event.request.formData());
		const parsed = flaggedSchema.safeParse({ ...data, approve: data.approve === 'true' });
		if (!parsed.success) return fail(400, { message: 'Invalid input' });

		await resolveFlaggedReferral({
			referralId: parsed.data.referralId,
			approve: parsed.data.approve,
			reason: 'Reviewed on affiliate detail page'
		});
		setFlash(
			{ type: 'success', message: parsed.data.approve ? 'Referral approved' : 'Referral rejected' },
			event
		);
		return { success: true };
	},

	/** Link a practice or professional to this affiliate, or move them here (with confirmation). */
	linkUser: async (event) => {
		if (!canManagePayouts(event.locals)) return fail(403, { message: 'Superadmin only' });
		const parsed = linkSchema.safeParse(Object.fromEntries(await event.request.formData()));
		if (!parsed.success) {
			return fail(400, { linkError: parsed.error.issues[0]?.message ?? 'Invalid input' });
		}
		const { email, reason, confirmMove } = parsed.data;

		const user = await findReferrableUserByEmail(email);
		if (!user) return fail(404, { linkError: 'No account with that email.', email, reason });

		const result = await setReferralForUser({
			referredUserId: user.id,
			affiliateId: event.params.id,
			reason,
			confirmMove: confirmMove === 'true'
		});
		const who = user.name || user.email;
		if (!result.ok && result.reason === 'CONFIRM_MOVE') {
			// Not an error: the dialog asks before commission changes hands.
			return fail(409, { email, reason, moveFrom: referralResultMessage(result, who).message });
		}
		const flash = referralResultMessage(result, who);
		if (!result.ok) return fail(400, { linkError: flash.message, email, reason });
		setFlash(flash, event);
		return { success: true, linked: true };
	},

	/** Remove a referral from this affiliate. Commission already earned stays. */
	unlinkUser: async (event) => {
		if (!canManagePayouts(event.locals)) return fail(403, { message: 'Superadmin only' });
		const parsed = unlinkSchema.safeParse(Object.fromEntries(await event.request.formData()));
		if (!parsed.success) return fail(400, { message: parsed.error.issues[0]?.message ?? 'Invalid input' });

		// Only this page's own referrals: the row's affiliate must be this one.
		const current = await getReferralForUser(parsed.data.userId);
		if (current?.affiliateId !== event.params.id) {
			return fail(409, { message: "They aren't referred by this affiliate any more. Refresh the page." });
		}
		const result = await setReferralForUser({
			referredUserId: parsed.data.userId,
			affiliateId: null,
			reason: parsed.data.reason
		});
		const flash = referralResultMessage(result, 'They');
		if (!result.ok) return fail(400, { message: flash.message });
		setFlash(flash, event);
		return { success: true };
	}
};
