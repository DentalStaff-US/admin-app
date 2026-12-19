import { describe, it, expect } from 'vitest';
import { SMS_TEMPLATES } from './templates';

describe('workdayCancelledNotification', () => {
	const { textMessage } = SMS_TEMPLATES.workdayCancelledNotification({
		candidateName: 'Jane',
		company: 'Bright Smiles',
		scheduledDate: 'Dec 19, 2026',
		timeRange: '8:00 AM to 5:00 PM'
	});

	it('says which shift the practice cancelled and that it left their calendar', () => {
		expect(textMessage).toBe(
			"Jane, your DTSS shift at Bright Smiles on Dec 19, 2026, 8:00 AM to 5:00 PM, was cancelled by the practice. It's marked cancelled on your calendar."
		);
	});

	it('mentions no penalty or fee, since none exists', () => {
		expect(textMessage).not.toMatch(/penalt|fee|charge/i);
	});
});
