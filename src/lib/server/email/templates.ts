import { APP_NAME, USER_ROLES } from '$lib/config/constants';
import { escapeHtml, textToHtml } from '$lib/server/campaigns/render';
import { BASE_URL } from '$lib/server/appUrls';
import { env } from '$env/dynamic/private';
import type { Invoice } from '../database/schemas/requisition';
import { format } from 'date-fns';

// Builds the "For any questions … please contact us …" sentence, including each
// channel only when it's actually configured — so we never render "call us at
// undefined" when COMPANY_PHONE_NUMBER (or the reply-to email) isn't set.
function contactClause(topic: string): { text: string; html: string } {
	const email = env.COMPANY_REPLY_TO_EMAIL;
	const phone = env.COMPANY_PHONE_NUMBER;
	const textParts: string[] = [];
	const htmlParts: string[] = [];
	if (email) {
		textParts.push(`contact us at ${email}`);
		htmlParts.push(`contact us at <a href="mailto:${email}">${email}</a>`);
	}
	if (phone) {
		textParts.push(`call us at ${phone}`);
		htmlParts.push(`call us at ${phone}`);
	}
	if (textParts.length === 0) return { text: '', html: '' };
	return {
		text: `For any questions about ${topic}, please ${textParts.join(' or ')}.`,
		html: `<p>For any questions about ${topic}, please ${htmlParts.join(' or ')}.</p>`
	};
}

export const EMAIL_TEMPLATES: Record<
	string,
	(...args: any[]) => { textEmail: string; htmlEmail: string; subject: string }
