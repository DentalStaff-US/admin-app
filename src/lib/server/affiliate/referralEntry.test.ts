import { describe, it, expect } from 'vitest';
import { parseReferralEntry } from './referralEntry';

describe('parseReferralEntry', () => {
	it('reads a bare code, any case, trimmed', () => {
		expect(parseReferralEntry('  abcd2345 ')).toEqual({ kind: 'CODE', code: 'ABCD2345' });
	});

	it('reads a vanity code with a hyphen', () => {
		expect(parseReferralEntry('dtss-smile')).toEqual({ kind: 'CODE', code: 'DTSS-SMILE' });
	});

	it('reads "Code: X", "#X" and quoted codes', () => {
		expect(parseReferralEntry('Code: ABCD2345')).toEqual({ kind: 'CODE', code: 'ABCD2345' });
		expect(parseReferralEntry('referral code ABCD2345')).toEqual({ kind: 'CODE', code: 'ABCD2345' });
		expect(parseReferralEntry('#ABCD2345')).toEqual({ kind: 'CODE', code: 'ABCD2345' });
		expect(parseReferralEntry('"ABCD2345"')).toEqual({ kind: 'CODE', code: 'ABCD2345' });
	});

	it('takes the ref out of a pasted link, with or without https', () => {
		expect(parseReferralEntry('https://www.dtstaffingsolutions.com/?ref=abcd2345&utm_source=ig')).toEqual({
			kind: 'CODE',
			code: 'ABCD2345'
		});
		expect(parseReferralEntry('app.dtstaffingsolutions.com/auth/sign-up?ref=ABCD2345')).toEqual({
			kind: 'CODE',
			code: 'ABCD2345'
		});
	});

	it('joins a code typed in groups, as it is read aloud', () => {
		expect(parseReferralEntry('abcd 2345')).toEqual({ kind: 'CODE', code: 'ABCD2345' });
	});

	it('reads an email, lowercased', () => {
		expect(parseReferralEntry(' Jane.Doe@Example.com ')).toEqual({ kind: 'EMAIL', email: 'jane.doe@example.com' });
	});

	it('gives up on what is neither', () => {
		expect(parseReferralEntry('')).toBeNull();
		expect(parseReferralEntry(null)).toBeNull();
		expect(parseReferralEntry("Jane's friend!")).toBeNull();
		expect(parseReferralEntry('abc')).toBeNull();
		expect(parseReferralEntry('https://example.com/no-ref')).toBeNull();
		expect(parseReferralEntry('ADMIN')).toBeNull();
		expect(parseReferralEntry('x'.repeat(301))).toBeNull();
	});
});
