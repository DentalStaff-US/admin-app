// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ config: () => ({}) }));
vi.mock('$lib/server/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));

describe('$lib/server/stripe without STRIPE_SECRET_KEY (after the keys leave this service)', () => {
	it('imports fine, and only throws when something actually calls Stripe', async () => {
		const prev = process.env.STRIPE_SECRET_KEY;
		delete process.env.STRIPE_SECRET_KEY;
		vi.resetModules();
		try {
			const mod = await import('./stripe');
			expect(() => mod.stripe.invoices).toThrow(/platform-api/);
		} finally {
			if (prev !== undefined) process.env.STRIPE_SECRET_KEY = prev;
		}
	});
});
