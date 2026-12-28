import type { Types } from 'mongoose';

import { hashToken, randomToken } from './crypto';
import { OneTimeTokens } from './models';

const MINUTE = 60 * 1000;
const LIFE_MS = { register: 24 * 60 * MINUTE, reset: 60 * MINUTE, 'two-factor': 5 * MINUTE };
type Purpose = keyof typeof LIFE_MS;

type Data = { userId?: Types.ObjectId, registration?: { email: string, username: string, passwordHash: string } };

export async function createOneTimeToken(purpose: Purpose, data: Data): Promise<string> {
    const token = randomToken();
    await OneTimeTokens.create({ _id: hashToken(token), purpose, ...data, expiresAt: new Date(Date.now() + LIFE_MS[purpose]) });
    return token;
}

// MongoDB removes expired ones only once a minute
const filter = (purpose: Purpose, token: string) => ({ _id: hashToken(token), purpose, expiresAt: { $gt: new Date() } });

export const readOneTimeToken = (purpose: Purpose, token: string) => OneTimeTokens.findOne(filter(purpose, token));

/** Reads and removes a token in one step, so that it can't be used twice at the same moment. */
export const useOneTimeToken = (purpose: Purpose, token: string) => OneTimeTokens.findOneAndDelete(filter(purpose, token));
