/**
 * Pure parts of the dev auth-email interceptor (see authEmail.ts). No
 * SvelteKit imports, so it is testable on its own.
 */
import type { SendEmailParams } from './types';

export type AuthEmailDelivery = 'send' | 'log';

/**
 * `log` under the Vite dev server unless AUTH_EMAIL_DELIVERY=send; `send` in
 * every built deployment unless AUTH_EMAIL_DELIVERY=log. Anything else in the
 * variable is ignored, so a typo never stops real email in production.
 */
export function authEmailDelivery(isDev: boolean, setting: string | undefined): AuthEmailDelivery {
	const s = setting?.trim().toLowerCase();
	if (s === 'send' || s === 'log') return s;
	return isDev ? 'log' : 'send';
}

const decode = (s: string) =>
	s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/** The email as readable text, with every link listed, for the terminal. */
export function formatEmailForConsole(params: SendEmailParams): string {
	const links = [...params.html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map((m) => decode(m[1]!));
	const body = (params.text ?? decode(params.html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '')))
		.split('\n')
		.map((l) => l.trim())
		.filter(Boolean)
		.join('\n');
	const bar = '─'.repeat(64);
	return [
		'',
		`┌${bar}`,
		'│ ✉  AUTH EMAIL (dev: logged, NOT sent)',
		`│ To:      ${params.to.map((r) => r.email).join(', ')}`,
		`│ Subject: ${params.subject}`,
		`├${bar}`,
		...body.split('\n').map((l) => `│ ${l}`),
		...(links.length ? [`├${bar}`, ...links.map((l) => `│ → ${l}`)] : []),
		`└${bar}`,
		''
	].join('\n');
}
