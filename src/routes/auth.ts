import { forgotPasswordSchema, loginSchema, OAUTH_PROVIDERS, type OAuthProvider, registerSchema, resetPasswordSchema, twoFactorCodeSchema, type TwoFactorChallenge, verifyEmailSchema, verifyTwoFactorSchema } from 'codedex-shared/contracts';
import { ForbiddenError, NotFoundError, parseBody, UnauthorizedError } from 'codedex-shared/server';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { finishLogin, finishTwoFactorLogin, forgotPassword, login, register, resetPassword, verifyEmail } from '../accounts';
import env from '../env';
import { countAttempt } from '../limits';
import logger from '../logger';
import { Sessions, Users } from '../models';
import { finishOAuth, type Provider, startOAuth, STATE_SECONDS } from '../oauth';
import { ok, requireUser } from '../plugins';
import { describeUser } from '../roles';
import { endSession, endSessionOf, listSessions, type Login, REFRESH_SECONDS, refreshSession } from '../sessions';
import { confirmTwoFactor, disableTwoFactor, prepareTwoFactor } from '../twoFactor';

/** ?page= and ?limit= of a list */
const pageSchema = z.object({
    page: z.coerce.number().int().min(1).max(1000000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20)
});

const REFRESH_COOKIE = 'codedex_refresh';
const OAUTH_COOKIE = 'codedex_oauth';
const PATH = '/api/v1/auth';
// On http://localhost, not every browser keeps a cookie that is marked as secure
const COOKIE = { httpOnly: true, sameSite: 'lax', secure: env.AUTH_URL.startsWith('https:'), path: PATH } as const;

const userAgentOf = (request: FastifyRequest) => request.headers['user-agent'] ?? '';

function sendLogin(reply: FastifyReply, result: Login | TwoFactorChallenge) {
    if('challenge' in result) return reply.send(ok(result));
    reply.setCookie(REFRESH_COOKIE, result.refreshToken, { ...COOKIE, maxAge: REFRESH_SECONDS });
    return reply.send(ok(result.answer));
}

/** For requests that only need the cookie: other sites can't be the ones who send them. */
async function requireOwnOrigin(request: FastifyRequest) {
    const { origin } = request.headers;
    if(origin && origin !== new URL(env.APP_URL).origin) throw new ForbiddenError();
}

async function currentUser(request: FastifyRequest) {
    const user = await Users.findOne({ _id: request.user!.id, status: 'active' });
    if(!user) throw new UnauthorizedError('Please log in again');
    return user;
}

/** A path in the app to go to after logging in. Never another site. */
const toOwnPath = (next: unknown) => typeof next === 'string' && /^\/(?![/\\])[\w\-./?=&%]*$/.test(next) ? next : '/';

