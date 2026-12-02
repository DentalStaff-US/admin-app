import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { listCampaignsPage } from '$lib/server/database/queries/campaigns';
import { can } from '$lib/authz';
import { pageHrefFor } from '$dtss/tableState';
import {
	CAMPAIGN_PAGE_SIZE,
	CAMPAIGN_STATUS_GROUPS,
	readCampaignListQuery
} from '$lib/features/admin/components/comms/comms';

export const load: PageServerLoad = async (event) => {
	const user = event.locals.user;
	if (!user) redirect(302, '/auth/sign-in');
	if (!can(user, 'comms.massSend')) redirect(302, '/dashboard');

	const query = readCampaignListQuery(event.url);
	const { rows, total, counts } = await listCampaignsPage(
		{
			source: query.source,
			statuses: query.status ? CAMPAIGN_STATUS_GROUPS[query.status] : [],
			audience: query.audience,
			channel: query.channel,
			search: query.search
		},
		query.sort,
		query.page,
		CAMPAIGN_PAGE_SIZE
	);

	// A stale link past the end (e.g. after a filter narrowed the list) goes to the last page.
	const lastPage = Math.max(1, Math.ceil(total / CAMPAIGN_PAGE_SIZE));
	if (query.page > lastPage) redirect(303, pageHrefFor(event.url, lastPage));

	return { campaigns: rows, total, counts, query, pageSize: CAMPAIGN_PAGE_SIZE };
};
