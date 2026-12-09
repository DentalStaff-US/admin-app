import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getQualifiedProfessionalsForRequisition } from '$lib/server/database/queries/candidates';
import { resolveRequisitionAccess } from '$lib/server/requisitions/access';

export const GET: RequestHandler = async ({ locals, params, url }) => {
	const includeAllExperience = url.searchParams.get('includeAllExperience') === 'true';
	const includeOutsidePayRange = url.searchParams.get('includeOutsidePayRange') === 'true';
	const includeMissingSkills = url.searchParams.get('includeMissingSkills') === 'true';
	// Annotative only (see getQualifiedProfessionalsForRequisition): adds
	// `unavailableDates` so the list can warn; nobody is removed.
	const dates = url.searchParams.getAll('date').filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));

	const { requisition, location } = await resolveRequisitionAccess(locals.user, Number(params.id));

	const candidates = await getQualifiedProfessionalsForRequisition(requisition, location, {
		includeAllExperience,
		includeOutsidePayRange,
		includeMissingSkills,
		...(dates.length ? { dates } : {})
	});

	return json(candidates);
};
