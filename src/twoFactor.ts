import { randomBytes } from 'node:crypto';

import { BadRequestError, ConflictError, UnauthorizedError } from 'codedex-shared/server';

import { decrypt, encrypt, hashToken } from './crypto';
import { countAttempt, forgetAttempts } from './limits';
import { type User, Users } from './models';
import { renewAccessTokens } from './sessions';
import { createSecret, findStep, toBase32, toUri } from './totp';

const RECOVERY_CODES = 10;
const normalizeRecoveryCode = (code: string) => code.toUpperCase().replace(/[^A-Z2-7]/g, '');

/** Makes a secret, which only counts once a code from it was entered. */
export async function prepareTwoFactor(user: User) {
    if(user.twoFactor?.enabled) throw new ConflictError('Two-factor login is already on');
    const secret = createSecret();
    // Again with the condition, in case another tab has just turned it on
    await Users.updateOne({ _id: user._id, 'twoFactor.enabled': { $ne: true } }, { twoFactor: { secret: encrypt(secret) } });
    return { secret, uri: toUri(secret, user.email) };
}

export async function confirmTwoFactor(user: User, code: string) {
    if(!user.twoFactor || user.twoFactor.enabled) throw new BadRequestError('Start setting up two-factor login first');
    await countAttempt('two-factor', user.id);
    const step = findStep(decrypt(user.twoFactor.secret), code, 0);
    if(step === null) throw new BadRequestError('This code is wrong. Is the clock of your phone right?');

    // 80 random bits each, so a fast hash is enough
    const recoveryCodes = Array.from({ length: RECOVERY_CODES }, () => toBase32(randomBytes(10)).match(/.{4}/g)!.join('-'));
    const { modifiedCount } = await Users.updateOne({ _id: user._id, 'twoFactor.enabled': false, 'twoFactor.secret': user.twoFactor.secret }, {
        'twoFactor.enabled': true,
        'twoFactor.lastStep': step,
        'twoFactor.recoveryCodes': recoveryCodes.map(code => hashToken(normalizeRecoveryCode(code)))
    });
    if(!modifiedCount) throw new ConflictError('Two-factor login was changed at the same time. Please try again.');
    await forgetAttempts('two-factor', user.id);
    return { recoveryCodes };
}

/** Takes a code from the app or a recovery code. Both work once. */
export async function checkTwoFactorCode(user: User, code: string) {
    await countAttempt('two-factor', user.id);
    const { twoFactor } = user;
    if(!twoFactor?.enabled) throw new BadRequestError('Two-factor login is off');

    const step = findStep(decrypt(twoFactor.secret), code, twoFactor.lastStep);
    const { modifiedCount } = step !== null
        ? await Users.updateOne({ _id: user._id, 'twoFactor.lastStep': { $lt: step } }, { 'twoFactor.lastStep': step })
        : await removeRecoveryCode(user, hashToken(normalizeRecoveryCode(code)));
    if(!modifiedCount) throw new UnauthorizedError('This code is wrong or was already used');
    await forgetAttempts('two-factor', user.id);
}

const removeRecoveryCode = (user: User, hash: string) =>
    Users.updateOne({ _id: user._id, 'twoFactor.recoveryCodes': hash }, { $pull: { 'twoFactor.recoveryCodes': hash } });

export async function disableTwoFactor(user: User, code: string) {
    await checkTwoFactorCode(user, code);
    await Users.updateOne({ _id: user._id }, { $unset: { twoFactor: 1 } });
    await renewAccessTokens(user._id); // admin permissions need it
}
