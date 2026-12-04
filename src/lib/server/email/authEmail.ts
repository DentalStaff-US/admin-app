/**
 * Sends Better Auth's emails (password reset, email verification, one-time
 * codes). Under `npm run dev` they are printed to the terminal instead of
 * sent, so local work against a shared database never emails real people.
 *
 * Override with AUTH_EMAIL_DELIVERY=send (test real delivery locally) or
 * AUTH_EMAIL_DELIVERY=log. Built deployments send unless told to log.
 */
import { dev } from '$app/environment';
import { env } from '$env/dynamic/private';
import { EmailService } from './emailService';
import { authEmailDelivery, formatEmailForConsole } from './devEmailLog';
import type { SendEmailParams } from './types';

export async function sendAuthEmail(params: SendEmailParams): Promise<void> {
	if (authEmailDelivery(dev, env.AUTH_EMAIL_DELIVERY) === 'log') {
		console.info(formatEmailForConsole(params));
		return;
	}
	await new EmailService().sendEmail(params);
}
