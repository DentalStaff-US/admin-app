import { describe, expect, it } from 'vitest';
import {
	campaignPending,
	campaignSender,
	hasCampaignFilters,
	readCampaignListQuery,
	canCancelCampaign,
	canRetryCampaign,
	exportHref,
	hasRecordHistoryFilters,
	plural,
	recipientName,
	recordHistoryUrl,
	shortId
} from './comms';

const none = { search: '', startDate: '', endDate: '', entityType: '', action: '', role: '', source: '' };

describe('mass notification helpers', () => {
	it('counts pending recipients and never goes negative', () => {
		expect(campaignPending({ recipientCount: 10, sentCount: 6, failedCount: 1 })).toBe(3);
		expect(campaignPending({ recipientCount: 1, sentCount: 1, failedCount: 1 })).toBe(0);
	});

	it('offers cancel only while unfinished, retry only after with failures', () => {
		expect(canCancelCampaign('QUEUED')).toBe(true);
		expect(canCancelCampaign('SENDING')).toBe(true);
		expect(canCancelCampaign('DRAFT')).toBe(true);
		expect(canCancelCampaign('COMPLETED')).toBe(false);
		expect(canRetryCampaign({ status: 'COMPLETED', failedCount: 2 })).toBe(true);
		expect(canRetryCampaign({ status: 'SENDING', failedCount: 2 })).toBe(false);
		expect(canRetryCampaign({ status: 'COMPLETED', failedCount: 0 })).toBe(false);
	});

	it('formats names and plurals', () => {
		expect(recipientName({ firstName: 'Maria', lastName: null })).toBe('Maria');
		expect(recipientName({ firstName: null, lastName: null })).toBe('—');
		expect(plural(1, 'failed send')).toBe('1 failed send');
		expect(plural(3, 'failed send')).toBe('3 failed sends');
	});
});

describe('exportHref', () => {
	it('adds only the dates that are set', () => {
		expect(exportHref('affiliate-ledger', '', '')).toBe('/admin/menu/exports/affiliate-ledger');
		expect(exportHref('affiliate-ledger', '2026-01-01', '')).toBe('/admin/menu/exports/affiliate-ledger?from=2026-01-01');
		expect(exportHref('payouts', '2026-01-01', '2026-01-31')).toBe('/admin/menu/exports/payouts?from=2026-01-01&to=2026-01-31');
	});
});

describe('record history URL', () => {
	it('is the bare path with no filters on page 1', () => {
		expect(recordHistoryUrl(none)).toBe('/admin/menu/record-history');
		expect(hasRecordHistoryFilters(none)).toBe(false);
	});

	it('keeps the params the load reads, plus page and a non-default page size', () => {
		const url = recordHistoryUrl({ ...none, search: ' maria ', action: 'VIEW' }, 3, 100);
		expect(url).toBe('/admin/menu/record-history?search=maria&action=VIEW&page=3&pageSize=100');
		expect(hasRecordHistoryFilters({ ...none, role: 'CLIENT' })).toBe(true);
	});

	it('shortens long ids', () => {
		expect(shortId('abc')).toBe('abc');
		expect(shortId('0123456789abcdefghijkl')).toBe('0123456789abcdefgh…');
	});
});

describe('readCampaignListQuery', () => {
	const read = (qs: string) => readCampaignListQuery(new URL(`http://x/admin/menu/mass-notifications${qs}`));

	it('defaults to admin-sent, newest first, page 1', () => {
		expect(read('')).toEqual({
			source: 'manual',
			status: '',
			audience: '',
			channel: '',
			search: '',
			sort: { column: 'created', direction: 'desc' },
			page: 1
		});
	});

	it('reads every allowed param', () => {
		expect(read('?source=automated&status=stopped&audience=CLIENT&channel=EMAIL&q=%20clawback%20&sort=total&dir=asc&page=3')).toEqual({
			source: 'automated',
			status: 'stopped',
			audience: 'CLIENT',
			channel: 'EMAIL',
			search: 'clawback',
			sort: { column: 'total', direction: 'asc' },
			page: 3
		});
	});

	it('ignores values outside the allowlists', () => {
		const q = read('?source=everyone&status=SENT&audience=ADMIN&channel=FAX&sort=body&page=-2');
		expect(q.source).toBe('manual');
		expect(q.status).toBe('');
		expect(q.audience).toBe('');
		expect(q.channel).toBe('');
		expect(q.sort.column).toBe('created');
		expect(q.page).toBe(1);
	});

	it('caps the search term', () => {
		expect(read(`?q=${'a'.repeat(300)}`).search).toHaveLength(100);
	});
});

describe('hasCampaignFilters', () => {
	it('ignores the source tab and sort', () => {
		expect(hasCampaignFilters({ status: '', audience: '', channel: '', search: '' })).toBe(false);
		expect(hasCampaignFilters({ status: '', audience: '', channel: 'SMS', search: '' })).toBe(true);
	});
});

describe('campaignSender', () => {
	it('labels cron nudges, authors and deleted authors', () => {
		expect(campaignSender({ createdBy: null, createdByName: null })).toBe('Automated');
		expect(campaignSender({ createdBy: 'u1', createdByName: 'Shannon Carter' })).toBe('Shannon Carter');
		expect(campaignSender({ createdBy: 'u1', createdByName: null })).toBe('Deleted user');
	});
});
