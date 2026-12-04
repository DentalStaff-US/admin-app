// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { authEmailDelivery, formatEmailForConsole } from './devEmailLog';

describe('authEmailDelivery', () => {
	it('logs under the dev server and sends in a build, by default', () => {
		expect(authEmailDelivery(true, undefined)).toBe('log');
		expect(authEmailDelivery(false, undefined)).toBe('send');
	});
	it('AUTH_EMAIL_DELIVERY overrides either way', () => {
		expect(authEmailDelivery(true, 'send')).toBe('send');
		expect(authEmailDelivery(false, ' LOG ')).toBe('log');
	});
	it('a typo never stops real email in a build', () => {
		expect(authEmailDelivery(false, 'lgo')).toBe('send');
		expect(authEmailDelivery(false, '')).toBe('send');
	});
});

describe('formatEmailForConsole', () => {
	it('shows recipient, subject, readable text and every link', () => {
		const out = formatEmailForConsole({
			to: [{ email: 'a@example.com' }],
			subject: 'Reset your password',
			html: '<p>We received a request.</p><p><a href="https://app.test/reset?token=abc&amp;x=1">Click here</a></p>'
		});
		expect(out).toContain('NOT sent');
		expect(out).toContain('To:      a@example.com');
		expect(out).toContain('Subject: Reset your password');
		expect(out).toContain('We received a request.');
		expect(out).toContain('→ https://app.test/reset?token=abc&x=1');
		expect(out).not.toContain('<p>');
	});
	it('keeps a one-time code visible', () => {
		const out = formatEmailForConsole({ to: [{ email: 'a@example.com' }], subject: 'Your verification code', html: '<p>Your code is:</p><p><strong>123456</strong></p>' });
		expect(out).toContain('123456');
	});
});
