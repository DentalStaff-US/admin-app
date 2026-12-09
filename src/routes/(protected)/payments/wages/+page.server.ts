import { fail } from '@sveltejs/kit';
import { setFlash } from 'sveltekit-flash-message/server';
import { can } from '$lib/authz';
import { readPage } from '$dtss/tableState';
import { loadWageSheets, setWeeksWagesStatus } from '$features/wages/server/wages';
import {
	WAGE_TABS,
	buildWageWeeks,
	inWageTab,
	matchesSearch,
	parseWeekKey,
	readWageTab,
	sortWageWeeks,
	type WageTab
} from '$features/wages/wageWeeks';
import { requireWagesViewer } from './access';
import type { Actions, RequestEvent } from './$types';

const PAGE_SIZE = 50;

export const load = async ({ locals, url }) => {
	const { canMark } = requireWagesViewer(locals.user);
	const tab = readWageTab(url.searchParams.get('tab'));
	const search = url.searchParams.get('search') ?? '';

	const weeks = buildWageWeeks(await loadWageSheets());
	const searched = weeks.filter((w) => matchesSearch(w, search));
	const counts = Object.fromEntries(WAGE_TABS.map((t) => [t.value, searched.filter((w) => inWageTab(w, t.value)).length])) as Record<WageTab, number>;
	const inTab = sortWageWeeks(searched.filter((w) => inWageTab(w, tab)));

	const page = Math.min(readPage(url), Math.max(1, Math.ceil(inTab.length / PAGE_SIZE)));
	const rows = inTab.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(({ lines: _lines, ...w }) => w);
	const dueTotalCents = searched.filter((w) => w.status === 'DUE').reduce((sum, w) => sum + w.lines.filter((l) => !l.wagesPaid).reduce((s, l) => s + l.totalCents, 0), 0);

	return { tab, search, counts, rows, page, pageSize: PAGE_SIZE, total: inTab.length, dueTotalCents, canMark };
};

async function setStatus(event: RequestEvent, to: 'WAGES_PAID' | 'WAGES_DUE') {
	const user = event.locals.user;
	if (!user || !can(user, 'wages.markPaid')) return fail(403, { error: 'Only a super admin can change wages status.' });

	const form = await event.request.formData();
	const weeks = form
		.getAll('week')
		.map((k) => parseWeekKey(String(k)))
		.filter((w): w is NonNullable<typeof w> => !!w);
	if (weeks.length === 0) return fail(400, { error: 'Select at least one week.' });

	try {
		const changed = await setWeeksWagesStatus(weeks, to);
		const what = to === 'WAGES_PAID' ? 'paid' : 'due';
		setFlash(
			{ type: 'success', message: changed ? `Marked ${changed} timesheet${changed === 1 ? '' : 's'} ${what}.` : `Nothing to change: already ${what}.` },
			event
		);
		return { success: true, changed };
	} catch (err) {
		console.error('Wages status change failed:', err);
		setFlash({ type: 'error', message: 'Could not update wages. Nothing was changed.' }, event);
		return fail(500, { error: 'Update failed' });
	}
}

export const actions = {
	markPaid: (event) => setStatus(event, 'WAGES_PAID'),
	markDue: (event) => setStatus(event, 'WAGES_DUE')
} satisfies Actions;