> = {
	// Sent when an admin (or the client) requests a billing/payment setup link.
	// Lets the customer finish adding their payment method even if they were
	// interrupted and never returned.
	billingSetupLinkEmail: (details: { clientName: string; setupLink: string }) => {
		return {
			textEmail: `
            Hello ${details.clientName},

            To finish setting up billing for your account, please add your payment method using the secure link below:

            ${details.setupLink}

            This lets you securely enter your payment details so we can process invoices for completed work. If you've already completed setup, you can safely ignore this email.

            For any questions, contact us at ${env.COMPANY_REPLY_TO_EMAIL} or call us at ${env.COMPANY_PHONE_NUMBER}.

            Thank you,

            Dental Temps Staffing Solutions`,
			htmlEmail: `
            <p>Hello ${details.clientName},</p>

            <p>To finish setting up billing for your account, please add your payment method using the secure link below:</p>

            <p>
              <a href="${details.setupLink}" style="display:inline-block;padding:12px 20px;background:#1e40af;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">Complete Payment Setup</a>
            </p>

            <p>Or copy and paste this link into your browser:<br />
            <a href="${details.setupLink}">${details.setupLink}</a></p>

            <p>This lets you securely enter your payment details so we can process invoices for completed work. If you've already completed setup, you can safely ignore this email.</p>

            <p>For any questions, contact us at <a href="mailto:${env.COMPANY_REPLY_TO_EMAIL}">${env.COMPANY_REPLY_TO_EMAIL}</a> or call us at ${env.COMPANY_PHONE_NUMBER}.</p>

            <p>Thank you,</p>
            <p>Dental Temps Staffing Solutions</p>
            `.trim(),
			subject: `Complete Your Payment Setup | ${APP_NAME}`
		};
	},
	welcomeEmail: () => {
		const textEmail = `
            Thanks for verifying your account with ${APP_NAME}.
            You can now sign in to your account at the link below:
            ${BASE_URL}/auth/sign-in
        `.trim();

		const htmlEmail = `
            <p>Thanks for verifying your account with ${APP_NAME}.</p>
            <p>You can now <a href="${BASE_URL}/auth/sign-in">sign in</a> to your account.</p>
        `.trim();

		const subject = `Welcome to ${APP_NAME}`;

		return { textEmail, htmlEmail, subject };
	},
	verificationEmail: (token: string) => {
		const verifyEmailURL = `${BASE_URL}/auth/verify/email-${token}`;
		const textEmail = `Please visit the link below to verify your email address for your ${APP_NAME} account.\n\n
            ${verifyEmailURL} \n\nIf you did not create this account, you can disregard this email.`;
		const htmlEmail = `<p>Please click this <a href="${verifyEmailURL}">link</a> to verify your email address for your ${APP_NAME} account.</p>  <p>You can also visit the link below.</p><p>${verifyEmailURL}</p><p>If you did not create this account, you can disregard this email.</p>`;
		const subject = `Please confirm your email address for ${APP_NAME}`;

		return { textEmail, htmlEmail, subject };
	},
	passwordResetEmail: (token: string) => {
		const updatePasswordURL = `${BASE_URL}/auth/password/update-${token}`;

		const textEmail = `
            Please visit the link below to change your password for ${APP_NAME}:
            ${updatePasswordURL}

            If you did not request to change your password, you can disregard this email.
        `.trim();

		const htmlEmail = `
            <p>Please click this <a href="${updatePasswordURL}">link</a> to change your password for ${APP_NAME}.</p>
            <p>You can also visit the link below:</p>
            <p>${updatePasswordURL}</p>
            <p>If you did not request to change your password, you can disregard this email.</p>
        `.trim();

		const subject = `Change your password for ${APP_NAME}`;

		return { textEmail, htmlEmail, subject };
	},
	updateEmailAddressSuccessEmail: (token: string) => {
		const verifyEmailURL = `${BASE_URL}/auth/verify/email-${token}`;

		const textEmail = `
            Please visit the link below to verify your email address for your ${APP_NAME} account:
            ${verifyEmailURL}
        `.trim();

		const htmlEmail = `
            <p>Please click this <a href="${verifyEmailURL}">link</a> to verify your email address for your ${APP_NAME} account.</p>
            <p>You can also visit the link below:</p>
            <p>${verifyEmailURL}</p>
        `.trim();

		const subject = `Please confirm your email address for ${APP_NAME}`;

		return { textEmail, htmlEmail, subject };
	},
	possibleHijackAttemptEmail: (email: string, oldEmail: string) => {
		const textEmail = `
            Your ${APP_NAME} account email has been updated from ${oldEmail} to ${email}.
            If you DID NOT request this change, please contact support at: ${env.COMPANY_REPLY_TO_EMAIL} to revert the changes.
        `.trim();

		const htmlEmail = `
            <p>Your ${APP_NAME} account email has been updated from ${oldEmail} to ${email}.</p>
            <p>If you DID NOT request this change, please contact support at: ${env.COMPANY_REPLY_TO_EMAIL} to revert the changes.</p>
        `.trim();

		const subject = `Your email address for ${APP_NAME} has changed.`;

		return { textEmail, htmlEmail, subject };
	},
	clientStaffInviteEmail: (token: string, companyName: string) => {
		const verifyEmailURL = `${BASE_URL}/auth/invite/${token}`;

		const textEmail = `
            You have been invited by your employer to join ${companyName}'s workspace in ${APP_NAME}.

            Click the link below to accept the invitation and set up your account:
            ${verifyEmailURL}

            This invitation will expire in 7 days.

            If you weren't expecting this invitation, you can safely ignore this email.

            Best regards,
            The ${APP_NAME} Team
        `.trim();

		const htmlEmail = `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2>Welcome to ${APP_NAME}</h2>
                    <p>You have been invited by your employer to join ${companyName}'s workspace in ${APP_NAME}.</p>

                    <p style="margin: 24px 0;">
                            <a href="${verifyEmailURL}"
                                 style="background-color: #4F46E5; color: white; padding: 12px 24px;
                                                text-decoration: none; border-radius: 4px; display: inline-block;">
                                    Accept Invitation
                            </a>
                    </p>

                    <p>Or copy and paste this link into your browser:</p>
                    <p style="background-color: #F3F4F6; padding: 12px; border-radius: 4px; word-break: break-all;">
                            ${verifyEmailURL}
                    </p>

                    <p style="color: #6B7280; font-size: 14px;">This invitation will expire in 7 days.</p>

                    <p style="color: #6B7280; font-size: 14px; margin-top: 24px;">
                            If you weren't expecting this invitation, you can safely ignore this email.
                    </p>
            </div>
        `.trim();

		const subject = `You're invited to join ${companyName} on ${APP_NAME}`;

		return { textEmail, htmlEmail, subject };
	},
	clientApprovedEmail: (details: { firstName: string; companyName: string }) => {
		const dashboardUrl = `${BASE_URL}/dashboard`;
		const greeting = details.firstName ? `Hi ${details.firstName},` : 'Hi,';
		const company = details.companyName || 'your account';

		const textEmail = `
            ${greeting}

            Good news — ${company} has been approved on ${APP_NAME}. You can now
            sign in and start posting requisitions for your locations.

            ${dashboardUrl}

            Welcome aboard,
            The ${APP_NAME} Team
        `.trim();

		const htmlEmail = `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>You're approved</h2>
                <p>${greeting}</p>
                <p>Good news — <strong>${company}</strong> has been approved on ${APP_NAME}. You can now sign in and start posting requisitions for your locations.</p>
                <p style="margin: 24px 0;">
                    <a href="${dashboardUrl}"
                        style="background-color: #2a93d1; color: white; padding: 12px 24px;
                        text-decoration: none; border-radius: 4px; display: inline-block;">
                        Go to your dashboard
                    </a>
                </p>
                <p style="color: #6B7280; font-size: 14px;">Welcome aboard,<br/>The ${APP_NAME} Team</p>
            </div>
        `.trim();

		const subject = `${company} is approved on ${APP_NAME}`;

		return { textEmail, htmlEmail, subject };
	},
	clientDeniedEmail: (details: { firstName: string; companyName: string }) => {
		const greeting = details.firstName ? `Hi ${details.firstName},` : 'Hi,';
		const company = details.companyName || 'your account';
		const contactEmail = env.COMPANY_REPLY_TO_EMAIL || '';

		const textEmail = `
            ${greeting}

            We weren't able to approve ${company} on ${APP_NAME} at this time.
            If you believe this was a mistake or want to discuss next steps,
            please reach out to us${contactEmail ? ` at ${contactEmail}` : ''}.

            The ${APP_NAME} Team
        `.trim();

		const htmlEmail = `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>About your ${APP_NAME} account</h2>
                <p>${greeting}</p>
                <p>We weren't able to approve <strong>${company}</strong> on ${APP_NAME} at this time.</p>
                <p>If you believe this was a mistake or want to discuss next steps, please reach out${contactEmail ? ` at <a href="mailto:${contactEmail}">${contactEmail}</a>` : ''}.</p>
                <p style="color: #6B7280; font-size: 14px;">The ${APP_NAME} Team</p>
            </div>
        `.trim();

		const subject = `Update on your ${APP_NAME} application`;

		return { textEmail, htmlEmail, subject };
	},
	clientInactiveEmail: (details: { firstName: string; companyName: string }) => {
		const greeting = details.firstName ? `Hi ${details.firstName},` : 'Hi,';
		const company = details.companyName || 'your account';
		const contactEmail = env.COMPANY_REPLY_TO_EMAIL || '';

		const textEmail = `
            ${greeting}

            ${company} has been marked inactive on ${APP_NAME}. While inactive,
            you and your staff will not be able to create new requisitions.

            If this is unexpected${contactEmail ? `, please reach out to us at ${contactEmail}` : ', please get in touch'}.

            The ${APP_NAME} Team
        `.trim();

		const htmlEmail = `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>Your ${APP_NAME} account is now inactive</h2>
                <p>${greeting}</p>
                <p><strong>${company}</strong> has been marked inactive on ${APP_NAME}. While inactive, you and your staff will not be able to create new requisitions.</p>
                <p>If this is unexpected${contactEmail ? `, please reach out at <a href="mailto:${contactEmail}">${contactEmail}</a>` : ', please get in touch'}.</p>
                <p style="color: #6B7280; font-size: 14px;">The ${APP_NAME} Team</p>
            </div>
        `.trim();

		const subject = `${company} has been marked inactive on ${APP_NAME}`;

		return { textEmail, htmlEmail, subject };
	},
	newClientSignupAdminEmail: (details: {
		clientId: string;
		companyName: string;
		contactName: string;
		contactEmail: string;
		contactPhone: string | null | undefined;
		signedUpAt: Date;
	}) => {
		const { clientId, companyName, contactName, contactEmail, contactPhone, signedUpAt } = details;
		const profileUrl = `${BASE_URL}/clients/${clientId}`;
		const signedUpAtFormatted = format(signedUpAt, 'PPPp');
		const phoneLine = contactPhone ? `Phone: ${contactPhone}` : 'Phone: (not provided)';

		const textEmail = `
            A new client just signed up on ${APP_NAME} and is awaiting review.

            Business: ${companyName}
            Primary contact: ${contactName} <${contactEmail}>
            ${phoneLine}
            Signed up: ${signedUpAtFormatted}

            Review their profile:
            ${profileUrl}
        `.trim();

		const htmlEmail = `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>New client signup</h2>
                <p>A new client just signed up on ${APP_NAME} and is awaiting review.</p>
                <table style="border-collapse: collapse; margin: 16px 0;">
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Business</td><td style="padding: 4px 0;"><strong>${companyName}</strong></td></tr>
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Contact</td><td style="padding: 4px 0;">${contactName} &lt;<a href="mailto:${contactEmail}">${contactEmail}</a>&gt;</td></tr>
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Phone</td><td style="padding: 4px 0;">${contactPhone ?? '(not provided)'}</td></tr>
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Signed up</td><td style="padding: 4px 0;">${signedUpAtFormatted}</td></tr>
                </table>
                <p style="margin: 24px 0;">
                    <a href="${profileUrl}"
                        style="background-color: #2a93d1; color: white; padding: 12px 24px;
                        text-decoration: none; border-radius: 4px; display: inline-block;">
                        View Client Profile
                    </a>
                </p>
                <p style="color: #6B7280; font-size: 14px;">Or open it directly: ${profileUrl}</p>
            </div>
        `.trim();

		const subject = `Pending review: new client signup — ${companyName}`;

		return { textEmail, htmlEmail, subject };
	},
	newCandidateSignupAdminEmail: (details: {
		candidateId: string;
		candidateName: string;
		candidateEmail: string;
		candidatePhone: string | null | undefined;
		location: string | null;
		createdAt: Date;
	}) => {
		const { candidateId, candidateName, candidateEmail, candidatePhone, location, createdAt } =
			details;
		const profileUrl = `${BASE_URL}/professionals/${candidateId}`;
		const createdAtFormatted = format(createdAt, 'PPPp');

		const textEmail = `
            A new professional just started onboarding on ${APP_NAME}.

            Name: ${candidateName} <${candidateEmail}>
            Phone: ${candidatePhone || '(not provided)'}
            Location: ${location || '(not provided)'}
            Created: ${createdAtFormatted}

            Review their profile:
            ${profileUrl}
        `.trim();

		const htmlEmail = `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>New professional</h2>
                <p>A new professional just started onboarding on ${APP_NAME}.</p>
                <table style="border-collapse: collapse; margin: 16px 0;">
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Name</td><td style="padding: 4px 0;"><strong>${candidateName}</strong></td></tr>
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Email</td><td style="padding: 4px 0;"><a href="mailto:${candidateEmail}">${candidateEmail}</a></td></tr>
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Phone</td><td style="padding: 4px 0;">${candidatePhone || '(not provided)'}</td></tr>
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Location</td><td style="padding: 4px 0;">${location || '(not provided)'}</td></tr>
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Created</td><td style="padding: 4px 0;">${createdAtFormatted}</td></tr>
                </table>
                <p style="margin: 24px 0;">
                    <a href="${profileUrl}"
                        style="background-color: #2a93d1; color: white; padding: 12px 24px;
                        text-decoration: none; border-radius: 4px; display: inline-block;">
                        View Professional Profile
                    </a>
                </p>
                <p style="color: #6B7280; font-size: 14px;">Or open it directly: ${profileUrl}</p>
            </div>
        `.trim();

		const subject = `New professional — ${candidateName}`;

		return { textEmail, htmlEmail, subject };
	},
	candidateReadyForApprovalAdminEmail: (details: {
		candidateId: string;
		candidateName: string;
		candidateEmail: string;
		location: string | null;
		disciplines: string[];
		status: string;
	}) => {
		const { candidateId, candidateName, candidateEmail, location, disciplines, status } = details;
		const profileUrl = `${BASE_URL}/professionals/${candidateId}`;
		const disciplineList = disciplines.length ? disciplines.join(', ') : '(none selected)';

		const textEmail = `
            ${candidateName} has completed their profile and is ready for approval.

            Email: ${candidateEmail}
            Location: ${location || '(not provided)'}
            Disciplines: ${disciplineList}
            Current status: ${status}

            Review and approve:
            ${profileUrl}
        `.trim();

		const htmlEmail = `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>Ready for approval</h2>
                <p><strong>${candidateName}</strong> has completed their profile and is ready for approval.</p>
                <table style="border-collapse: collapse; margin: 16px 0;">
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Email</td><td style="padding: 4px 0;"><a href="mailto:${candidateEmail}">${candidateEmail}</a></td></tr>
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Location</td><td style="padding: 4px 0;">${location || '(not provided)'}</td></tr>
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Disciplines</td><td style="padding: 4px 0;">${disciplineList}</td></tr>
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Status</td><td style="padding: 4px 0;">${status}</td></tr>
                </table>
                <p style="margin: 24px 0;">
                    <a href="${profileUrl}"
                        style="background-color: #2a93d1; color: white; padding: 12px 24px;
                        text-decoration: none; border-radius: 4px; display: inline-block;">
                        Review &amp; Approve
                    </a>
                </p>
            </div>
        `.trim();

		return { textEmail, htmlEmail, subject: `Ready for approval — ${candidateName}` };
	},
	newSupportTicketAdminEmail: (details: {
		ticketId: string;
		title: string;
		body: string | null | undefined;
		reportedByName: string;
		reportedByEmail: string;
		reportedByRole: string;
	}) => {
		const { ticketId, title, body, reportedByName, reportedByEmail, reportedByRole } = details;
		const url = `${BASE_URL}/support/ticket/${ticketId}`;
		const bodyExcerpt = body && body.trim().length > 0 ? body : '(no additional notes provided)';

		const textEmail = `
            New support ticket on ${APP_NAME}.

            Title: ${title}
            From: ${reportedByName} <${reportedByEmail}> (${reportedByRole})

            ${bodyExcerpt}

            Open the ticket:
            ${url}
        `.trim();

		const htmlEmail = `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>New support ticket</h2>
                <table style="border-collapse: collapse; margin: 16px 0;">
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">Title</td><td style="padding: 4px 0;"><strong>${title}</strong></td></tr>
                    <tr><td style="padding: 4px 12px 4px 0; color: #6B7280;">From</td><td style="padding: 4px 0;">${reportedByName} &lt;<a href="mailto:${reportedByEmail}">${reportedByEmail}</a>&gt; (${reportedByRole})</td></tr>
                </table>
                <div style="background-color: #F9FAFB; border-left: 3px solid #D1D5DB; padding: 12px 16px; margin: 16px 0; white-space: pre-wrap;">${bodyExcerpt}</div>
                <p style="margin: 24px 0;">
                    <a href="${url}"
                        style="background-color: #2a93d1; color: white; padding: 12px 24px;
                        text-decoration: none; border-radius: 4px; display: inline-block;">
                        Open Ticket
                    </a>
                </p>
                <p style="color: #6B7280; font-size: 14px;">Or open it directly: ${url}</p>
            </div>
        `.trim();

		const subject = `[${APP_NAME}] New support ticket: ${title}`;

		return { textEmail, htmlEmail, subject };
	},
	// New comment on a requisition's shared thread. Sent to the other side of the
	// conversation (client → admins, admin → client). Internal notes never send.
	// The body is user-typed, so it is escaped before going into the HTML.
	requisitionCommentEmail: (details: {
		requisitionId: number;
		requisitionLabel: string;
		authorName: string;
		authorOrg: string;
		body: string;
	}) => {
		const { requisitionId, requisitionLabel, authorName, authorOrg, body } = details;
		const url = `${BASE_URL}/requisitions/${requisitionId}?tab=comments`;

		const textEmail = `
            ${authorName} (${authorOrg}) commented on requisition #${requisitionId} — ${requisitionLabel}.

            ${body}

            View and reply:
            ${url}
        `.trim();

		const htmlEmail = `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>New comment on requisition #${requisitionId}</h2>
                <p style="color: #374151;"><strong>${escapeHtml(authorName)}</strong> (${escapeHtml(authorOrg)}) commented on <strong>${escapeHtml(requisitionLabel)}</strong>:</p>
                <div style="background-color: #F9FAFB; border-left: 3px solid #D1D5DB; padding: 12px 16px; margin: 16px 0;">${textToHtml(body)}</div>
                <p style="margin: 24px 0;">
                    <a href="${url}"
                        style="background-color: #2a93d1; color: white; padding: 12px 24px;
                        text-decoration: none; border-radius: 4px; display: inline-block;">
                        View &amp; Reply
                    </a>
                </p>
                <p style="color: #6B7280; font-size: 14px;">Or open it directly: ${url}</p>
            </div>
        `.trim();

		const subject = `[${APP_NAME}] New comment on requisition #${requisitionId}`;

		return { textEmail, htmlEmail, subject };
	},
	// A shared comment on a timesheet, sent to the other side (practice or DTSS),
	// or a practice's reason for sending it back, sent to DTSS.
	timesheetCommentEmail: (details: {
		timesheetId: string;
		professionalName: string;
		/** Already formatted, e.g. "Nov 16, 2026". */
		weekOf: string;
		place: string;
		/** "DTSS" to a practice; the person and their practice to DTSS. */
		author: string;
		body: string;
		status: string;
		sentBack?: boolean;
	}) => {
		const { timesheetId, professionalName, weekOf, place, author, body, status, sentBack = false } = details;
		const url = `${BASE_URL}/timesheets/${timesheetId}`;
		const sheet = `${professionalName}’s timesheet for the week of ${weekOf}`;
		const about = `${sheet}${place ? ` at ${place}` : ''}`;
		// Only worth saying while someone still has to act on the sheet.
		const state = sentBack
			? 'Correct it and resubmit it to the practice for review.'
			: status === 'PENDING'
				? 'This timesheet is waiting for the practice’s review.'
				: status === 'DISCREPANCY'
					? 'This timesheet was sent back for correction.'
					: '';
		const did = sentBack ? 'sent back' : 'commented on';
		const cta = sentBack ? 'Review timesheet' : 'View and reply';

		const textEmail = [
			`${author} ${did} ${about}${sentBack ? ' for correction' : ''}.`,
			body,
			...(state ? [state] : []),
			`${cta}:\n${url}`
		].join('\n\n');

		const htmlEmail = `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>${sentBack ? 'Timesheet sent back' : 'New timesheet comment'}</h2>
                <p style="color: #374151;"><strong>${escapeHtml(author)}</strong> ${did} ${escapeHtml(about)}${sentBack ? ' for correction' : ''}:</p>
                <div style="background-color: #F9FAFB; border-left: 3px solid #D1D5DB; padding: 12px 16px; margin: 16px 0;">${textToHtml(body)}</div>
                ${state ? `<p style="color: #374151;">${state}</p>` : ''}
                <p style="margin: 24px 0;">
                    <a href="${url}"
                        style="background-color: #2a93d1; color: white; padding: 12px 24px;
                        text-decoration: none; border-radius: 4px; display: inline-block;">
                        ${cta}
                    </a>
                </p>
                <p style="color: #6B7280; font-size: 14px;">Or open it directly: ${url}</p>
            </div>
        `.trim();

		// Header injection guard: names are user-entered.
		const subject = `[${APP_NAME}] ${sentBack ? 'Sent back:' : 'New comment on'} ${sheet}`.replace(/[\r\n]+/g, ' ');

		return { textEmail, htmlEmail, subject };
	},
	// Admin put a vetted professional forward on a perm requisition — tell the client.
	// The professional's name is fine here: clients already see applicants in full.
	recommendedCandidateClientEmail: (details: {
		requisitionId: number;
		applicationId: string;
		disciplineName: string;
		candidateName: string;
		note: string | null;
	}) => {
		const { requisitionId, applicationId, disciplineName, candidateName, note } = details;
		const url = `${BASE_URL}/requisitions/${requisitionId}/application/${applicationId}`;
		const subject = `[${APP_NAME}] We recommended a ${disciplineName} for requisition #${requisitionId}`;

		const textEmail = `
            Our team has recommended ${candidateName} for your ${disciplineName} position (requisition #${requisitionId}).

            ${note ? `Why we think they're a fit: ${note}\n` : ''}
            Review the candidate and approve or decline:
            ${url}
        `.trim();

		const htmlEmail = `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>A recommended candidate for requisition #${requisitionId}</h2>
                <p>Our team has vetted and recommended <strong>${escapeHtml(candidateName)}</strong> for your <strong>${escapeHtml(disciplineName)}</strong> position.</p>
                ${note ? `<div style="background-color: #EFF6FF; border-left: 3px solid #2a93d1; padding: 12px 16px; margin: 16px 0;">${textToHtml(note)}</div>` : ''}
                <p style="margin: 24px 0;">
                    <a href="${url}"
                        style="background-color: #2a93d1; color: white; padding: 12px 24px;
                        text-decoration: none; border-radius: 4px; display: inline-block;">
                        Review Candidate
                    </a>
                </p>
                <p style="color: #6B7280; font-size: 14px;">Or open it directly: ${url}</p>
            </div>
        `.trim();

		return { textEmail, htmlEmail, subject };
	},
	// Professional was put forward by our team. MUST NOT name the practice — the
	// practice stays masked until the application is approved.
	recommendedCandidateEmail: (details: {
		firstName: string | null;
		disciplineName: string;
		area: string | null;
		dashboardUrl: string;
	}) => {
		const { firstName, disciplineName, area, dashboardUrl } = details;
		const where = area ? ` near ${area}` : '';
		const subject = `You've been put forward for a permanent ${disciplineName} role`;

		const textEmail = `
            Hi ${firstName ?? 'there'},

            As discussed, our team has put you forward for a permanent ${disciplineName} position${where}. The practice will review your profile, and we'll let you know as soon as they decide.

            You can follow the status in your dashboard:
            ${dashboardUrl}
        `.trim();

		const htmlEmail = `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                <p>Hi ${escapeHtml(firstName ?? 'there')},</p>
                <p>As discussed, our team has put you forward for a <strong>permanent ${escapeHtml(disciplineName)}</strong> position${escapeHtml(where)}. The practice will review your profile, and we'll let you know as soon as they decide.</p>
                <p style="margin: 24px 0;">
                    <a href="${dashboardUrl}"
                        style="background-color: #2a93d1; color: white; padding: 12px 24px;
                        text-decoration: none; border-radius: 4px; display: inline-block;">
                        View My Applications
                    </a>
                </p>
            </div>
        `.trim();

		return { textEmail, htmlEmail, subject };
	},
	adminUserInviteEmail: (token: string) => {
		const verifyEmailURL = `${BASE_URL}/auth/invite/${token}`;
		const textEmail = `
            You have been invited to join ${APP_NAME} as an admin user.
            Click the link below to accept the invitation and set up your account:
            ${verifyEmailURL}

            This invitation will expire in 7 days.

            If you weren't expecting this invitation, you can safely ignore this email.
        `.trim();
		const htmlEmail = `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>Welcome to ${APP_NAME}</h2>
                <p>You have been invited to join ${APP_NAME} as an admin user.</p>
                <p style="margin: 24px 0;">
                    <a href="${verifyEmailURL}"
                        style="background-color: #4F46E5; color: white; padding: 12px 24px;
                        text-decoration: none; border-radius: 4px; display: inline-block;">
                        Accept Invitation
                    </a>
                </p>
                <p>Or copy and paste this link into your browser:</p>
                <p style="background-color: #F3F4F6; padding: 12px; border-radius: 4px; word-break: break-all;">
                    ${verifyEmailURL}
                </p>
                <p style="color: #6B7280; font-size: 14px;">This invitation will expire in 7 days.</p>
                <p style="color: #6B7280; font-size: 14px; margin-top: 24px;">
                    If you weren't expecting this invitation, you can safely ignore this email.
                </p>
            </div>
        `.trim();
		const subject = `You're invited to join ${APP_NAME} as an admin user`;
		return { textEmail, htmlEmail, subject };
	},
	workdayReminderEmail: (workdayDetails: {
		companyName: string;
		location: string;
		date: string;
		workdayStart: string;
		workdayEnd: string;
	}) => {
		const { companyName, location, date, workdayStart, workdayEnd } = workdayDetails;
		const textEmail = `
            Reminder: Your shift at ${companyName} is scheduled for ${date}.
            Location: ${location}
            Shift Start: ${workdayStart}
            Shift End: ${workdayEnd}
        `.trim();

		const htmlEmail = `
            <p>Reminder: Your shift at <strong>${companyName}</strong> is scheduled for <strong>${date}</strong>.</p>
            <p>Location: <strong>${location}</strong></p>
            <p>Shift Start: <strong>${workdayStart}</strong></p>
            <p>Shift End: <strong>${workdayEnd}</strong></p>
        `.trim();

		const subject = `Workday Reminder for ${companyName} on ${date} | ${APP_NAME}`;

		return { textEmail, htmlEmail, subject };
	},
	overdueInvoiceReminderEmail: (invoiceDetails: Invoice) => {
		const textEmail = `
            This is a reminder that your invoice is due on ${format(invoiceDetails.dueDate!, 'PPp')}.
            Please visit the link below to view and pay your invoice:
            ${invoiceDetails.stripeHostedUrl}

            If you have any questions, please contact us.
        `.trim();
		const htmlEmail = `
            <p>This is a reminder that your invoice is due on <strong>${format(invoiceDetails.dueDate!, 'PPp')}</strong>.</p>
            <p>Please visit the link below to view and pay your invoice:</p>
            <p><a href="${invoiceDetails.stripeHostedUrl}">${invoiceDetails.stripeHostedUrl}</a></p>
            <p>If you have any questions, please contact us.</p>
        `.trim();
		const subject = `Invoice Reminder - Due on ${format(invoiceDetails.dueDate!, 'PPp')} | ${APP_NAME}`;
		return { textEmail, htmlEmail, subject };
	},
	invoicePaymentSuccessEmail: (invoiceLink: string, paymentDate: string) => {
		const textEmail = `
            Thank you for your payment! Your invoice has been successfully paid on ${paymentDate}.
            You can view your invoice at the link below:
            ${invoiceLink}

            If you have any questions, please contact us.
        `.trim();
		const htmlEmail = `
            <p>Thank you for your payment! Your invoice has been successfully paid on <strong>${paymentDate}</strong>.</p>
            <p>You can view your invoice at the link below:</p>
            <p><a href="${invoiceLink}">${invoiceLink}</a></p>
            <p>If you have any questions, please contact us.</p>
        `.trim();
		const subject = `Payment Confirmation - Invoice Paid on ${paymentDate} | ${APP_NAME}`;
		return { textEmail, htmlEmail, subject };
	},
	recurrenceDayFilledEmail: (
		workdayDetails: {
			url: string;
			companyName: string;
			location: string;
			date: string;
			workdayStart: string;
			workdayEnd: string;
			discipline: string;
		},
		candidateDetails: {
			firstName: string;
			lastName: string;
		}
	) => {
		const { url, location, date, workdayStart, workdayEnd } = workdayDetails;
		const { firstName, lastName } = candidateDetails;
		const textEmail = `
            Your workday shift on ${date} has been filled by: ${firstName} ${lastName} for the following position:\n
            ${workdayDetails.discipline}\n
            Location: ${location}\n
            Shift Start: ${workdayStart}\n
            Shift End: ${workdayEnd}\n
            You can view the details of your workday at the link below:\n
            ${url}\n
            If you have any questions, please contact us.
        `.trim();
		const htmlEmail = `
            <p>Your workday shift on ${date} has been filled by: <strong>${firstName} ${lastName}</strong> for the following position:</p>
            <p><strong>${workdayDetails.discipline}</strong></p>
            <p>Location: <strong>${location}</strong></p>
            <p>Shift Start: <strong>${workdayStart}</strong></p>
            <p>Shift End: <strong>${workdayEnd}</strong></p>
            <p>You can view the details of your workday at the link below:</p>
            <p><a href="${url}">${url}</a></p>
            <p>If you have any questions, please contact us.</p>
        `.trim();
		const subject = `Workday Shift Filled | ${date} | ${APP_NAME}`;
		return { textEmail, htmlEmail, subject };
	},
	workdayCancelledEmail: (workdayDetails: {
		companyName: string;
		location: string;
		date: string;
		workdayStart: string;
		workdayEnd: string;
	}) => {
		return {
			textEmail: `
            Your workday at ${workdayDetails.companyName} scheduled for ${workdayDetails.date} has been cancelled.\n
            Location: ${workdayDetails.location}\n
            Shift Start: ${workdayDetails.workdayStart}\n
            Shift End: ${workdayDetails.workdayEnd}\n
            If you have any questions, please contact us.
        `.trim(),
			htmlEmail: `
            <p>Your workday at <strong>${workdayDetails.companyName}</strong> scheduled for <strong>${workdayDetails.date}</strong> has been cancelled.</p>
            <p>Location: <strong>${workdayDetails.location}</strong></p>
            <p>Shift Start: <strong>${workdayDetails.workdayStart}</strong></p>
            <p>Shift End: <strong>${workdayDetails.workdayEnd}</strong></p>
            <p>If you have any questions, please contact us.</p>
        `.trim(),
			subject: `Workday Shift Cancelled | ${APP_NAME}`
		};
	},
	workdayRepostedNotificationEmail: (workdayDetails: {
		clientName: string;
		companyName: string;
		location: string;
		date: string;
		workdayStart: string;
		workdayEnd: string;
		candidateName: string;
		discipline: string;
		url: string;
	}) => {
		return {
			textEmail: `
            Dear ${workdayDetails.clientName},

            Unfortunately ${workdayDetails.candidateName} had to repost (${workdayDetails.date}) on ${workdayDetails.discipline}. We are working on re-filling this day.

            Thanks,
            DTSS Management.`.trim(),
			htmlEmail: `
            <p>Dear ${workdayDetails.clientName},</p>

            <p>Unfortunately ${workdayDetails.candidateName} had to repost (${workdayDetails.date}) on ${workdayDetails.discipline}. We are working on re-filling this day.</p>

            <p>
                Thanks,<br>
                DTSS Management.
            </p>
        `.trim(),
			subject: `Workday Shift Reposted | ${APP_NAME}`
		};
	},
	newSupportTicketEmail: (ticketDetails: { reportedBy: string; createdAt: string; id: string }) => {
		return { textEmail: '', htmlEmail: '', subject: '' };
	},
	supportTicketCommentAddedEmail: (ticketDetails: {
		id: string;
		title: string;
		createdAt: string;
	}) => {
		return { textEmail: '', htmlEmail: '', subject: '' };
	},
	adminUserRequestNotificationEmail: (userDetails: {
		firstName: string;
		lastName: string;
		email: string;
		role: keyof typeof USER_ROLES;
	}) => {
		return {
			textEmail: `
            Dear Admin,
            
            ${userDetails.firstName} ${userDetails.lastName} has requested a ${userDetails.role
							.split('_')
							.map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
							.join(
								' '
							)} account. Log in to Accept or Reject their request by marking them Active or Inactive.
            `,
			htmlEmail: `
            <p>Dear Admin,</p>
            <p>${userDetails.firstName} ${userDetails.lastName} has requested a ${userDetails.role
							.split('_')
							.map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
							.join(
								' '
							)} account. Log in to Accept or Reject their request by marking them Active or Inactive.</p>
        `.trim(),
			subject: `New User Request | ${APP_NAME}`
		};
	},
	userRequestApprovedNotificationEmail: (userDetails: {
		firstName: string;
		lastName: string;
		email: string;
		role: keyof typeof USER_ROLES;
	}) => {
		return {
			textEmail: `
            Hello ${userDetails.firstName} ${userDetails.lastName},

            Your request for a ${userDetails.role
							.split('_')
							.map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
							.join(
								' '
							)} account has been approved. You can now log in and start using your account.
            `,
			htmlEmail: `
            <p>Hello ${userDetails.firstName} ${userDetails.lastName},</p>
            <p>Your request for a ${userDetails.role
							.split('_')
							.map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
							.join(
								' '
							)} account has been approved. You can now log in and start using your account.</p>
        `.trim(),
			subject: `User Request Approved | ${APP_NAME}`
		};
	},
	// `location` is the practice's general area (city, state) — never its name or
	// street address. Candidate-facing notifications are outside the app's
	// masking, so a full address here would hand over exactly what
	// $lib/server/privacy/clientIdentity withholds until a shift is claimed.
	//
	// "matches your ... credentials and availability" is a LOAD-BEARING claim.
	// It became true when notifyQualifiedCandidatesOfNewWorkdays started
	// hard-filtering recipients on availability, and `workdayDetails.days` is built
	// PER RECIPIENT there so this list contains only the dates this person can
	// actually take. A shared day list would mail someone a Saturday they told us
	// they do not work, directly under a sentence claiming the opposite — so if the
	// caller is ever refactored, that per-recipient construction must survive.
	qualifiedCandidateNotificationEmail: (
		candidateDetails: { firstName: string; lastName: string },
		workdayDetails: {
			discipline: string;
			location: string;
			experience: string;
			days: Array<{ date: string; workdayStart: string; workdayEnd: string }>;
		}
	) => {
		const daysText = workdayDetails.days.length
			? workdayDetails.days
					.map((d) => `              - ${d.date}: ${d.workdayStart} - ${d.workdayEnd}`)
					.join('\n')
			: '              (See requisition for details)';
		const daysHtml = workdayDetails.days.length
			? workdayDetails.days
					.map((d) => `<li><strong>${d.date}:</strong> ${d.workdayStart} - ${d.workdayEnd}</li>`)
					.join('')
			: '<li>(See requisition for details)</li>';

		return {
			textEmail: `
            Hello ${candidateDetails.firstName} ${candidateDetails.lastName},

            A new job has been created that matches your: ${workdayDetails.discipline} credentials and availability.

            More info on the Requisition:
            Desired Experience: ${workdayDetails.experience}
            Area: ${workdayDetails.location}

            Assignment Dates and Times:
${daysText}

            Log in to your personal account or call us at (888) 653-1657 to accept this position.
            `,
			htmlEmail: `
            <p>Hello ${candidateDetails.firstName} ${candidateDetails.lastName},</p>

            <p>A new job has been created that matches your: <strong>${workdayDetails.discipline}</strong> credentials and availability.</p>

            <p>More info on the Requisition:</p>
            <ul>
                <li><strong>Desired Experience:</strong> ${workdayDetails.experience}</li>
                <li><strong>Area:</strong> ${workdayDetails.location}</li>
            </ul>

            <p><strong>Assignment Dates and Times:</strong></p>
            <ul>${daysHtml}</ul>

            <p>Log in to your personal account or call us at (888) 653-1657 to accept this position.</p>
            `.trim(),
			subject: `New Requisition Available | ${APP_NAME}`
		};
	},
	// The message itself stays in the app: it may name a practice, and emails get
	// forwarded. See the identity masking notes in the design docs' appendix.
	newConversationEmail: (recipient: { firstName: string | null }, details: { url: string }) => {
		const name = recipient.firstName ?? 'there';
		return {
			subject: `You have a new conversation | ${APP_NAME}`,
			textEmail: `
            Hello ${name},

            Someone started a conversation with you on ${APP_NAME}.

            Read it and reply here: ${details.url}
            `,
			htmlEmail: `
            <p>Hello ${name},</p>
            <p>Someone started a conversation with you on ${APP_NAME}.</p>
            <p><a href="${details.url}">Read it and reply</a></p>
            `
		};
	},
	unreadMessagesEmail: (
		recipient: { firstName: string | null },
		details: { conversationCount: number; url: string }
	) => {
		const name = recipient.firstName ?? 'there';
		const what =
			details.conversationCount === 1
				? 'an unread message'
				: `unread messages in ${details.conversationCount} conversations`;
		return {
			subject: `You have unread messages | ${APP_NAME}`,
			textEmail: `
            Hello ${name},

            You have ${what} on ${APP_NAME}.

            Read and reply here: ${details.url}
            `,
			htmlEmail: `
            <p>Hello ${name},</p>
            <p>You have ${what} on ${APP_NAME}.</p>
            <p><a href="${details.url}">Read and reply</a></p>
            `
		};
	},
	candidateAssignedNotificationEmail: (
		candidateDetails: { firstName: string | null },
		details: {
			daysLanguage: string;
			disciplineName: string;
			requisitionNumber: number;
			loginUrl: string;
		}
	) => {
		const name = candidateDetails.firstName ?? 'there';
		return {
			subject: `You've been assigned a shift | ${APP_NAME}`,
			textEmail: `
            Hello ${name},

            You have been assigned by DTSS to requisition #${details.requisitionNumber}: ${details.disciplineName} for ${details.daysLanguage}.

            Please log in to DTSS to verify your shift start times: ${details.loginUrl}

            Thanks for working with ${APP_NAME}.
            `,
			htmlEmail: `
            <p>Hello ${name},</p>
            <p>You have been assigned by DTSS to requsition <strong>#${details.requisitionNumber}: ${details.disciplineName}</strong> for <strong>${details.daysLanguage}</strong>.</p>
            <p>Please log in to DTSS to verify your shift start times: <a href="${details.loginUrl}">${details.loginUrl}</a></p>
            <p>Thanks for working with ${APP_NAME}.</p>
            `.trim()
		};
	},
	applicationApprovedNotificationEmail: (
		candidateDetails: { firstName: string | null },
		details: { discipline: string; company: string; dashboardUrl: string }
	) => {
		const name = candidateDetails.firstName ?? 'there';
		return {
			subject: `Your application was approved | ${APP_NAME}`,
			textEmail: `
            Hello ${name},

            Good news — your application for the ${details.discipline} position at ${details.company} was approved.

            The business will be in touch with next steps. You can also check your candidate dashboard for updates: ${details.dashboardUrl}

            Thanks for using ${APP_NAME}.
            `,
			htmlEmail: `
            <p>Hello ${name},</p>
            <p>Good news — your application for the <strong>${details.discipline}</strong> position at <strong>${details.company}</strong> was approved.</p>
            <p>The business will be in touch with next steps. You can also check your candidate dashboard for updates: <a href="${details.dashboardUrl}">${details.dashboardUrl}</a></p>
            <p>Thanks for using ${APP_NAME}.</p>
            `.trim()
		};
	},
	applicationDeniedNotificationEmail: (
		candidateDetails: { firstName: string | null },
		details: { discipline: string; company: string }
	) => {
		const name = candidateDetails.firstName ?? 'there';
		return {
			subject: `Update on your application | ${APP_NAME}`,
			textEmail: `
            Hello ${name},

            Thank you for applying to the ${details.discipline} position at ${details.company}. This business has moved forward with another application. We hope to have more positions available soon — keep an eye on the job board for new openings.

            Thanks for using ${APP_NAME}.
            `,
			htmlEmail: `
            <p>Hello ${name},</p>
            <p>Thank you for applying to the <strong>${details.discipline}</strong> position at <strong>${details.company}</strong>. This business has moved forward with another application. We hope to have more positions available soon — keep an eye on the job board for new openings.</p>
            <p>Thanks for using ${APP_NAME}.</p>
            `.trim()
		};
	},
	timesheetVerificationNotificationEmail: (
		candidateDetails: { firstName: string; lastName: string },
		workdayDetails: {
			timesheetUrl: string;
			clientName: string;
			discipline: string;
			location: string;
			date: string;
			workdayStart: string;
			workdayEnd: string;
			requisitionNumber: string;
			/** DTSS's comment when it resubmits a corrected sheet. */
			comment?: string;
		}
	) => {
		return {
			textEmail: `
            Hello ${workdayDetails.clientName},

            A timesheet has been completed for Requisition Number: ${workdayDetails.requisitionNumber}. You can access and review the associated timesheet at ${workdayDetails.timesheetUrl}.
${workdayDetails.comment ? `\n            Comment from Dental Temps Staffing Solutions:\n            ${workdayDetails.comment}\n` : ''}            
            Please accept or dispute by clicking "Approve" or "Reject". Any discrepancies will be addressed by a system administrator, prior to processing of any payments. 
            
            Note: If you have not validated and signed the stated invoice within 24 hours, the amount due may be charged to your form of payment currently on file.

            Thank you,
            Dental Temps Staffing Solutions`.trim(),
			htmlEmail: '',
			subject: `Timesheet Verification Needed | ${APP_NAME}`
		};
	},
	invoicePaymentProcessedNotificationEmail: (paymentDetails: {
		clientName: string;
		// Requisition-based invoices reference the requisition; one-off invoices fall
		// back to the invoice description. Both may be null (then we say neither).
		requisitionNumber?: string | null;
		description?: string | null;
		invoiceId: string;
		transactionAmount: string;
	}) => {
		const contact = contactClause('this payment');
		const invoiceUrl = `${BASE_URL}/invoices/${paymentDetails.invoiceId}`;
		// Requisition number for requisition-based invoices; the description for
		// one-offs; nothing if we have neither. The invoice link below always
		// carries the full details.
		const forClause = paymentDetails.requisitionNumber
			? ` for your requisition (Requisition #${paymentDetails.requisitionNumber})`
			: paymentDetails.description
				? ` for ${paymentDetails.description}`
				: '';
		return {
			textEmail: `
            Hello ${paymentDetails.clientName},

            A payment of ${paymentDetails.transactionAmount} was processed${forClause}.

            You can view the invoice details here: ${invoiceUrl}

            ${contact.text}

            Thank you,

            Dental Temps Staffing Solutions`,
			htmlEmail: `
            <p>Hello ${paymentDetails.clientName},</p>

            <p>A payment of <strong>${paymentDetails.transactionAmount}</strong> was processed${forClause}.</p>

            <p>You can <a href="${invoiceUrl}">view the invoice details here</a>.</p>

            ${contact.html}

            <p>Thank you,</p>
            <p>Dental Temps Staffing Solutions</p>
            `.trim(),
			subject: `Invoice Payment Processed | ${APP_NAME}`
		};
	},
	// Bank (ACH) debit started — settles in a few business days. Sent so a
	// practice doesn't pay a second time while the first payment is in flight.
	invoicePaymentProcessingNotificationEmail: (paymentDetails: {
		clientName: string;
		requisitionNumber?: string | null;
		description?: string | null;
		invoiceId: string;
		transactionAmount: string;
	}) => {
		const contact = contactClause('this payment');
		const invoiceUrl = `${BASE_URL}/invoices/${paymentDetails.invoiceId}`;
		const forClause = paymentDetails.requisitionNumber
			? ` for your requisition (Requisition #${paymentDetails.requisitionNumber})`
			: paymentDetails.description
				? ` for ${paymentDetails.description}`
				: '';
		return {
			textEmail: `
            Hello ${paymentDetails.clientName},

            We received your bank payment of ${paymentDetails.transactionAmount}${forClause}. Bank payments take 3–5 business days to clear. There's nothing more you need to do, and please don't pay this invoice again.

            We'll email you again once it clears. You can follow it here: ${invoiceUrl}

            ${contact.text}

            Thank you,

            Dental Temps Staffing Solutions`,
			htmlEmail: `
            <p>Hello ${paymentDetails.clientName},</p>

            <p>We received your bank payment of <strong>${paymentDetails.transactionAmount}</strong>${forClause}. Bank payments take 3–5 business days to clear. There's nothing more you need to do, and please don't pay this invoice again.</p>

            <p>We'll email you again once it clears. You can <a href="${invoiceUrl}">follow it here</a>.</p>

            ${contact.html}

            <p>Thank you,</p>
            <p>Dental Temps Staffing Solutions</p>
            `.trim(),
			subject: `Payment Received — Processing | ${APP_NAME}`
		};
	},
	miscelaneousTransactionNotificationEmail: (transactionDetails: {
		clientName: string;
		transactionAmount: string;
		transactionType: string;
		transactionReason: string;
	}) => {
		return {
			textEmail: `
            Hello ${transactionDetails.clientName},

            A ${transactionDetails.transactionType} was processed with an amount of ${transactionDetails.transactionAmount}.

            The following reason was given for the ${transactionDetails.transactionType}:

            ${transactionDetails.transactionReason}

            For any questions about this charge, please contact us at ${env.COMPANY_REPLY_TO_EMAIL} or call us at ${env.COMPANY_PHONE_NUMBER}.

            Thank you,
            Dental Temps Staffing Solutions`,
			htmlEmail: `
            <p>Hello ${transactionDetails.clientName},</p>

            <p>A ${transactionDetails.transactionType} was processed with an amount of ${transactionDetails.transactionAmount}.</p>

            <p>The following reason was given for the ${transactionDetails.transactionType}:</p>

            <p>${transactionDetails.transactionReason}</p>

            <p>For any questions about this charge, please contact us at <a href="mailto:${env.COMPANY_REPLY_TO_EMAIL}">${env.COMPANY_REPLY_TO_EMAIL}</a> or call us at ${env.COMPANY_PHONE_NUMBER}.</p>

            <p>Thank you,</p>
            <p>Dental Temps Staffing Solutions</p>
            `.trim(),
			subject: `Miscellaneous Transaction Processed | ${APP_NAME}`
		};
	},
	invoiceVoidedNotificationEmail: (voidDetails: {
		clientName: string;
		invoiceNumber: string;
		reason: string;
	}) => {
		return {
			textEmail: `
            Hello ${voidDetails.clientName},

            Invoice ${voidDetails.invoiceNumber} has been voided and is no longer due.

            The following reason was given:

            ${voidDetails.reason}

            For any questions about this invoice, please contact us at ${env.COMPANY_REPLY_TO_EMAIL} or call us at ${env.COMPANY_PHONE_NUMBER}.

            Thank you,
            Dental Temps Staffing Solutions`,
			htmlEmail: `
            <p>Hello ${voidDetails.clientName},</p>

            <p>Invoice <strong>${voidDetails.invoiceNumber}</strong> has been voided and is no longer due.</p>

            <p>The following reason was given:</p>

            <p>${voidDetails.reason}</p>

            <p>For any questions about this invoice, please contact us at <a href="mailto:${env.COMPANY_REPLY_TO_EMAIL}">${env.COMPANY_REPLY_TO_EMAIL}</a> or call us at ${env.COMPANY_PHONE_NUMBER}.</p>

            <p>Thank you,</p>
            <p>Dental Temps Staffing Solutions</p>
            `.trim(),
			subject: `Invoice Voided | ${APP_NAME}`
		};
	},
	invoiceCreatedNotificationEmail: (invoiceDetails: {
		clientName: string;
		invoiceNumber: string;
		description: string | null;
		amount: string;
		dueDate: string | null;
		invoiceUrl: string;
		/** Stripe-backed invoices can be paid from the link; paper ones cannot. */
		isPayableOnline: boolean;
	}) => {
		const dueLine = invoiceDetails.dueDate ? `Due date: ${invoiceDetails.dueDate}` : '';
		const descriptionLine = invoiceDetails.description
			? `Description: ${invoiceDetails.description}`
			: '';
		const callToAction = invoiceDetails.isPayableOnline
			? 'You can view and pay this invoice online:'
			: 'You can view this invoice here:';
		const linkLabel = invoiceDetails.isPayableOnline ? 'View & Pay Invoice' : 'View Invoice';

		return {
			textEmail: `
            Hello ${invoiceDetails.clientName},

            A new invoice has been issued to your account.

            Invoice: ${invoiceDetails.invoiceNumber}
            Amount: ${invoiceDetails.amount}
            ${descriptionLine}
            ${dueLine}

            ${callToAction}
            ${invoiceDetails.invoiceUrl}

            For any questions about this invoice, please contact us at ${env.COMPANY_REPLY_TO_EMAIL} or call us at ${env.COMPANY_PHONE_NUMBER}.

            Thank you,
            Dental Temps Staffing Solutions`,
			htmlEmail: `
            <p>Hello ${invoiceDetails.clientName},</p>

            <p>A new invoice has been issued to your account.</p>

            <ul>
              <li><strong>Invoice:</strong> ${invoiceDetails.invoiceNumber}</li>
              <li><strong>Amount:</strong> ${invoiceDetails.amount}</li>
              ${invoiceDetails.description ? `<li><strong>Description:</strong> ${invoiceDetails.description}</li>` : ''}
              ${invoiceDetails.dueDate ? `<li><strong>Due date:</strong> ${invoiceDetails.dueDate}</li>` : ''}
            </ul>

            <p>${callToAction}</p>

            <p><a href="${invoiceDetails.invoiceUrl}">${linkLabel}</a></p>

            <p>For any questions about this invoice, please contact us at <a href="mailto:${env.COMPANY_REPLY_TO_EMAIL}">${env.COMPANY_REPLY_TO_EMAIL}</a> or call us at ${env.COMPANY_PHONE_NUMBER}.</p>

            <p>Thank you,</p>
            <p>Dental Temps Staffing Solutions</p>
            `.trim(),
			subject: `New Invoice ${invoiceDetails.invoiceNumber} | ${APP_NAME}`
		};
	},
	supportTicketSubmissionNotificationEmail: () => {
		return {
			textEmail: `
            Dear Admin User,

            A new Support Ticket has been submitted in the system. Login to the application to see the new ticket.
            `.trim(),
			htmlEmail: `
            <p>Dear Admin User,</p>

            <p>A new Support Ticket has been submitted in the system. Login to the application to see the new ticket.</p>
            `.trim(),
			subject: `New Support Ticket Submitted | ${APP_NAME}`
		};
	},

	/**
	 * Certification expiry series: 60/30/14/7 days, day-of, and the day after.
	 *
	 * One template, branching on `stage`, because the shape is identical and the only
	 * real differences are urgency and tense. The day-after ("EXPIRED") variant exists
	 * because "expires today" reads as *still fine* while the lockout actually starts
	 * the next morning — that is the message that reports a consequence in effect.
	 *
	 * No practice is named anywhere here, so the candidate-facing privacy rule further
	 * down this file (city/state only, never name or street) is not engaged.
	 */
	credentialExpiryReminderEmail: (details: {
		firstName: string;
		disciplineName: string;
		abbreviation: string;
		expiresOn: string;
		daysUntil: number;
		stage: 'D60' | 'D30' | 'D14' | 'D7' | 'D0' | 'EXPIRED';
		/** Which credential. The copy must never name the wrong one — they would
		 *  renew the thing that was not expiring. */
		track: 'LICENSE' | 'CERTIFICATION';
		uploadUrl: string;
	}) => {
		const { firstName, disciplineName, abbreviation, expiresOn, daysUntil, stage, track, uploadUrl } =
			details;

		const isLicense = track === 'LICENSE';
		// "license or registration": several disciplines register rather than license,
		// and the platform gates both the same way. Naming only one sends half the
		// audience hunting for a document they do not have.
		const noun = isLicense ? 'license or registration' : 'certification';
		// Both tracks are now fixed the same way — by uploading a current document.
		// The certification's date used to live on the Experience & Rates entry, and
		// this copy still sent people there after that stopped being true.
		const remedy = isLicense
			? 'Upload a current license or registration'
			: 'Upload a current certificate';
		const cta = isLicense ? 'Upload your license/registration' : 'Upload your certificate';

		const expired = stage === 'EXPIRED';
		const when =
			daysUntil > 1 ? `in ${daysUntil} days` : daysUntil === 1 ? 'tomorrow' : 'today';

		const subject = expired
			? `Action needed: your ${abbreviation} shifts are hidden | ${APP_NAME}`
			: stage === 'D0'
				? `Your ${disciplineName} ${noun} expires today | ${APP_NAME}`
				: stage === 'D7'
					? `7 days left: renew your ${disciplineName} ${noun} | ${APP_NAME}`
					: `Your ${disciplineName} ${noun} expires ${expiresOn} | ${APP_NAME}`;

		const lede = expired
			? `Your ${disciplineName} (${abbreviation}) ${noun} expired on ${expiresOn}, so ${abbreviation} shifts are no longer showing in your account.`
			: `Your ${disciplineName} (${abbreviation}) ${noun} expires ${when}, on ${expiresOn}.`;

		const consequence = expired
			? `${remedy} to get those shifts back. Your other disciplines are not affected, and nothing else about your profile has changed.`
			: `If it lapses, ${abbreviation} shifts will be hidden from your account until you renew. Your other disciplines are not affected.`;

		const textEmail = `
Hi ${firstName},

${lede}

${consequence}

${cta}: ${uploadUrl}

— Dental Temps Staffing Solutions
        `.trim();

		const htmlEmail = `
            <p>Hi ${firstName},</p>
            <p>${lede}</p>
            <p>${consequence}</p>
            <p style="margin:24px 0;">
              <a href="${uploadUrl}"
                 style="background-color:#2a93d1;color:#ffffff;padding:12px 20px;border-radius:6px;text-decoration:none;display:inline-block;font-weight:600;">
                ${cta}
              </a>
            </p>
            <p style="color:#6b7280;font-size:13px;">— Dental Temps Staffing Solutions</p>
        `.trim();

		return { textEmail, htmlEmail, subject };
	},

	/**
	 * Weekly internal digest of credential state. Ordered by urgency: a professional
	 * booked onto a shift with a lapsed credential comes first, because that is the one
	 * case the lockout does NOT protect against — hiding future listings does nothing
	 * about a shift already on the calendar.
	 */
	/**
	 * The 30-day grace on a MISSING license has run out. A different event from an
	 * expiry: nothing lapsed, we simply never received one, and the consequence has
	 * just landed. Sent once.
	 */
	licenseGraceExpiredEmail: (details: {
		firstName: string;
		disciplineName: string;
		abbreviation: string;
		uploadUrl: string;
	}) => {
		const { firstName, disciplineName, abbreviation, uploadUrl } = details;

		const textEmail = `
Hi ${firstName},

We still do not have a current ${disciplineName} (${abbreviation}) license on file for you, so ${abbreviation} shifts are no longer showing in your account.

This is not permanent — upload your license and those shifts come straight back. Your other disciplines are not affected.

Upload your license: ${uploadUrl}

If you believe this is a mistake, reply to this email and we will sort it out.

— Dental Temps Staffing Solutions
        `.trim();

		const htmlEmail = `
            <p>Hi ${firstName},</p>
            <p>We still do not have a current <strong>${disciplineName} (${abbreviation})</strong> license on file for you, so ${abbreviation} shifts are no longer showing in your account.</p>
            <p>This is not permanent — upload your license and those shifts come straight back. Your other disciplines are not affected.</p>
            <p style="margin:24px 0;">
              <a href="${uploadUrl}"
                 style="background-color:#2a93d1;color:#ffffff;padding:12px 20px;border-radius:6px;text-decoration:none;display:inline-block;font-weight:600;">
                Upload your license
              </a>
            </p>
            <p>If you believe this is a mistake, reply to this email and we will sort it out.</p>
            <p style="color:#6b7280;font-size:13px;">— Dental Temps Staffing Solutions</p>
        `.trim();

		return {
			textEmail,
			htmlEmail,
			subject: `Action needed: your ${abbreviation} shifts are hidden | ${APP_NAME}`
		};
	},

	/**
	 * A discipline legally requires a license and none is on file. Sent on demand from
	 * the admin Compliance page; the fortnightly nudge carries the same message as a
	 * campaign. `deadline` is when the 30-day grace runs out.
	 */
	licenseMissingEmail: (details: {
		firstName: string;
		disciplineName: string;
		abbreviation: string;
		deadline: string;
		uploadUrl: string;
	}) => {
		const { firstName, disciplineName, abbreviation, deadline, uploadUrl } = details;

		const textEmail = `
Hi ${firstName},

${disciplineName} (${abbreviation}) legally requires a current license or registration, and we do not have one on file for you yet.

Please upload it by ${deadline}. After that, ${abbreviation} shifts will be hidden from your account until we have it — your other disciplines are not affected.

Upload your license: ${uploadUrl}

If you have already sent it to us, no action is needed.

— Dental Temps Staffing Solutions
        `.trim();

		const htmlEmail = `
            <p>Hi ${firstName},</p>
            <p><strong>${disciplineName} (${abbreviation})</strong> legally requires a current license or registration, and we do not have one on file for you yet.</p>
            <p>Please upload it by <strong>${deadline}</strong>. After that, ${abbreviation} shifts will be hidden from your account until we have it — your other disciplines are not affected.</p>
            <p style="margin:24px 0;">
              <a href="${uploadUrl}"
                 style="background-color:#2a93d1;color:#ffffff;padding:12px 20px;border-radius:6px;text-decoration:none;display:inline-block;font-weight:600;">
                Upload your license
              </a>
            </p>
            <p>If you have already sent it to us, no action is needed.</p>
            <p style="color:#6b7280;font-size:13px;">— Dental Temps Staffing Solutions</p>
        `.trim();

		return {
			textEmail,
			htmlEmail,
			subject: `Action needed: upload your ${abbreviation} license | ${APP_NAME}`
		};
	},

	certExpiryDigestAdminEmail: (details: {
		bookedWithExpired: Array<{ name: string; discipline: string; expiresOn: string; shiftDates: string; candidateId: string }>;
		expired: Array<{ name: string; discipline: string; expiresOn: string; candidateId: string }>;
		expiring: Array<{ name: string; discipline: string; expiresOn: string; candidateId: string }>;
		missing: Array<{ discipline: string; count: number }>;
		recent: Array<{ name: string; discipline: string; expiresOn: string; candidateId: string }>;
	}) => {
		const { bookedWithExpired, expired, expiring, missing, recent } = details;
		const link = (id: string) => `${BASE_URL}/professionals/${id}`;

		const rows = (
			items: Array<{ name: string; discipline: string; expiresOn: string; candidateId: string; shiftDates?: string }>
		) =>
			items
				.map(
					(i) => `
              <tr>
                <td style="padding:8px;border-bottom:1px solid #e5e7eb;">${i.name}</td>
                <td style="padding:8px;border-bottom:1px solid #e5e7eb;">${i.discipline}</td>
                <td style="padding:8px;border-bottom:1px solid #e5e7eb;">${i.expiresOn}</td>
                ${i.shiftDates ? `<td style="padding:8px;border-bottom:1px solid #e5e7eb;">${i.shiftDates}</td>` : ''}
                <td style="padding:8px;border-bottom:1px solid #e5e7eb;"><a href="${link(i.candidateId)}">View</a></td>
              </tr>`
				)
				.join('');

		const section = (
			title: string,
			items: Array<{ name: string; discipline: string; expiresOn: string; candidateId: string; shiftDates?: string }>,
			extraHeader?: string,
			accent?: string
		) =>
			items.length === 0
				? ''
				: `
            <h3 style="margin:24px 0 8px;${accent ? `color:${accent};` : ''}">${title} (${items.length})</h3>
            <table style="width:100%;border-collapse:collapse;font-size:14px;">
              <tr style="text-align:left;background:#f9fafb;">
                <th style="padding:8px;">Professional</th>
                <th style="padding:8px;">Discipline</th>
                <th style="padding:8px;">Expires</th>
                ${extraHeader ? `<th style="padding:8px;">${extraHeader}</th>` : ''}
                <th style="padding:8px;"></th>
              </tr>
              ${rows(items)}
            </table>`;

		const missingBlock =
			missing.length === 0
				? ''
				: `
            <h3 style="margin:24px 0 8px;">No certificate on file (${missing.reduce((n, m) => n + m.count, 0)})</h3>
            <p style="font-size:13px;color:#6b7280;margin:0 0 8px;">
              These professionals are still visible and bookable — this is a backlog to collect, not a lockout.
            </p>
            <table style="width:100%;border-collapse:collapse;font-size:14px;">
              <tr style="text-align:left;background:#f9fafb;">
                <th style="padding:8px;">Discipline</th><th style="padding:8px;">Professionals</th>
              </tr>
              ${missing.map((m) => `<tr><td style="padding:8px;border-bottom:1px solid #e5e7eb;">${m.discipline}</td><td style="padding:8px;border-bottom:1px solid #e5e7eb;">${m.count}</td></tr>`).join('')}
            </table>`;

		const htmlEmail = `
            <h2 style="margin:0 0 4px;">Certification digest</h2>
            <p style="color:#6b7280;font-size:13px;margin:0;">Weekly summary of credential status across active professionals.</p>
            ${section('⚠ Expired credential with upcoming booked shifts', bookedWithExpired, 'Shifts', '#b91c1c')}
            ${section('Expired — shifts hidden now', expired, undefined, '#b91c1c')}
            ${section('Expiring within 30 days', expiring)}
            ${missingBlock}
            ${section('Certificates added in the last 7 days', recent)}
        `.trim();

		const textEmail = [
			'Certification digest',
			'',
			`Expired with upcoming booked shifts: ${bookedWithExpired.length}`,
			`Expired (shifts hidden): ${expired.length}`,
			`Expiring within 30 days: ${expiring.length}`,
			`No certificate on file: ${missing.reduce((n, m) => n + m.count, 0)}`,
			`Added in the last 7 days: ${recent.length}`,
			'',
			`${BASE_URL}/professionals`
		].join('\n');

		return { textEmail, htmlEmail, subject: `Certification digest | ${APP_NAME}` };
	},

	// --- E-signature (Documenso) -------------------------------------------
	// The signing link is the recipient's personal Documenso link; we deliver it
	// ourselves because envelopes are sent with distribution NONE.

	signatureRequestEmail: (details: {
		firstName: string | null;
		documentTitle: string;
		organisationName: string;
		signingUrl: string;
		portalUrl: string;
	}) => {
		const hello = details.firstName ? `Hello ${details.firstName},` : 'Hello,';
		const contact = contactClause('this agreement');
		const textEmail = [
			hello,
			'',
			`Your ${details.documentTitle} for ${details.organisationName} is ready for your signature.`,
			'',
			`Review and sign: ${details.signingUrl}`,
			'',
			`You can also find it any time under Settings → Documents: ${details.portalUrl}`,
			'',
			contact.text,
			'',
			'Thank you,',
			'Dental Temps Staffing Solutions'
		].join('\n');
		const htmlEmail = signatureEmailHtml({
			hello,
			lines: [
				`Your <strong>${escapeHtml(details.documentTitle)}</strong> for ${escapeHtml(details.organisationName)} is ready for your signature.`
			],
			ctaLabel: 'Review & Sign',
			ctaUrl: details.signingUrl,
			after: `You can also find it any time under <a href="${details.portalUrl}">Settings → Documents</a>.`,
			contactHtml: contact.html
		});
		return {
			textEmail,
			htmlEmail,
			subject: `Please sign your ${details.documentTitle} | ${APP_NAME}`
		};
	},

	signatureReminderEmail: (details: {
		firstName: string | null;
		documentTitle: string;
		organisationName: string;
		signingUrl: string;
		daysOutstanding: number;
		finalNotice: boolean;
	}) => {
		const hello = details.firstName ? `Hello ${details.firstName},` : 'Hello,';
		const contact = contactClause('this agreement');
		const lead = details.finalNotice
			? `This is a final reminder: your ${details.documentTitle} for ${details.organisationName} still needs your signature.`
			: `A friendly reminder that your ${details.documentTitle} for ${details.organisationName} is still waiting for your signature (sent ${details.daysOutstanding} days ago).`;
		const textEmail = [
			hello,
			'',
			lead,
			'',
			`Review and sign: ${details.signingUrl}`,
			'',
			'It only takes a couple of minutes.',
			'',
			contact.text,
			'',
			'Thank you,',
			'Dental Temps Staffing Solutions'
		].join('\n');
		const htmlEmail = signatureEmailHtml({
			hello,
			lines: [escapeHtml(lead), 'It only takes a couple of minutes.'],
			ctaLabel: 'Review & Sign',
			ctaUrl: details.signingUrl,
			contactHtml: contact.html
		});
		return {
			textEmail,
			htmlEmail,
			subject: `${details.finalNotice ? 'Final reminder' : 'Reminder'}: please sign your ${details.documentTitle} | ${APP_NAME}`
		};
	},

	signatureCountersignEmail: (details: {
		name: string;
		documentTitle: string;
		organisationName: string;
		signingUrl: string;
		reminder: boolean;
	}) => {
		const lead = details.reminder
			? `${details.organisationName} signed their ${details.documentTitle} and it is still waiting for your countersignature.`
			: `${details.organisationName} has signed their ${details.documentTitle}. It now needs your countersignature to be complete.`;
		const textEmail = [`Hello ${details.name},`, '', lead, '', `Countersign: ${details.signingUrl}`].join(
			'\n'
		);
		const htmlEmail = signatureEmailHtml({
			hello: `Hello ${escapeHtml(details.name)},`,
			lines: [escapeHtml(lead)],
			ctaLabel: 'Countersign',
			ctaUrl: details.signingUrl
		});
		return {
			textEmail,
			htmlEmail,
			subject: `${details.reminder ? 'Reminder: ' : ''}Countersign ${details.documentTitle} — ${details.organisationName}`
		};
	},

	signatureCompletedEmail: (details: {
		firstName: string | null;
		documentTitle: string;
		organisationName: string;
		portalUrl: string;
	}) => {
		const hello = details.firstName ? `Hello ${details.firstName},` : 'Hello,';
		const textEmail = [
			hello,
			'',
			`Your ${details.documentTitle} for ${details.organisationName} is fully signed. Thank you!`,
			'',
			`A copy is saved under Settings → Documents: ${details.portalUrl}`,
			'',
			'Thank you,',
			'Dental Temps Staffing Solutions'
		].join('\n');
		const htmlEmail = signatureEmailHtml({
			hello,
			lines: [
				`Your <strong>${escapeHtml(details.documentTitle)}</strong> for ${escapeHtml(details.organisationName)} is fully signed. Thank you!`
			],
			ctaLabel: 'View Your Documents',
			ctaUrl: details.portalUrl
		});
		return { textEmail, htmlEmail, subject: `${details.documentTitle} signed | ${APP_NAME}` };
	},

	signatureAdminAlertEmail: (details: {
		organisationName: string;
		documentTitle: string;
		headline: string;
		detail: string;
		adminUrl: string;
	}) => {
		const textEmail = [
			details.headline,
			'',
			`${details.documentTitle} — ${details.organisationName}`,
			details.detail,
			'',
			details.adminUrl
		].join('\n');
		const htmlEmail = signatureEmailHtml({
			hello: `<strong>${escapeHtml(details.headline)}</strong>`,
			lines: [
				`${escapeHtml(details.documentTitle)} — ${escapeHtml(details.organisationName)}`,
				escapeHtml(details.detail)
			],
			ctaLabel: 'Open Client',
			ctaUrl: details.adminUrl
		});
		return {
			textEmail,
			htmlEmail,
			subject: `${details.headline}: ${details.organisationName} | ${APP_NAME}`
		};
	}
};

function signatureEmailHtml(opts: {
	hello: string;
	lines: string[];
	ctaLabel: string;
	ctaUrl: string;
	after?: string;
	contactHtml?: string;
}): string {
	return `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
                <p>${opts.hello}</p>
                ${opts.lines.map((l) => `<p>${l}</p>`).join('\n')}
                <p style="margin: 24px 0;">
                    <a href="${opts.ctaUrl}" style="display:inline-block;padding:12px 20px;background:#1e40af;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">${opts.ctaLabel}</a>
                </p>
                <p style="color:#6B7280;font-size:13px;">Or copy and paste this link into your browser:<br /><a href="${opts.ctaUrl}">${opts.ctaUrl}</a></p>
                ${opts.after ? `<p>${opts.after}</p>` : ''}
                ${opts.contactHtml ?? ''}
                <p>Thank you,<br />Dental Temps Staffing Solutions</p>
            </div>`.trim();
}
