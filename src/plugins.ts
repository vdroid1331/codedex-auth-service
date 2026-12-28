import { REQUEST_ID_HEADER } from 'codedex-shared/contracts';
import { type AuthUser, checkHealth, toErrorResponse, withRequestId } from 'codedex-shared/server';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fastifyPlugin from 'fastify-plugin';
import mongoose from 'mongoose';

import { authenticate } from './accessTokens';
import logger from './logger';
import redis from './redis';

declare module 'fastify' {
    interface FastifyRequest { user?: AuthUser }
}

export const ok = (data: unknown, message = 'Done') => ({ success: true, message, error: {}, data });

export async function requireUser(request: FastifyRequest) {
    request.user = await authenticate(request.headers.authorization);
}

/** Request ids, logging, errors and /health, as in the other services. */
export default fastifyPlugin(async (fastify: FastifyInstance) => {
    fastify.addHook('onRequest', (request, reply, done) => {
        reply.header(REQUEST_ID_HEADER, request.id);
        withRequestId(request.id, done);
    });

    fastify.addHook('onResponse', async (request, reply) => {
        const path = request.url.split('?')[0];
        if(path === '/health') return; // asked for every few seconds
        logger.info({ method: request.method, path, status: reply.statusCode, ms: Math.round(reply.elapsedTime) }, 'request');
    });

    fastify.setErrorHandler((error, _request, reply) => {
        const { statusCode, body, unexpected } = toErrorResponse(error);
        if(unexpected) logger.error({ err: error }, 'request failed');
        return reply.status(statusCode).send(body);
    });

    fastify.get('/health', async (_request, reply) => {
        const { statusCode, body } = await checkHealth({
            mongo: async () => mongoose.connection.db!.admin().ping(),
            redis: () => redis.ping()
        });
        return reply.status(statusCode).send(body);
    });
});
