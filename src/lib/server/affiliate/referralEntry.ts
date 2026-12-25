/**
 * What someone typed into "Referral code or partner's email" at signup. Pure.
 *
 * People paste all sorts: the bare code, the whole referral link, "code: ABCD",
 * or the email of the partner who sent them. This reads it as a code or an email
 * and nothing else; anything it can't read comes back as null (no referral), and
 * the caller keeps the raw text so an admin can link it by hand.
 */
import { normalizeCode, validateCode } from './code';

export type ReferralEntry = { kind: 'CODE'; code: string } | { kind: 'EMAIL'; email: string };

/** Longest entry we'll even look at; a referral link with UTMs fits easily. */
export const REFERRAL_ENTRY_MAX = 300;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseReferralEntry(raw: string | null | undefined): ReferralEntry | null {
	const text = (raw ?? '').trim();
	if (!text || text.length > REFERRAL_ENTRY_MAX) return null;

	// A pasted link: take its ?ref= (the code is the only part that matters).
	const ref = refFromLink(text);
	if (ref !== null) return codeEntry(ref);

	if (EMAIL.test(text)) return { kind: 'EMAIL', email: text.toLowerCase() };

	// "Code: ABCD-1234", "#ABCD1234", quotes around it.
	const bare = text
		.replace(/^(referral\s*)?code\s*[:#-]?\s*/i, '')
		.replace(/^#/, '')
		.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
		.replace(/\s+/g, '');
	return codeEntry(bare);
}

function codeEntry(code: string): ReferralEntry | null {
	return validateCode(code).ok ? { kind: 'CODE', code: normalizeCode(code) } : null;
}

/** The ref param of a pasted URL (with or without the scheme), or null if it isn't one. */
function refFromLink(text: string): string | null {
	if (!/[/?]/.test(text) || /\s/.test(text)) return null;
	try {
		const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
		return url.searchParams.get('ref');
	} catch {
		return null;
	}
}
