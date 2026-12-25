import { error } from '@sveltejs/kit';
import { loadWageSheets } from '$features/wages/server/wages';
import { buildWageWeeks } from '$features/wages/wageWeeks';
import { requireWagesViewer } from '../../access';

export const load = async ({ locals, params }) => {
	const { canMark } = requireWagesViewer(locals.user);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(params.week)) error(404, 'Not found');

	const [week] = buildWageWeeks(await loadWageSheets({ candidateId: params.candidateId, weekBeginDate: params.week }));
	if (!week) error(404, 'No approved timesheets for this professional that week');
	return { week, canMark };
};
