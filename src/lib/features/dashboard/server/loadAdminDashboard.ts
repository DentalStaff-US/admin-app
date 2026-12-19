/**
 * DTSS admin dashboard loader (10 §3). The header and the queue are awaited; the
 * coverage board, KPIs, pipeline, receivables and permanent pipeline stream in
 * behind skeletons (10 §7). Every streamed promise resolves (never rejects): a
 * failure is `{ ok: false }` and renders "—".
 */
import type { RequestEvent } from '@sveltejs/kit';
import { superValidate } from 'sveltekit-superforms/server';
import { can } from '$lib/authz';
import { api, unwrap } from '$lib/server/api';
import { adminNewUserSchema, adminRequisitionSchema } from '$lib/config/zod-schemas';
import { getComplianceItems } from '$lib/server/compliance/queries';
import { getDefaultSearchRadius } from '$lib/server/database/queries/config';
import { adminSummaryLine } from '../attention';
import { complianceSection } from '../compliance';
import { nextBusinessDays, parseKpiWindow } from '../window';
import { adminKpis, permPipeline, receivables, shiftPipeline, timesheetStageCounts } from './adminMetrics';
import { adminAgreements, adminTrends } from './adminTrends';
import { shiftsOnDays } from './coverage';
import { adminAttention, complianceGroups } from './needsAttention';
import { adminScope } from './scope';
import { settle } from './settle';

export const COVERAGE_DAYS = 7;

/** The money card: last 30 days' totals and open issues, from platform-api. Null when the viewer can't see money. */
function moneyCard(event: RequestEvent | undefined) {
	if (!event || !can(event.locals.user, 'invoices.read')) return null;
	return settle('money', async () => {
		const client = api(event, 'admin');
		const [summary, health] = await Promise.all([client.GET('/payments/summary', { params: { query: {} } }), client.GET('/payments/health')]);
		return { summary: unwrap(summary), health: unwrap(health) };
	});
}

export async function loadAdminDashboard(url: URL, role?: string, event?: RequestEvent) {
	const scope = adminScope(role);
	const now = new Date();
	const window = parseKpiWindow(url.searchParams.get('window'));
	const coverageDays = nextBusinessDays(COVERAGE_DAYS, now);

	// Streamed: started now, awaited by the page.
	const coverage = settle('coverage', () => shiftsOnDays(scope, coverageDays));
	const kpis = adminKpis(scope, window, now);
	const pipeline = shiftPipeline(scope, window, now);
	const ageing = receivables(scope, now);
	const perm = permPipeline(scope);
	const trends = adminTrends(scope, now);
	const agreements = adminAgreements(scope);
	const timesheets = timesheetStageCounts(scope);
	const money = moneyCard(event);

	const [compliance, groups, adminForm, newProfessionalForm, newClientForm, radius] = await Promise.all([
		settle('compliance', getComplianceItems),
		adminAttention(scope, now),
		superValidate(adminRequisitionSchema),
		// Two forms, two ids: the Add dialogs no longer share state (10 §2.4).
		superValidate(adminNewUserSchema, { id: 'new-professional' }),
		superValidate(adminNewUserSchema, { id: 'new-client' }),
		// For the coverage sheet's assign dialog ("N qualified within X miles").
		getDefaultSearchRadius().catch(() => ({ miles: 60 }))
	]);

	const attention = [...complianceGroups(compliance, now), ...groups];

	return {
		audience: 'admin' as const,
		scope,
		attention,
		summary: adminSummaryLine(attention),
		compliance: complianceSection(compliance),
		window,
		coverageDays,
		coverage,
		searchRadiusMiles: radius.miles,
		kpis,
		pipeline,
		receivables: ageing,
		permPipeline: perm,
		trends,
		agreements,
		timesheets,
		money,
		adminForm,
		newProfessionalForm,
		newClientForm
	};
}
