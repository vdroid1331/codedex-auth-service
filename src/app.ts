import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import { toRequestId } from 'codedex-shared/server';
import Fastify from 'fastify';

import { publicKeys } from './accessTokens';
import env from './env';
import { providers as configuredProviders } from './oauth';
import { paymentProvider } from './payments';
import plugins, { ok } from './plugins';
import adminRoutes from './routes/admin';
import authRoutes from './routes/auth';
import billingRoutes from './routes/billing';
import coinRoutes from './routes/coins';
import internalRoutes from './routes/internal';
import notificationRoutes from './routes/notifications';
import userRoutes from './routes/users';
import { currentSettings } from './settings';

export default async function createApp({ providers = configuredProviders, payments = paymentProvider } = {}) {
    const fastify = Fastify({ trustProxy: env.TRUST_PROXY, genReqId: request => toRequestId(request.headers['x-request-id']) });
    await fastify.register(plugins);
    // Only for development, where the app has another port. Behind the gateway, everything has one address
    await fastify.register(cors, { origin: new URL(env.APP_URL).origin, credentials: true, methods: ['GET', 'POST', 'PUT', 'DELETE'] });
    await fastify.register(cookie);

    fastify.get('/.well-known/jwks.json', async (_request, reply) => {
        reply.header('cache-control', 'public, max-age=300');
        return publicKeys();
    });
    await fastify.register(authRoutes, { prefix: '/api/v1/auth', providers });
    await fastify.register(userRoutes, { prefix: '/api/v1/users' });
    await fastify.register(notificationRoutes, { prefix: '/api/v1/notifications' });
    await fastify.register(billingRoutes, { prefix: '/api/v1/billing', payments });
    await fastify.register(coinRoutes, { prefix: '/api/v1/coins' });
    await fastify.register(adminRoutes, { prefix: '/api/v1/admin' });
    await fastify.register(internalRoutes, { prefix: '/internal' });
    /** For every visitor: announcements, and what is turned off. */
    fastify.get('/api/v1/settings', async () => ok(await currentSettings()));
    return fastify;
}