export default async function authRoutes(fastify: FastifyInstance, { providers }: { providers: Partial<Record<OAuthProvider, Provider>> }) {
    // Tokens must not stay in a cache
    fastify.addHook('onSend', async (_request, reply) => void reply.header('cache-control', 'no-store'));

    fastify.post('/register', async (request, reply) => {
        const body = parseBody(registerSchema, request.body);
        await countAttempt('register-ip', request.ip);
        await register(body);
        return reply.status(202).send(ok({}, 'Check your email'));
    });

    fastify.post('/verify-email', async request => {
        const body = parseBody(verifyEmailSchema, request.body);
        await countAttempt('login-ip', request.ip);
        await verifyEmail(body);
        return ok({}, 'Your account is ready');
    });

    fastify.post('/login', async (request, reply) => {
        const body = parseBody(loginSchema, request.body);
        return sendLogin(reply, await login({ ...body, ip: request.ip, userAgent: userAgentOf(request) }));
    });

    fastify.post('/refresh', { preHandler: requireOwnOrigin }, async (request, reply) => {
        try {
            return sendLogin(reply, await refreshSession(request.cookies[REFRESH_COOKIE]));
        } catch(error) {
            if(error instanceof UnauthorizedError) reply.clearCookie(REFRESH_COOKIE, COOKIE);
            throw error;
        }
    });

    fastify.post('/logout', { preHandler: requireOwnOrigin }, async (request, reply) => {
        await endSessionOf(request.cookies[REFRESH_COOKIE]);
        reply.clearCookie(REFRESH_COOKIE, COOKIE);
        return ok({});
    });

    fastify.post('/password/forgot', async (request, reply) => {
        const { email } = parseBody(forgotPasswordSchema, request.body);
        await countAttempt('email-ip', request.ip);
        await forgotPassword(email);
        return reply.status(202).send(ok({}, 'If this address has an account, it gets an email'));
    });

    fastify.post('/password/reset', async request => {
        const body = parseBody(resetPasswordSchema, request.body);
        await countAttempt('login-ip', request.ip);
        await resetPassword(body);
        return ok({}, 'Your password was changed');
    });

    fastify.get('/me', { preHandler: requireUser }, async request => ok(await describeUser(await currentUser(request))));

    fastify.get('/sessions', { preHandler: requireUser }, async request => {
        const { sessions, pagination } = await listSessions(request.user!.id, request.user!.sessionId, parseBody(pageSchema, request.query));
        return { ...ok(sessions), pagination };
    });

    fastify.delete<{ Params: { id: string } }>('/sessions/:id', { preHandler: requireUser }, async request => {
        const { id } = request.params;
        const session = /^[0-9a-f]{24}$/.test(id) && await Sessions.findOne({ _id: id, userId: request.user!.id, revokedAt: null });
        if(!session) throw new NotFoundError('Session', id);
        await endSession(session._id);
        return ok({});
    });

    fastify.post('/2fa/enable', { preHandler: requireUser }, async request => ok(await prepareTwoFactor(await currentUser(request))));

    fastify.post('/2fa/confirm', { preHandler: requireUser }, async request => {
        const { code } = parseBody(twoFactorCodeSchema, request.body);
        return ok(await confirmTwoFactor(await currentUser(request), code));
    });

    fastify.post('/2fa/disable', { preHandler: requireUser }, async request => {
        const { code } = parseBody(twoFactorCodeSchema, request.body);
        await disableTwoFactor(await currentUser(request), code);
        return ok({});
    });

    fastify.post('/2fa/verify', async (request, reply) => {
        const body = parseBody(verifyTwoFactorSchema, request.body);
        await countAttempt('login-ip', request.ip);
        return sendLogin(reply, await finishTwoFactorLogin({ ...body, userAgent: userAgentOf(request) }));
    });

    fastify.get('/oauth', async () => ok(OAUTH_PROVIDERS.filter(name => providers[name])));

    const findProvider = (name: string) => {
        const provider = Object.hasOwn(providers, name) && providers[name as OAuthProvider];
        if(!provider) throw new NotFoundError('Provider', name);
        return { name: name as OAuthProvider, provider };
    };

    fastify.get<{ Params: { provider: string }, Querystring: { next?: string } }>('/oauth/:provider', async (request, reply) => {
        const { name, provider } = findProvider(request.params.provider);
        const { state, url } = await startOAuth(name, provider, toOwnPath(request.query.next));
        reply.setCookie(OAUTH_COOKIE, state, { ...COOKIE, maxAge: STATE_SECONDS });
        return reply.redirect(url);
    });

    fastify.get<{ Params: { provider: string }, Querystring: { code?: string, state?: string } }>('/oauth/:provider/callback', async (request, reply) => {
        const { name, provider } = findProvider(request.params.provider);
        const { code, state } = request.query;
        const expected = request.cookies[OAUTH_COOKIE];
        reply.clearCookie(OAUTH_COOKIE, COOKIE);
        const toLogin = (hash: Record<string, string>) => reply.redirect(`${env.APP_URL}/login#${new URLSearchParams(hash)}`);
        try {
            // The user can also have said no, and comes back without a code
            if(typeof code !== 'string' || !state || state !== expected) return toLogin({ error: 'cancelled' });
            const { user, next } = await finishOAuth(name, provider, code, state);
            if(!user) return toLogin({ error: 'unverified' });
            const result = await finishLogin(user, userAgentOf(request));
            if('challenge' in result) return toLogin({ challenge: result.challenge, next });
            reply.setCookie(REFRESH_COOKIE, result.refreshToken, { ...COOKIE, maxAge: REFRESH_SECONDS });
            return toLogin({ done: '1', next });
        } catch(error) {
            if(error instanceof ForbiddenError) return toLogin({ error: 'suspended' });
            logger.error({ err: error, provider: name }, 'login with a provider failed');
            return toLogin({ error: 'failed' });
        }
    });
}
