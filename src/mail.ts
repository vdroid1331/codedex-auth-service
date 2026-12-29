import nodemailer from 'nodemailer';

import env from './env';
import logger from './logger';

const transport = env.SMTP_URL ? nodemailer.createTransport(env.SMTP_URL) : null;

async function send(to: string, subject: string, lines: string[]) {
    const text = [...lines, '', 'CodeDex'].join('\n');
    if(transport) {
        await transport.sendMail({ from: env.MAIL_FROM, to, subject, text });
    } else if(process.env.NODE_ENV === 'production') {
        throw new Error('SMTP_URL is not set, so no email can be sent');
    } else {
        logger.info({ to, subject, text }, 'email, not sent because SMTP_URL is not set');
    }
}

// After the #, so that the token is not sent to servers or put in their logs
const link = (path: string, token: string) => `${env.APP_URL}${path}#token=${token}`;

export const mail = {
    verifyEmail: (to: string, token: string) => send(to, 'Confirm your email address', [
        'Open this link to create your CodeDex account. It works for 24 hours.', '', link('/verify-email', token), '',
        'If you did not sign up, ignore this email: without the link, no account is made.'
    ]),
    alreadyRegistered: (to: string) => send(to, 'You already have an account', [
        'Someone, probably you, tried to sign up with this address. It already has an account.', '',
        `Log in: ${env.APP_URL}/login`, `New password: ${env.APP_URL}/forgot-password`
    ]),
    resetPassword: (to: string, token: string) => send(to, 'Choose a new password', [
        'Open this link to choose a new password. It works for one hour.', '', link('/reset-password', token), '',
        'If you did not ask for this, ignore this email: your password stays the same.'
    ]),
    passwordChanged: (to: string) => send(to, 'Your password was changed', [
        'The password of your CodeDex account was just changed, and all devices were logged out.', '',
        `If this was not you, choose a new one: ${env.APP_URL}/forgot-password`
    ]),
    notification: (to: string, text: string, path: string) => send(to, text.length > 100 ? `${text.slice(0, 100)}…` : text, [
        text, '', `${env.APP_URL}${path}`, '',
        `You get this because you asked for emails. To change that: ${env.APP_URL}/settings#notifications`
    ])
};
