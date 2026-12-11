import { beforeEach, describe, expect, it, vi } from 'vitest';

const { state, fakeDb, recordAction } = vi.hoisted(() => {
	const state = { currentEmail: 'old@example.com' as string | null, updated: null as Record<string, unknown> | null, usedTx: false };
	const chain = (resolveTo: () => unknown) => {
		const c: Record<string, unknown> = {};
		for (const m of ['select', 'from', 'where', 'for', 'set']) c[m] = () => c;
		c.returning = async () => resolveTo();
		c.then = (res: (v: unknown) => void, rej: (e: unknown) => void) => Promise.resolve().then(resolveTo).then(res, rej);
		return c;
	};
	const client = {
		select: () => chain(() => (state.currentEmail === null ? [] : [{ email: state.currentEmail }])),
		update: () => ({
			set: (v: Record<string, unknown>) => {
				state.updated = v;
				return chain(() => [{ id: 'u1', email: v.email ?? state.currentEmail }]);
			}
		})
	};
	const fakeDb = {
		...client,
		transaction: async (fn: (tx: unknown) => unknown) => {
			state.usedTx = true;
			return fn(client);
		}
	};
	return { state, fakeDb, recordAction: vi.fn(async () => ({})) };
});

vi.mock('$lib/server/database/drizzle', () => ({ default: fakeDb }));
vi.mock('$lib/server/audit/audit', () => ({ recordAction }));

import { emailChanged, updateUser } from './users';

beforeEach(() => {
	state.currentEmail = 'old@example.com';
	state.updated = null;
	state.usedTx = false;
	recordAction.mockClear();
});

describe('emailChanged', () => {
	it('is true only when a new address is given and differs', () => {
		expect(emailChanged('a@x.com', 'b@x.com')).toBe(true);
		expect(emailChanged('a@x.com', 'A@x.com')).toBe(true);
		expect(emailChanged('a@x.com', 'a@x.com')).toBe(false);
		expect(emailChanged('a@x.com', undefined)).toBe(false);
		expect(emailChanged('a@x.com', null)).toBe(false);
	});
});

describe('updateUser email ledger', () => {
	it('records the old and new address when the email changes', async () => {
		await updateUser('u1', { email: 'new@example.com', firstName: 'Ann' });
		expect(state.usedTx).toBe(true);
		expect(recordAction).toHaveBeenCalledWith(
			expect.objectContaining({
				entityType: 'USERS',
				entityId: 'u1',
				action: 'UPDATE',
				before: { email: 'old@example.com' },
				after: { email: 'new@example.com' },
				metadata: { field: 'email' }
			})
		);
	});

	it('passes an explicit actor through (JWT endpoints)', async () => {
		const actor = { id: 'u1', role: 'CANDIDATE' };
		await updateUser('u1', { email: 'new@example.com' }, { actor });
		expect(recordAction).toHaveBeenCalledWith(expect.objectContaining({ actor }));
	});

	it('records nothing when the same email is re-saved', async () => {
		await updateUser('u1', { email: 'old@example.com', lastName: 'Lee' });
		expect(recordAction).not.toHaveBeenCalled();
	});

	it('skips the transaction when the patch has no email', async () => {
		await updateUser('u1', { avatarUrl: 'x.png' });
		expect(state.usedTx).toBe(false);
		expect(recordAction).not.toHaveBeenCalled();
	});
});
