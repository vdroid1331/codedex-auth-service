import type { TwoFactorChallenge } from 'codedex-shared/contracts';
import { BadRequestError, checkOpen, ConflictError, ForbiddenError, UnauthorizedError } from 'codedex-shared/server';

import { hashPassword, isPassword } from './crypto';
import { countAttempt, forgetAttempts } from './limits';
import logger from './logger';
import { mail } from './mail';
import { duplicateField, isSuspended, OneTimeTokens, type User, Users } from './models';
import { createOneTimeToken, readOneTimeToken, useOneTimeToken } from './oneTimeTokens';
import { endAllSessions, type Login, startSession } from './sessions';
import { currentSettings } from './settings';
import { checkTwoFactorCode } from './twoFactor';

const BAD_LINK = 'This link has expired or was already used';
const USERNAME_TAKEN = 'This username is taken. Please choose another one.';

/**
 * Only sends an email. The account is made when its link is opened, so there never is one with
 * an unverified address, and the answer is the same whether or not the address has an account.
 */
export async function register({ email, username, password }: { email: string, username: string, password: string }) {
    checkOpen(await currentSettings(), 'registration');
    await countAttempt('email-address', email);
    // Usernames are public anyway
    if(await Users.exists({ usernameKey: username.toLowerCase() })) throw new ConflictError(USERNAME_TAKEN);

    const passwordHash = await hashPassword(password);
    if(await Users.exists({ email })) {
        await mail.alreadyRegistered(email);
    } else {
        await mail.verifyEmail(email, await createOneTimeToken('register', { registration: { email, username, passwordHash } }));
    }
}

export async function verifyEmail({ token, username }: { token: string, username?: string }) {
    const pending = await readOneTimeToken('register', token);
    if(!pending?.registration) throw new BadRequestError(BAD_LINK);
    const { email, passwordHash } = pending.registration;
    try {
        await createUser({ email: email!, username: username ?? pending.registration.username!, passwordHash: passwordHash! });
    } catch(error) {
        const field = duplicateField(error);
        if(field === 'usernameKey') throw new ConflictError(USERNAME_TAKEN, { field: 'username' });
        if(field === 'email') throw new BadRequestError(BAD_LINK);
        throw error;
    }
    await OneTimeTokens.deleteMany({ purpose: 'register', 'registration.email': email });
}

export function createUser({ email, username, passwordHash }: { email: string, username: string, passwordHash?: string }) {
    return Users.create({ email, username, usernameKey: username.toLowerCase(), passwordHash, emailVerifiedAt: new Date() });
}

export async function login({ email, password, ip, userAgent }: { email: string, password: string, ip: string, userAgent: string }) {
    await countAttempt('login-ip', ip);
    await countAttempt('login-account', email);
    const user = await Users.findOne({ email });
    if(!await isPassword(password, user?.passwordHash) || !user) {
        throw new UnauthorizedError('Wrong email address or password. If you just signed up, open the link in your email first.');
    }
    await forgetAttempts('login-account', email);
    return finishLogin(user, userAgent);
}

function refuseSuspended(user: User) {
    if(!isSuspended(user)) return;
    const { reason, until } = user.suspension ?? {};
    throw new ForbiddenError([
        `This account is suspended${until ? ` until ${until.toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}.`,
        reason && `Reason: ${reason}`
    ].filter(Boolean).join(' '));
}

/** After the password, or after Google or GitHub. Users with two-factor login get a challenge first. */
export async function finishLogin(user: User, userAgent: string): Promise<Login | TwoFactorChallenge> {
    refuseSuspended(user);
    if(user.twoFactor?.enabled) return { challenge: await createOneTimeToken('two-factor', { userId: user._id }) };
    return startSession(user, userAgent);
}

export async function finishTwoFactorLogin({ challenge, code, userAgent }: { challenge: string, code: string, userAgent: string }) {
    const pending = await readOneTimeToken('two-factor', challenge);
    const user = pending?.userId && await Users.findById(pending.userId);
    if(!user) throw new UnauthorizedError('This took too long. Please log in again.');
    refuseSuspended(user);
    await checkTwoFactorCode(user, code);
    if(!await useOneTimeToken('two-factor', challenge)) throw new UnauthorizedError('Please log in again');
    return startSession(user, userAgent);
}

export async function forgotPassword(email: string) {
    await countAttempt('email-address', email);
    // Not awaited: the time it takes would tell whether there is an account
    sendResetLink(email).catch(error => logger.error({ err: error }, 'could not send a reset link'));
}

async function sendResetLink(email: string) {
    const user = await Users.findOne({ email });
    if(!user) return;
    await OneTimeTokens.deleteMany({ purpose: 'reset', userId: user._id });
    await mail.resetPassword(email, await createOneTimeToken('reset', { userId: user._id }));
}

export async function resetPassword({ token, password }: { token: string, password: string }) {
    const passwordHash = await hashPassword(password);
    const pending = await useOneTimeToken('reset', token);
    const user = pending?.userId && await Users.findByIdAndUpdate(pending.userId, { passwordHash });
    if(!user) throw new BadRequestError(BAD_LINK);
    await endAllSessions(user._id);
    await forgetAttempts('login-account', user.email);
    mail.passwordChanged(user.email).catch(error => logger.error({ err: error }, 'could not send an email'));
}
