import type { LoginSession, SignedIn } from 'codedex-shared/contracts';
import { ACCESS_TOKEN, revocationKeys, UnauthorizedError } from 'codedex-shared/server';
import { Types } from 'mongoose';

import { signAccessToken } from './accessTokens';
import { hashToken, randomToken } from './crypto';
import logger from './logger';
import { isSuspended, RefreshTokens, Sessions, type User, Users } from './models';
import redis from './redis';
import { describeUser } from './roles';

export const REFRESH_SECONDS = 30 * 24 * 60 * 60;
/**
 * If the page is reloaded during a refresh, the browser never gets the new token and sends the
 * old one again. For this long, that doesn't count as theft.
 */
const GRACE_MS = 10 * 1000;
/** Access tokens from before are gone after this. */
const REVOCATION_SECONDS = ACCESS_TOKEN.seconds + 60;

export type Login = { refreshToken: string, answer: SignedIn };

const LOG_IN_AGAIN = 'Please log in again';

async function issue(user: User, sessionId: Types.ObjectId): Promise<Login> {
    const refreshToken = randomToken();
    const expiresAt = new Date(Date.now() + REFRESH_SECONDS * 1000);
    await RefreshTokens.create({ _id: hashToken(refreshToken), sessionId, expiresAt });
    await Sessions.updateOne({ _id: sessionId }, { lastUsedAt: new Date(), expiresAt });

    const described = await describeUser(user);
    const accessToken = await signAccessToken({
        userId: user.id, username: user.username, sessionId: String(sessionId), version: user.tokenVersion, permissions: described.permissions
    });
    return { refreshToken, answer: { accessToken, expiresIn: ACCESS_TOKEN.seconds, user: described } };
}

export async function startSession(user: User, userAgent: string): Promise<Login> {
    const now = new Date();
    const session = await Sessions.create({ userId: user._id, userAgent: userAgent.slice(0, 300), lastUsedAt: now, expiresAt: now });
    return issue(user, session._id);
}

/** Every refresh token works once. If an old one comes back, it was stolen, so the whole session ends. */
export async function refreshSession(refreshToken: string | undefined): Promise<Login> {
    if(!refreshToken) throw new UnauthorizedError('Please log in');
    const now = new Date();
    const id = hashToken(refreshToken);
    const isFirstUse = await RefreshTokens.findOneAndUpdate({ _id: id, usedAt: null }, { usedAt: now });
    const token = isFirstUse ?? await RefreshTokens.findById(id);
    if(!token || token.expiresAt <= now) throw new UnauthorizedError(LOG_IN_AGAIN);

    if(!isFirstUse && now.getTime() - token.usedAt!.getTime() > GRACE_MS) {
        logger.warn({ sessionId: String(token.sessionId) }, 'an old refresh token was used again, so the session was ended');
        await endSession(token.sessionId);
        throw new UnauthorizedError(LOG_IN_AGAIN);
    }

    const session = await Sessions.findOne({ _id: token.sessionId, revokedAt: null });
    const user = session && await Users.findById(session.userId);
    if(!user || isSuspended(user)) throw new UnauthorizedError(LOG_IN_AGAIN);
    return issue(user, session._id);
}

export async function endSession(sessionId: Types.ObjectId | string) {
    await Sessions.updateOne({ _id: sessionId, revokedAt: null }, { revokedAt: new Date() });
    await redis.set(revocationKeys.endedSession(String(sessionId)), '1', 'EX', REVOCATION_SECONDS);
}

/** Logs the user out of the session that a refresh token belongs to, if there is one. */
export async function endSessionOf(refreshToken: string | undefined) {
    const token = refreshToken && await RefreshTokens.findById(hashToken(refreshToken));
    if(token) await endSession(token.sessionId);
}

/** Makes current access tokens invalid. Sessions stay, so browsers get a new token by themselves. */
export async function renewAccessTokens(userId: Types.ObjectId | string) {
    const user = await Users.findByIdAndUpdate(userId, { $inc: { tokenVersion: 1 } }, { returnDocument: 'after' }).orFail();
    await redis.set(revocationKeys.minVersion(user.id), String(user.tokenVersion), 'EX', REVOCATION_SECONDS);
    return user;
}

export async function endAllSessions(userId: Types.ObjectId | string) {
    await Sessions.updateMany({ userId, revokedAt: null }, { revokedAt: new Date() });
    await renewAccessTokens(userId);
}

/** One page, starting at 1. The current session is always the first, then the ones used last. */
export async function listSessions(userId: string, currentId: string, { page, limit }: { page: number, limit: number }) {
    const filter = { userId: new Types.ObjectId(userId), revokedAt: null, expiresAt: { $gt: new Date() } };
    const [sessions, total] = await Promise.all([
        Sessions.aggregate<{ _id: Types.ObjectId, userAgent: string, createdAt: Date, lastUsedAt: Date }>([
            { $match: filter },
            { $addFields: { isCurrent: { $eq: ['$_id', new Types.ObjectId(currentId)] } } },
            { $sort: { isCurrent: -1, lastUsedAt: -1, _id: -1 } },
            { $skip: (page - 1) * limit },
            { $limit: limit }
        ]),
        Sessions.countDocuments(filter)
    ]);
    return {
        sessions: sessions.map(({ _id, userAgent, createdAt, lastUsedAt }): LoginSession => ({
            id: String(_id),
            userAgent,
            createdAt: createdAt.toISOString(),
            lastUsedAt: lastUsedAt.toISOString(),
            current: String(_id) === currentId
        })),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }
    };
}
